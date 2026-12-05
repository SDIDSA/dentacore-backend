// The signed-in user's own clinic (tenant): profile + weekly opening hours.
//
//   GET   /api/v1/clinic                 profile (any staff member)
//   PATCH /api/v1/clinic                 update name/address/phone/email (admin)
//   GET   /api/v1/clinic/working-hours   weekly hours (any staff member)
//   PUT   /api/v1/clinic/working-hours   replace weekly hours (admin) -> regenerates every
//                                        active dentist's working_hours rows (booking portal slots)
//
// Profile fields other than `name` live in tenants.settings.profile; hours in
// tenants.settings.working_hours (see utils/clinicHours.js).

const express = require('express');
const rateLimit = require('express-rate-limit');
const { body, param, validationResult } = require('express-validator');
const { sql } = require('kysely');
const { authenticate, authorize } = require('../middleware/auth');
const db = require('../config/database');
const { normalizeHours, getClinicHours, applyClinicHours } = require('../utils/clinicHours');
const { exportClinic } = require('../utils/clinicExport');

const router = express.Router();
router.use(authenticate);

const PROFILE_FIELDS = ['address', 'phone', 'email'];

async function loadProfile(tenantId) {
  const t = await db
    .selectFrom('tenants')
    .select(['id', 'name', 'subdomain', 'logo_url', 'settings'])
    .where('id', '=', tenantId)
    .executeTakeFirst();
  if (!t) return null;
  const p = (t.settings && t.settings.profile) || {};
  return {
    id: t.id,
    name: t.name,
    subdomain: t.subdomain,
    logo_url: t.logo_url,
    address: p.address ?? null,
    phone: p.phone ?? null,
    email: p.email ?? null,
    billing_start_date: t.settings?.billing?.start_date ?? null,
  };
}

router.get('/', async (req, res, next) => {
  try {
    const profile = await loadProfile(req.tenantId);
    if (!profile) return res.status(404).json({ error: 'clinic.error.not_found' });
    res.json(profile);
  } catch (err) {
    next(err);
  }
});

router.patch('/',
  authorize('auth.role.admin'),
  body('name').optional().isString().trim().isLength({ min: 2, max: 255 }),
  body('address').optional({ nullable: true }).isString().trim().isLength({ max: 500 }),
  body('phone').optional({ nullable: true, checkFalsy: true }).matches(/^\+?[0-9 ]{6,20}$/),
  body('email').optional({ nullable: true, checkFalsy: true }).isEmail(),
  body('billing_start_date').optional({ nullable: true, checkFalsy: true }).isISO8601({ strict: true }),
  async (req, res, next) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ error: 'validation.error', details: errors.array() });
    }
    try {
      const before = await loadProfile(req.tenantId);
      if (!before) return res.status(404).json({ error: 'clinic.error.not_found' });

      const profilePatch = {};
      for (const f of PROFILE_FIELDS) {
        if (req.body[f] !== undefined) profilePatch[f] = req.body[f] === '' ? null : req.body[f];
      }
      const set = { updated_at: new Date() };
      if (req.body.name !== undefined) set.name = req.body.name;
      const settingsPatches = [];
      if (Object.keys(profilePatch).length) {
        settingsPatches.push(sql`jsonb_build_object('profile',
          COALESCE(settings->'profile', '{}'::jsonb) || ${JSON.stringify(profilePatch)}::jsonb)`);
      }
      if (req.body.billing_start_date !== undefined) {
        // work older than this date was billed outside the app and is never listed as unbilled
        const start = req.body.billing_start_date ? String(req.body.billing_start_date).slice(0, 10) : null;
        settingsPatches.push(sql`jsonb_build_object('billing',
          COALESCE(settings->'billing', '{}'::jsonb) || ${JSON.stringify({ start_date: start })}::jsonb)`);
      }
      if (settingsPatches.length) {
        set.settings = sql`COALESCE(settings, '{}'::jsonb) || ${sql.join(settingsPatches, sql` || `)}`;
      }
      await db.updateTable('tenants').set(set).where('id', '=', req.tenantId).execute();

      const after = await loadProfile(req.tenantId);
      if (req.audit) {
        await req.audit.log({
          action: 'UPDATE', entityType: 'tenants', entityId: req.tenantId, tenantId: req.tenantId,
          oldValues: before, newValues: after,
        }, db);
      }
      res.json(after);
    } catch (err) {
      next(err);
    }
  }
);

// ---- Letterhead printed on prescriptions, receipts and invoices

const LETTERHEAD_FIELDS = {
  name: 255, name_ar: 255, address: 500, address_ar: 500, phone: 60, footer: 300,
};
const PRACTITIONER_FIELDS = {
  print_name: 120, print_name_ar: 120, print_title: 120, print_title_ar: 120, order_number: 60,
};

const textFields = (spec) => Object.entries(spec).map(([field, max]) =>
  body(field).optional({ values: 'null' }).isString().trim().isLength({ max }));

function practitionerQuery(tenantId) {
  return db.selectFrom('users')
    .select(['id as user_id', 'full_name', ...Object.keys(PRACTITIONER_FIELDS)])
    .where('tenant_id', '=', tenantId)
    .where('status_key', '=', 'user.status.active')
    .orderBy('full_name');
}

async function loadLetterhead(tenantId) {
  const t = await db.selectFrom('tenants').select(['name', 'logo_url', 'settings'])
    .where('id', '=', tenantId).executeTakeFirst();
  if (!t) return null;
  const saved = t.settings?.letterhead || {};
  const profile = t.settings?.profile || {};
  return {
    name: saved.name || t.name,
    name_ar: saved.name_ar || null,
    address: saved.address || profile.address || null,
    address_ar: saved.address_ar || null,
    phone: saved.phone || profile.phone || null,
    footer: saved.footer || null,
    logo_url: t.logo_url || null,
    practitioners: await practitionerQuery(tenantId).execute(),
  };
}

router.get('/letterhead', async (req, res, next) => {
  try {
    const letterhead = await loadLetterhead(req.tenantId);
    if (!letterhead) return res.status(404).json({ error: 'clinic.error.not_found' });
    res.json(letterhead);
  } catch (err) {
    next(err);
  }
});

router.put('/letterhead',
  authorize('auth.role.admin'),
  ...textFields(LETTERHEAD_FIELDS),
  body('logo_url').optional({ values: 'falsy' }).isURL({ protocols: ['https'], require_protocol: true }),
  async (req, res, next) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ error: 'validation.error', details: errors.array() });
    }
    try {
      const before = await loadLetterhead(req.tenantId);
      if (!before) return res.status(404).json({ error: 'clinic.error.not_found' });
      const patch = {};
      for (const field of Object.keys(LETTERHEAD_FIELDS)) {
        if (req.body[field] !== undefined) patch[field] = req.body[field] || null;
      }
      const set = {
        updated_at: new Date(),
        settings: sql`COALESCE(settings, '{}'::jsonb) || jsonb_build_object('letterhead',
          COALESCE(settings->'letterhead', '{}'::jsonb) || ${JSON.stringify(patch)}::jsonb)`,
      };
      if (req.body.logo_url !== undefined) set.logo_url = req.body.logo_url || null;
      await db.updateTable('tenants').set(set).where('id', '=', req.tenantId).execute();
      const after = await loadLetterhead(req.tenantId);
      if (req.audit) {
        await req.audit.log({
          action: 'UPDATE', entityType: 'tenants', entityId: req.tenantId, tenantId: req.tenantId,
          oldValues: { ...before, practitioners: undefined },
          newValues: { ...after, practitioners: undefined },
        }, db);
      }
      res.json(after);
    } catch (err) {
      next(err);
    }
  }
);

// Printed identity of one prescriber: editable by an admin or by that person.
router.put('/practitioners/:userId',
  param('userId').isUUID(),
  ...textFields(PRACTITIONER_FIELDS),
  async (req, res, next) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ error: 'validation.error', details: errors.array() });
    }
    if (req.params.userId !== req.user.id && !req.user.role_keys?.includes('auth.role.admin')) {
      return res.status(403).json({ error: 'auth.error.forbidden' });
    }
    try {
      const find = () => practitionerQuery(req.tenantId).where('id', '=', req.params.userId).executeTakeFirst();
      const before = await find();
      if (!before) return res.status(404).json({ error: 'user.error.not_found' });
      const patch = {};
      for (const field of Object.keys(PRACTITIONER_FIELDS)) {
        if (req.body[field] !== undefined) patch[field] = req.body[field] || null;
      }
      if (Object.keys(patch).length) {
        await db.updateTable('users').set(patch)
          .where('id', '=', req.params.userId).where('tenant_id', '=', req.tenantId).execute();
      }
      const after = await find();
      if (req.audit) {
        await req.audit.log({
          action: 'UPDATE', entityType: 'users', entityId: req.params.userId, tenantId: req.tenantId,
          oldValues: before, newValues: after,
        }, db);
      }
      res.json(after);
    } catch (err) {
      next(err);
    }
  }
);

// ---- Data ownership: the whole clinic as a zip of CSV files

const exportLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 5,
  keyGenerator: (req) => req.tenantId,
  message: { error: 'clinic.error.export_limit' },
  standardHeaders: true,
  legacyHeaders: false,
  skip: () => process.env.NODE_ENV === 'test',
});

router.get('/export', authorize('auth.role.admin'), exportLimiter, async (req, res, next) => {
  try {
    const { zip, counts } = await db.transaction().setIsolationLevel('repeatable read')
      .execute((trx) => exportClinic(trx, req.tenantId));
    if (req.audit) {
      await req.audit.log({
        action: 'CREATE', entityType: 'data_export', entityId: req.tenantId, tenantId: req.tenantId,
        newValues: counts,
      }, db);
    }
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition',
      `attachment; filename="clinic-data-${new Date().toISOString().slice(0, 10)}.zip"`);
    res.send(zip);
  } catch (err) {
    next(err);
  }
});

router.get('/working-hours', async (req, res, next) => {
  try {
    res.json(await getClinicHours(db, req.tenantId));
  } catch (err) {
    next(err);
  }
});

router.put('/working-hours', authorize('auth.role.admin'), async (req, res, next) => {
  const { value, error } = normalizeHours(req.body);
  if (error) return res.status(400).json({ error });
  try {
    const before = await getClinicHours(db, req.tenantId);
    const dentists = await db.transaction().execute((trx) => applyClinicHours(trx, req.tenantId, value));
    if (req.audit) {
      await req.audit.log({
        action: 'UPDATE', entityType: 'working_hours', entityId: req.tenantId, tenantId: req.tenantId,
        oldValues: before, newValues: value,
      }, db);
    }
    res.json({ ...value, dentists_updated: dentists });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
