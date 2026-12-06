// Public, unauthenticated booking API for the web portal.
//
// Mounted at /api/v1/public — every path starts with /:clinic (the tenant
// subdomain slug), resolved by tenantBySlug into req.tenantId. From there the
// exact same tenancy rules apply as everywhere else in the API.
//
// Endpoints:
//   GET  /:clinic/dentists   active dentists (id + name only)
//   GET  /:clinic/services   bookable treatment categories (global + own)
//   GET  /:clinic/slots      free slots for ?date=YYYY-MM-DD[&dentist_id=]
//   POST /:clinic/bookings   guest booking -> patient stub + appointment
//
// Abuse controls: strictMutationLimiter (10/min/IP, safe methods skip) on the
// whole router under apiLimiter (60/min), duplicate-phone guard, one pending
// request per slot enforced by uq_web_booking_pending_slot in the schema.

const express = require('express');
const { body, query } = require('express-validator');
const { sql } = require('kysely');
const db = require('../config/database');
const logger = require('../config/logger');
const { validationResult } = require('express-validator');
const { tenantBySlug } = require('../middleware/tenantBySlug');
const { strictMutationLimiter } = require('../middleware/rateLimiter');
const { getDayAvailability, algiersNow } = require('../utils/availability');

const { fold } = require('../utils/text');

const MAX_BOOKINGS_PER_PHONE = 4;

const router = express.Router({ mergeParams: true });

const PHONE_RE = /^\+213[0-9]{9}$/; // same as chk_patient_phone on patients

// NOTE: the :clinic segment must live on these `use` calls — a bare
// router.use(fn) matches every request but captures no params.
router.use('/:clinic', strictMutationLimiter);
router.use('/:clinic', tenantBySlug);

function handleValidation(req, res) {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    res.status(400).json({ error: 'validation.error', details: errors.array().map((e) => e.msg) });
    return false;
  }
  return true;
}

// --------------------------------------------------------------------------
// GET /:clinic/dentists
// --------------------------------------------------------------------------
router.get(
  '/:clinic/dentists',
  async (req, res, next) => {
    try {
      const dentists = await db
        .selectFrom('users as u')
        .select(['u.id', 'u.full_name'])
        .where('u.tenant_id', '=', req.tenantId)
        .where(sql`EXISTS (SELECT 1 FROM user_roles ur WHERE ur.user_id = u.id AND ur.role_id = (SELECT id FROM roles WHERE role_key = 'auth.role.dentist'))`)
        .where('u.status_key', '=', 'user.status.active')
        .orderBy('u.full_name')
        .execute();
      res.json(dentists);
    } catch (err) {
      next(err);
    }
  }
);

// --------------------------------------------------------------------------
// GET /:clinic/services
// --------------------------------------------------------------------------
router.get(
  '/:clinic/services',
  async (req, res, next) => {
    try {
      const services = await db
        .selectFrom('treatment_categories as tc')
        .select(['tc.id', 'tc.category_key', 'tc.description', 'tc.default_duration_minutes'])
        .select(sql`CASE WHEN tc.tenant_id IS NULL THEN true ELSE false END`.as('is_global'))
        .where((eb) =>
          eb.or([eb('tc.tenant_id', 'is', null), eb('tc.tenant_id', '=', req.tenantId)])
        )
        .where('tc.is_active', '=', true)
        .orderBy('tc.category_key')
        .execute();
      res.json(services);
    } catch (err) {
      next(err);
    }
  }
);

// --------------------------------------------------------------------------
// GET /:clinic/slots?date=YYYY-MM-DD[&dentist_id=UUID]
// --------------------------------------------------------------------------
router.get(
  '/:clinic/slots',
  query('date').isISO8601({ strict: true }).withMessage('date must be YYYY-MM-DD'),
  query('dentist_id').optional().isUUID(),
  async (req, res, next) => {
    if (!handleValidation(req, res)) return;
    try {
      const date = String(req.query.date).slice(0, 10);
      const now = algiersNow();
      const max = new Date(Date.now() + 31 * 86400000 + 3600000).toISOString().slice(0, 10);
      if (date < now.date || date > max) {
        return res.status(400).json({ error: 'validation.error', details: ['date must be today..+31 days'] });
      }
      const availability = await getDayAvailability({
        tenantId: req.tenantId,
        date,
        dentistId: req.query.dentist_id || null,
      });
      res.json({ date, availability });
    } catch (err) {
      next(err);
    }
  }
);

// --------------------------------------------------------------------------
// POST /:clinic/bookings
// --------------------------------------------------------------------------
router.post(
  '/:clinic/bookings',
  body('full_name').isString().trim().isLength({ min: 2, max: 120 }),
  body('phone').matches(PHONE_RE).withMessage('phone must match +213XXXXXXXXX'),
  body('dentist_id').isUUID(),
  body('appointment_date').isISO8601(),
  body('category_id').optional().isUUID(),
  body('notes').optional().isString().trim().isLength({ max: 500 }),
  async (req, res, next) => {
    if (!handleValidation(req, res)) return;
    try {
      const { full_name, phone, dentist_id, category_id, notes } = req.body;

      // normalize requested instant; Algiers wall time must land on :00/:30-style slot
      const when = new Date(req.body.appointment_date);
      if (Number.isNaN(when.getTime()) || when.getUTCSeconds() !== 0 || when.getUTCMilliseconds() !== 0) {
        return res.status(400).json({ error: 'validation.error', details: ['appointment_date must be minute-precision ISO'] });
      }
      const date = new Date(when.getTime() + 3600000).toISOString().slice(0, 10); // Algiers day
      const hhmm = `${String(new Date(when.getTime() + 3600000).getUTCHours()).padStart(2, '0')}:${String(new Date(when.getTime() + 3600000).getUTCMinutes()).padStart(2, '0')}`;

      // 1. dentist must belong to THIS tenant and be an active dentist
      const dentist = await db
        .selectFrom('users as u')
        .select(['u.id'])
        .where('u.id', '=', dentist_id)
        .where('u.tenant_id', '=', req.tenantId)
        .where(sql`EXISTS (SELECT 1 FROM user_roles ur WHERE ur.user_id = u.id AND ur.role_id = (SELECT id FROM roles WHERE role_key = 'auth.role.dentist'))`)
        .where('u.status_key', '=', 'user.status.active')
        .executeTakeFirst();
      if (!dentist) {
        return res.status(400).json({ error: 'public.booking.dentist_unavailable' });
      }

      // 2. requested time must be one of the currently free slots
      const availability = await getDayAvailability({ tenantId: req.tenantId, date, dentistId: dentist_id });
      const group = availability.find((g) => g.slots.includes(hhmm));
      if (!group) {
        return res.status(409).json({ error: 'public.booking.slot_unavailable' });
      }

      // 3. duplicate guard: one upcoming booking per person (phone + name). A family may
      // share a number, so the phone alone only caps the total.
      const upcoming = await db
        .selectFrom('appointments as a')
        .innerJoin('patients as p', 'a.patient_id', 'p.id')
        .select('p.full_name')
        .where('p.tenant_id', '=', req.tenantId)
        .where('p.phone', '=', phone)
        .where('a.status_key', 'not in', ['appt.status.cancelled', 'appt.status.no_show'])
        .where('a.appointment_date', '>=', new Date())
        .limit(MAX_BOOKINGS_PER_PHONE)
        .execute();

      const pendingWeb = await db
        .selectFrom('web_bookings')
        .select('full_name')
        .where('tenant_id', '=', req.tenantId)
        .where('phone', '=', phone)
        .where('status_key', '=', 'web_booking.status.pending')
        .where('appointment_date', '>=', new Date())
        .limit(MAX_BOOKINGS_PER_PHONE)
        .execute()
        .catch(() => []);

      const held = [...upcoming, ...pendingWeb];
      if (held.length >= MAX_BOOKINGS_PER_PHONE || held.some((h) => fold(h.full_name) === fold(full_name))) {
        return res.status(409).json({ error: 'public.booking.limit_reached' });
      }

      // 4. optional service category must be global or ours
      let reason = null;
      if (category_id) {
        const cat = await db
          .selectFrom('treatment_categories')
          .select(['category_key'])
          .where('id', '=', category_id)
          .where((eb) =>
            eb.or([eb('tenant_id', 'is', null), eb('tenant_id', '=', req.tenantId)])
          )
          .where('is_active', '=', true)
          .executeTakeFirst();
        if (!cat) return res.status(400).json({ error: 'validation.error', details: ['unknown category'] });
        reason = cat.category_key;
      }

      // 5. Staging isolation: insert directly into web_bookings
      // Official patients and appointments are NOT created until staff review & approval.
      let webBooking;
      try {
        webBooking = await db
          .insertInto('web_bookings')
          .values({
            tenant_id: req.tenantId,
            full_name: full_name.trim(),
            phone,
            dentist_id,
            category_id: category_id || null,
            appointment_date: when,
            duration_minutes: group.slot_minutes,
            status_key: 'web_booking.status.pending',
            notes: notes || null,
          })
          .returningAll()
          .executeTakeFirst();
      } catch (err) {
        if (err.code === '23505') {
          return res.status(409).json({ error: 'public.booking.slot_taken' });
        }
        throw err;
      }

      logger.info('public web booking created (pending staff approval)', {
        requestId: req.requestId,
        tenant: req.tenant.subdomain,
        webBookingId: webBooking.id,
      });

      try {
        const { emitToTenant } = require('../socket');
        emitToTenant(req.tenantId, 'web_booking_created', webBooking);
      } catch {
        // socket notification is non-blocking
      }

      res.status(201).json({
        id: webBooking.id,
        patient_code: 'WEB-' + webBooking.id.slice(0, 8).toUpperCase(),
        appointment_date: webBooking.appointment_date,
        duration_minutes: webBooking.duration_minutes,
        status_key: webBooking.status_key,
      });
    } catch (err) {
      next(err);
    }
  }
);

module.exports = router;
