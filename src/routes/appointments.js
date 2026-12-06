const express = require('express');
const { body, param, query, validationResult } = require('express-validator');
const { authenticate, authorize, frontDesk } = require('../middleware/auth');
const { consumeActMaterials } = require('../utils/stock');
const { BillingError, sendBillingError, lockRequest, money } = require('../utils/billing');
const { VALID_TOOTH_NUMBERS } = require('./treatments');
const conflictResolution = require('../middleware/conflictResolution');
const { sql } = require('kysely');
const db = require('../config/database');
const { parsePagination, wrapPaginatedResponse } = require('../utils/paginate');
const { emitToTenant } = require('../socket');
const { foldedMatch } = require('../utils/search');

const {
  isActive, wantsOverlap, guardOverlap, bookingTransaction, sendOverlap, withOverride,
} = require('../utils/appointmentOverlap');
const router = express.Router();

router.use(authenticate);
router.use(conflictResolution);

// Helper function to validate ISO8601 date
function isValidISO8601(dateString) {
  const date = new Date(dateString);
  return date instanceof Date && !Number.isNaN(date.getTime());
}

async function tenantRefExists(tenantId, table, id) {
  if (!id) return true;
  let query = db
    .selectFrom(table)
    .select('id')
    .where('id', '=', id);
  if (table === 'treatment_categories') {
    query = query.where((eb) =>
      eb.or([
        eb('tenant_id', '=', tenantId),
        eb('tenant_id', 'is', null)
      ])
    );
  } else {
    query = query.where('tenant_id', '=', tenantId);
  }
  const row = await query.executeTakeFirst();
  return !!row;
}

// Search appointments by patient or dentist name
router.get('/search', async (req, res, next) => {
  try {
    const { search: query } = req.query;
    if (!query || query.trim().length === 0) {
      return res.json([]);
    }

    const results = await db
      .selectFrom('appointments')
      .select('appointments.id')
      .innerJoin('patients', 'appointments.patient_id', 'patients.id')
      .innerJoin('users', 'appointments.dentist_id', 'users.id')
      .where('appointments.tenant_id', '=', req.tenantId)
      .where((eb) =>
        eb.or([
          foldedMatch('patients.full_name', query),
          foldedMatch('users.full_name', query),
        ])
      )
      .limit(20)
      .execute();

    res.json(results.map(r => r.id));
  } catch (error) {
    next(error);
  }
});

// Get appointments
router.get('/', async (req, res, next) => {
  try {
    const pag = parsePagination(req);
    const { dentist_id, patient_id, date, status_key } = req.query;

    let query = db
      .selectFrom('appointments')
      .innerJoin('patients', 'appointments.patient_id', 'patients.id')
      .innerJoin('users', 'appointments.dentist_id', 'users.id')
      .select(['appointments.id'])
      .where('appointments.tenant_id', '=', req.tenantId);

    if (dentist_id) {
      query = query.where('appointments.dentist_id', '=', dentist_id);
    }

    if (patient_id) {
      query = query.where('appointments.patient_id', '=', patient_id);
    }

    if (date) {
      query = query.where(sql`DATE(appointments.appointment_date)`, '=', date);
    }

    if (status_key) {
      query = query.where('appointments.status_key', '=', status_key);
    }

    if (pag.paginate) {
      query = query.select([sql`COUNT(*) OVER()`.as('count')]);
    }

    const appointments = await query
      .orderBy('appointments.appointment_date', 'asc')
      .limit(pag.paginate ? pag.limit : null)
      .offset(pag.paginate ? pag.offset : null)
      .execute();

    const ids = appointments.map(a => a.id);
    if (pag.paginate) {
      const count = appointments.length > 0 ? Number(appointments[0].count) : 0;
      res.json(wrapPaginatedResponse(ids, count, pag.limit, pag.offset));
    } else {
      res.json(ids);
    }
  } catch (error) {
    next(error);
  }
});

// Get appointments between start and end dates (inclusive)
router.get('/range',
  query('start_date').isISO8601(),
  query('end_date').isISO8601(),
  async (req, res, next) => {
    try {
      const { start_date, end_date, dentist_id, patient_id, status_key } = req.query;

      if (!start_date || !end_date) {
        return res.status(400).json({ error: 'validation.error', details: 'start_date and end_date are required' });
      }

      if (!isValidISO8601(start_date) || !isValidISO8601(end_date)) {
        return res.status(400).json({ error: 'validation.error', details: 'start_date and end_date must be valid ISO8601 dates' });
      }

      let end = end_date + ' 23:59:59';

      let query = db
        .selectFrom('appointments')
        .select(['appointments.id'])
        .where('appointments.appointment_date', '>=', start_date)
        .where('appointments.appointment_date', '<=', end)
        .where('appointments.tenant_id', '=', req.tenantId);

      if (dentist_id) {
        query = query.where('appointments.dentist_id', '=', dentist_id);
      }

      if (patient_id) {
        query = query.where('appointments.patient_id', '=', patient_id);
      }

      if (status_key) {
        query = query.where('appointments.status_key', '=', status_key);
      }

      const appointments = await query
        .orderBy('appointments.appointment_date', 'asc')
        .execute();

      const appointmentIds = appointments.map(appointment => appointment.id);
      res.json(appointmentIds);
    } catch (error) {
      next(error);
    }
  }
);

// Get appointments by IDs (batch)
router.get('/batch', async (req, res, next) => {
  try {
    const { ids } = req.query;
    if (!ids) {
      return res.status(400).json({ error: 'ids query parameter is required' });
    }

    const idArray = ids.split(',').map(id => id.trim()).filter(id => id.length > 0);
    if (idArray.length === 0) {
      return res.json([]);
    }

    const appointments = await db
      .selectFrom('appointments')
      .innerJoin('patients', 'appointments.patient_id', 'patients.id')
      .innerJoin('users', 'appointments.dentist_id', 'users.id')
      .leftJoin('treatment_categories as tc', 'appointments.category_id', 'tc.id')
      .select([
        'appointments.id',
        'appointments.patient_id',
        'appointments.dentist_id',
        'appointments.category_id',
        'appointments.appointment_date',
        'appointments.duration_minutes',
        'appointments.status_key',
        'appointments.reason',
        'appointments.notes',
        'appointments.created_at',
        'patients.full_name as patient_name',
        'patients.phone as patient_phone',
        'users.full_name as dentist_name',
        'tc.category_key as category_key'
      ])
      .where('appointments.id', 'in', idArray)
      .where('appointments.tenant_id', '=', req.tenantId)
      .execute();

    res.json(appointments);
  } catch (error) {
    next(error);
  }
});

router.get('/:id',
  param('id').isUUID(),
  async (req, res, next) => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        return res.status(400).json({ error: 'validation.error', details: errors.array() });
      }

      let appointment = await db
        .selectFrom('appointments')
        .innerJoin('patients', 'appointments.patient_id', 'patients.id')
        .innerJoin('users', 'appointments.dentist_id', 'users.id')
        .leftJoin('treatment_categories as tc', 'appointments.category_id', 'tc.id')
        .select([
          'appointments.id',
          'appointments.patient_id',
          'appointments.dentist_id',
          'appointments.category_id',
          'appointments.appointment_date',
          'appointments.duration_minutes',
          'appointments.status_key',
          'appointments.reason',
          'appointments.notes',
          'appointments.created_at',
          'patients.full_name as patient_name',
          'patients.phone as patient_phone',
          'users.full_name as dentist_name',
          'tc.category_key as category_key'
        ])
        .where('appointments.id', '=', req.params.id)
        .where('appointments.tenant_id', '=', req.tenantId)
        .executeTakeFirst();

      if (!appointment) {
        appointment = (await db
          .selectFrom('audit_logs')
          .select('old_values')
          .where('entity_type', '=', 'appointments')
          .where('action', '=', 'DELETE')
          .where('entity_id', '=', req.params.id)
          .where('tenant_id', '=', req.tenantId)
          .executeTakeFirst())?.old_values;

        if (!appointment) {
          return res.status(404).json({ error: 'appointment.error.not_found' });
        }
      }

      res.json(appointment);
    } catch (error) {
      next(error);
    }
  }
);

/**
 * Re-checks the slot only when a change can create a clash: another dentist, start or length, or a
 * cancelled / no-show booking coming back. Other edits of a double booking must stay possible.
 */
async function guardChange(trx, req, current, change) {
  if (!isActive(change.status_key ?? current.status_key)) return [];

  const dentistId = change.dentist_id || current.dentist_id;
  const duration = change.duration_minutes || current.duration_minutes;
  const date = change.appointment_date || current.appointment_date;
  let moved = dentistId !== current.dentist_id || Number(duration) !== Number(current.duration_minutes);
  if (!moved && change.appointment_date) {
    // compared by the database, which also parses the new value; clients may drop the seconds
    const row = await trx
      .selectFrom('appointments')
      .select(sql`date_trunc('minute', appointment_date) <> date_trunc('minute', ${change.appointment_date}::timestamptz)`
        .as('moved'))
      .where('id', '=', current.id)
      .executeTakeFirstOrThrow();
    moved = row.moved;
  }
  if (!moved && isActive(current.status_key)) return [];

  return guardOverlap(trx, req.tenantId, { dentistId, date, duration, excludeId: current.id },
    wantsOverlap(req.body));
}

// Create appointment
router.post('/',
  body('patient_id').isUUID(),
  body('dentist_id').isUUID(),
  body('category_id').optional({ nullable: true }).isUUID(),
  body('appointment_date').isISO8601(),
  body('duration_minutes').isInt({ min: 1, max: 480 }),
  body('allow_overlap').optional().isBoolean(),
  async (req, res, next) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ error: 'validation.error', details: errors.array() });
    }

    try {
      const { patient_id, dentist_id, category_id, appointment_date, duration_minutes, reason, notes } = req.body;

      for (const [field, table] of [['patient_id', 'patients'], ['dentist_id', 'users'], ['category_id', 'treatment_categories']]) {
        if (req.body[field] && !(await tenantRefExists(req.tenantId, table, req.body[field]))) {
          return res.status(400).json({ error: 'validation.error', details: `${field} is invalid` });
        }
      }

      let overridden = [];
      const appointment = await bookingTransaction(db, async (trx) => {
        overridden = await guardOverlap(trx, req.tenantId,
          { dentistId: dentist_id, date: appointment_date, duration: duration_minutes }, wantsOverlap(req.body));

        return await trx
          .insertInto('appointments')
          .values({
            patient_id,
            dentist_id,
            category_id: category_id || null,
            appointment_date,
            duration_minutes,
            status_key: 'appt.status.scheduled',
            reason: reason || null,
            notes: notes || null,
            created_by: req.user.id,
            tenant_id: req.tenantId
          })
          .returningAll()
          .executeTakeFirst();
      });
      // Log the appointment creation
      if (req.audit) {
        await req.audit.log({
          action: 'CREATE',
          entityType: 'appointments',
          entityId: appointment.id,
          tenantId: req.tenantId,
          newValues: withOverride(appointment, overridden)
        }, db);
      }

      emitToTenant(req.tenantId, 'appointment:created', {
        id: appointment.id,
        patient_id: appointment.patient_id,
        appointment_date: appointment.appointment_date,
      });

      res.status(201).json(appointment);
    } catch (error) {
      if (sendOverlap(res, error)) return;
      next(error);
    }
  }
);

// Update appointment
router.patch('/:id',
  param('id').isUUID(),
  body('patient_id').optional().isUUID(),
  body('dentist_id').optional().isUUID(),
  body('category_id').optional({ nullable: true }).isUUID(),
  body('appointment_date').optional().isISO8601(),
  body('duration_minutes').optional().isInt({ min: 1, max: 480 }),
  body('allow_overlap').optional().isBoolean(),
  body('status_key').optional().isIn([
    'appt.status.scheduled', 'appt.status.confirmed', 'appt.status.in_progress',
    'appt.status.completed', 'appt.status.cancelled', 'appt.status.no_show'
  ]),
  body('reason').optional().isString(),
  body('notes').optional().isString(),
  async (req, res, next) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ error: 'validation.error', details: errors.array() });
    }

    try {
      // Get the current appointment for audit logging
      const currentAppointment = await db
        .selectFrom('appointments')
        .selectAll()
        .where('id', '=', req.params.id)
        .where('tenant_id', '=', req.tenantId)
        .executeTakeFirst();

      if (!currentAppointment) {
        return res.status(404).json({ error: 'appointment.error.not_found' });
      }

      if (res.conflictCheck(currentAppointment)) return;

      const { patient_id, dentist_id, category_id, appointment_date, duration_minutes, status_key, reason, notes } = req.body;

      for (const [field, table] of [['patient_id', 'patients'], ['dentist_id', 'users'], ['category_id', 'treatment_categories']]) {
        if (req.body[field] !== undefined && !(await tenantRefExists(req.tenantId, table, req.body[field]))) {
          return res.status(400).json({ error: 'validation.error', details: `${field} is invalid` });
        }
      }

      // Build update object with only provided fields
      const updateData = {};
      if (patient_id !== undefined) updateData.patient_id = patient_id;
      if (dentist_id !== undefined) updateData.dentist_id = dentist_id;
      if (category_id !== undefined) updateData.category_id = category_id || null;
      if (appointment_date !== undefined) updateData.appointment_date = appointment_date;
      if (duration_minutes !== undefined) updateData.duration_minutes = duration_minutes;
      if (status_key !== undefined) updateData.status_key = status_key;
      if (reason !== undefined) updateData.reason = reason;
      if (notes !== undefined) updateData.notes = notes;
      updateData.updated_at = new Date();

      let overridden = [];
      const appointment = await bookingTransaction(db, async (trx) => {
        overridden = await guardChange(trx, req, currentAppointment, {
          dentist_id, appointment_date, duration_minutes, status_key,
        });

        return await trx
          .updateTable('appointments')
          .set(updateData)
          .where('id', '=', req.params.id)
          .where('tenant_id', '=', req.tenantId)
          .returningAll()
          .executeTakeFirst();
      });

      // Log the appointment update
      if (req.audit) {
        await req.audit.log({
          action: 'UPDATE',
          entityType: 'appointments',
          entityId: appointment.id,
          tenantId: req.tenantId,
          oldValues: currentAppointment,
          newValues: withOverride(appointment, overridden)
        }, db);
      }

      emitToTenant(req.tenantId, 'appointment:updated', {
        id: appointment.id,
        patient_id: appointment.patient_id,
        status_key: appointment.status_key,
      });

      res.json(appointment);
    } catch (error) {
      if (sendOverlap(res, error)) return;
      next(error);
    }
  }
);

// Update appointment status
router.patch('/:id/status',
  body('status_key').isIn([
    'appt.status.scheduled', 'appt.status.confirmed', 'appt.status.in_progress',
    'appt.status.completed', 'appt.status.cancelled', 'appt.status.no_show'
  ]),
  body('allow_overlap').optional().isBoolean(),
  async (req, res, next) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ error: 'validation.error', details: errors.array() });
    }

    try {
      const { status_key } = req.body;

      const currentAppointment = await db
        .selectFrom('appointments')
        .selectAll()
        .where('id', '=', req.params.id)
        .where('tenant_id', '=', req.tenantId)
        .executeTakeFirst();

      if (!currentAppointment) {
        return res.status(404).json({ error: 'appointment.error.not_found' });
      }

      let overridden = [];
      const appointment = await bookingTransaction(db, async (trx) => {
        overridden = await guardChange(trx, req, currentAppointment, { status_key });

        return await trx
          .updateTable('appointments')
          .set({
            status_key,
            updated_at: new Date()
          })
          .where('id', '=', req.params.id)
          .where('tenant_id', '=', req.tenantId)
          .returningAll()
          .executeTakeFirst();
      });

      // Log the status update
      if (req.audit) {
        await req.audit.log({
          action: 'UPDATE',
          entityType: 'appointments',
          entityId: appointment.id,
          tenantId: req.tenantId,
          oldValues: { status_key: currentAppointment.status_key },
          newValues: withOverride({ status_key: appointment.status_key }, overridden)
      }, db);
      }

      res.json(appointment);
    } catch (error) {
      if (sendOverlap(res, error)) return;
      next(error);
    }
  }
);

// Delete appointment
router.delete('/:id',
  frontDesk,
  param('id').isUUID(),
  async (req, res, next) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ error: 'validation.error', details: errors.array() });
    }

    try {
      const appointment = await db
        .selectFrom('appointments')
        .selectAll()
        .where('id', '=', req.params.id)
        .where('tenant_id', '=', req.tenantId)
        .executeTakeFirst();

      if (!appointment) {
        return res.status(404).json({ error: 'appointment.error.not_found' });
      }

      // Check for invoices before deleting (via treatment_records → invoice_items)
      const hasInvoices = await db
        .selectFrom('treatment_records')
        .innerJoin('invoice_items', 'invoice_items.treatment_record_id', 'treatment_records.id')
        .innerJoin('invoices', 'invoices.id', 'invoice_items.invoice_id')
        .select('invoices.id')
        .where('treatment_records.appointment_id', '=', req.params.id)
        .where('invoices.tenant_id', '=', req.tenantId)
        .executeTakeFirst();

      if (hasInvoices) {
        return res.status(400).json({ error: 'appointment.error.has_invoices' });
      }

      await db
        .deleteFrom('appointments')
        .where('id', '=', req.params.id)
        .where('tenant_id', '=', req.tenantId)
        .execute();

      appointment.status_key = 'appt.status.deleted';

      if (req.audit) {
        await req.audit.log({
          action: 'DELETE',
          entityType: 'appointments',
          entityId: appointment.id,
          tenantId: req.tenantId,
          oldValues: appointment,
          newValues: null
        }, db);
      }

      emitToTenant(req.tenantId, 'appointment:deleted', { id: appointment.id });

      res.status(204).end();
    } catch (error) {
      next(error);
    }
  }
);

// POST /:id/complete - record the acts performed during a visit.
// One treatment per act and tooth, linked to the appointment, priced from the list,
// stock deducted. Safe to repeat with the same client_request_id.
router.post('/:id/complete',
  authorize('auth.role.admin', 'auth.role.dentist'),
  param('id').isUUID(),
  body('client_request_id').isUUID(),
  body('treatments').isArray({ min: 1, max: 50 }),
  body('treatments.*.clinical_act_id').isUUID(),
  body('treatments.*.tooth_numbers').optional().isArray({ max: 52 }),
  body('treatments.*.tooth_numbers.*').isIn(VALID_TOOTH_NUMBERS),
  body('treatments.*.price_dzd').optional({ values: 'null' }).isFloat({ min: 0, max: 100000000 }),
  body('treatments.*.diagnosis').optional({ values: 'null' }).isString(),
  body('treatments.*.notes').optional({ values: 'null' }).isString(),
  body('treatments.*.plan_id').optional({ values: 'null' }).isUUID(),
  async (req, res, next) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ error: 'validation.error', details: errors.array() });
    }
    try {
      const requestId = req.body.client_request_id;
      const outcome = await db.transaction().execute(async (trx) => {
        await lockRequest(trx, req.tenantId, requestId);
        const appointment = await trx
          .selectFrom('appointments')
          .selectAll()
          .where('id', '=', req.params.id)
          .where('tenant_id', '=', req.tenantId)
          .forUpdate()
          .executeTakeFirst();
        if (!appointment) throw new BillingError('appointment.error.not_found', 404);

        const previous = await trx
          .selectFrom('treatment_records')
          .selectAll()
          .where('tenant_id', '=', req.tenantId)
          .where('client_request_id', '=', requestId)
          .execute();
        if (previous.length) {
          return { replayed: true, appointment, treatments: previous, stock_warnings: [] };
        }
        if (['appt.status.cancelled', 'appt.status.no_show'].includes(appointment.status_key)) {
          throw new BillingError('appointment.error.not_completable');
        }

        const treatments = [];
        const warnings = [];
        for (const entry of req.body.treatments) {
          const act = await trx
            .selectFrom('clinical_acts')
            .selectAll()
            .where('id', '=', entry.clinical_act_id)
            .where((eb) => eb.or([eb('tenant_id', '=', req.tenantId), eb('tenant_id', 'is', null)]))
            .executeTakeFirst();
          if (!act) throw new BillingError('validation.error', 400, 'clinical_act_id is invalid');
          if (entry.plan_id) {
            const plan = await trx
              .selectFrom('treatment_plans')
              .select('id')
              .where('id', '=', entry.plan_id)
              .where('tenant_id', '=', req.tenantId)
              .where('patient_id', '=', appointment.patient_id)
              .executeTakeFirst();
            if (!plan) throw new BillingError('validation.error', 400, 'plan_id is invalid');
          }
          const price = entry.price_dzd === undefined || entry.price_dzd === null
            ? money(act.standard_cost_dzd) : money(entry.price_dzd);
          const teeth = entry.tooth_numbers?.length ? [...new Set(entry.tooth_numbers)] : [null];
          for (const tooth of teeth) {
            const row = await trx
              .insertInto('treatment_records')
              .values({
                tenant_id: req.tenantId,
                patient_id: appointment.patient_id,
                dentist_id: appointment.dentist_id,
                appointment_id: appointment.id,
                clinical_act_id: act.id,
                category_id: act.category_id,
                plan_id: entry.plan_id || null,
                treatment_date: appointment.appointment_date,
                tooth_number: tooth,
                diagnosis: entry.diagnosis?.trim() || act.name,
                treatment_performed: act.name,
                notes: entry.notes || null,
                estimated_cost_dzd: price,
                client_request_id: requestId,
              })
              .returningAll()
              .executeTakeFirst();
            treatments.push(row);
            warnings.push(...await consumeActMaterials(trx, {
              tenantId: req.tenantId, actId: act.id, treatmentId: row.id, userId: req.user.id,
            }));
          }
        }

        const updated = await trx
          .updateTable('appointments')
          .set({ status_key: 'appt.status.completed', updated_at: new Date() })
          .where('id', '=', appointment.id)
          .returningAll()
          .executeTakeFirst();
        return { replayed: false, appointment: updated, previousStatus: appointment.status_key, treatments, stock_warnings: warnings };
      });

      if (!outcome.replayed) {
        if (req.audit) {
          for (const treatment of outcome.treatments) {
            await req.audit.log({
              action: 'CREATE', entityType: 'treatment_records', entityId: treatment.id,
              tenantId: req.tenantId, newValues: treatment,
            }, db);
          }
          await req.audit.log({
            action: 'UPDATE', entityType: 'appointments', entityId: outcome.appointment.id,
            tenantId: req.tenantId,
            oldValues: { status_key: outcome.previousStatus },
            newValues: { status_key: outcome.appointment.status_key },
          }, db);
        }
        emitToTenant(req.tenantId, 'appointment:updated', { id: outcome.appointment.id });
      }
      res.status(outcome.replayed ? 200 : 201).json({
        appointment: outcome.appointment,
        treatments: outcome.treatments,
        stock_warnings: outcome.stock_warnings,
      });
    } catch (error) {
      if (!sendBillingError(res, error)) next(error);
    }
  }
);

module.exports = router;
