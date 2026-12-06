const express = require('express');
const { body, param, validationResult } = require('express-validator');
const { authenticate, authorize, clinicalStaff } = require('../middleware/auth');
const { consumeActMaterials, reverseTreatmentStock } = require('../utils/stock');
const { isBilled } = require('../utils/billing');
const conflictResolution = require('../middleware/conflictResolution');
const { sql } = require('kysely');
const db = require('../config/database');
const { parsePagination, wrapPaginatedResponse } = require('../utils/paginate');
const { foldedMatch } = require('../utils/search');

const router = express.Router();

router.use(authenticate);
router.use(conflictResolution);

async function tenantRefExists(tenantId, table, id) {
  if (!id) return true;
  let query = db
    .selectFrom(table)
    .select('id')
    .where('id', '=', id);
  // treatment_categories and clinical_acts are hybrid: NULL tenant_id = global defaults
  if (table === 'treatment_categories' || table === 'clinical_acts') {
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

async function validateTreatmentRefs(req, res) {
  const refs = [
    ['patient_id', 'patients'],
    ['dentist_id', 'users'],
    ['appointment_id', 'appointments'],
    ['plan_id', 'treatment_plans'],
    ['category_id', 'treatment_categories'],
    ['clinical_act_id', 'clinical_acts']
  ];
  for (const [field, table] of refs) {
    if (req.body[field] !== undefined && !(await tenantRefExists(req.tenantId, table, req.body[field]))) {
      res.status(400).json({ error: 'validation.error', details: `${field} is invalid` });
      return false;
    }
  }
  return true;
}

const VALID_TOOTH_NUMBERS = [
  '11', '12', '13', '14', '15', '16', '17', '18',
  '21', '22', '23', '24', '25', '26', '27', '28',
  '31', '32', '33', '34', '35', '36', '37', '38',
  '41', '42', '43', '44', '45', '46', '47', '48',
  '51', '52', '53', '54', '55',
  '61', '62', '63', '64', '65',
  '71', '72', '73', '74', '75',
  '81', '82', '83', '84', '85'
];

// Search treatments
router.get('/search', async (req, res, next) => {
  try {
    const { search: query } = req.query;
    if (!query || query.trim().length === 0) {
      return res.json([]);
    }

    const results = await db
      .selectFrom('treatment_records')
      .select('treatment_records.id')
      .innerJoin('patients', 'treatment_records.patient_id', 'patients.id')
      .leftJoin('clinical_acts', 'treatment_records.clinical_act_id', 'clinical_acts.id')
      .where('treatment_records.tenant_id', '=', req.tenantId)
      .where((eb) =>
        eb.or([
          foldedMatch('treatment_records.diagnosis', query),
          foldedMatch('treatment_records.treatment_performed', query),
          foldedMatch('patients.full_name', query),
          foldedMatch('clinical_acts.name', query),
          foldedMatch('clinical_acts.act_code', query),
        ])
      )
      .limit(20)
      .execute();

    res.json(results.map(r => r.id));
  } catch (error) {
    next(error);
  }
});

// Get all active treatment categories (hybrid: global + tenant-specific)
router.get('/categories', async (req, res, next) => {
  try {
    const categories = await db
      .selectFrom('treatment_categories as tc')
      .select(['tc.id', 'tc.category_key', 'tc.description', 'tc.default_duration_minutes', 'tc.parent_id'])
      .select(sql`CASE WHEN tc.tenant_id IS NULL THEN true ELSE false END`.as('is_global'))
      .where((eb) =>
        eb.or([eb('tc.tenant_id', 'is', null), eb('tc.tenant_id', '=', req.tenantId)])
      )
      .where('tc.is_active', '=', true)
      .orderBy('tc.category_key')
      .execute();
    res.json(categories);
  } catch (error) {
    next(error);
  }
});

// Get treatment IDs with optional filters
router.get('/', async (req, res, next) => {
  try {
    const pag = parsePagination(req);
    const { patient_id, dentist_id, plan_id, start_date, end_date, treatment_type, clinical_act_id } = req.query;

    let query = db
      .selectFrom('treatment_records')
      .select(['treatment_records.id'])
      .where('treatment_records.tenant_id', '=', req.tenantId);

    if (patient_id) {
      query = query.where('treatment_records.patient_id', '=', patient_id);
    }

    if (dentist_id) {
      query = query.where('treatment_records.dentist_id', '=', dentist_id);
    }

    if (start_date) {
      query = query.where('treatment_records.treatment_date', '>=', start_date);
    }

    if (end_date) {
      query = query.where('treatment_records.treatment_date', '<=', end_date + ' 23:59:59');
    }

    if (plan_id) {
      query = query.where('treatment_records.plan_id', '=', plan_id);
    }

    if (treatment_type) {
      query = query.where('treatment_records.category_id', '=', treatment_type);
    }

    if (clinical_act_id) {
      query = query.where('treatment_records.clinical_act_id', '=', clinical_act_id);
    }

    if (pag.paginate) {
      query = query.select([sql`COUNT(*) OVER()`.as('count')]);
    }

    const treatments = await query
      .orderBy('treatment_records.treatment_date', 'desc')
      .limit(pag.paginate ? pag.limit : null)
      .offset(pag.paginate ? pag.offset : null)
      .execute();

    const treatmentIds = treatments.map(t => t.id);
    if (pag.paginate) {
      const count = treatments.length > 0 ? Number(treatments[0].count) : 0;
      res.json(wrapPaginatedResponse(treatmentIds, count, pag.limit, pag.offset));
    } else {
      res.json(treatmentIds);
    }
  } catch (error) {
    next(error);
  }
});

// Get treatments by IDs (batch)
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

    const treatments = await db
      .selectFrom('treatment_records')
      .innerJoin('patients', 'treatment_records.patient_id', 'patients.id')
      .innerJoin('users', 'treatment_records.dentist_id', 'users.id')
      .select([
        'treatment_records.id',
        'treatment_records.patient_id',
        'treatment_records.appointment_id',
        'treatment_records.dentist_id',
        'treatment_records.category_id',
        'treatment_records.clinical_act_id',
        'treatment_records.treatment_date',
        'treatment_records.tooth_number',
        'treatment_records.diagnosis',
        'treatment_records.treatment_performed',
        'treatment_records.notes',
        'treatment_records.estimated_cost_dzd',
        'treatment_records.created_at',
        'treatment_records.updated_at',
        'patients.full_name as patient_name',
        'patients.patient_code',
        'users.full_name as dentist_name'
      ])
      .where('treatment_records.id', 'in', idArray)
      .where('treatment_records.tenant_id', '=', req.tenantId)
      .execute();

    res.json(treatments);
  } catch (error) {
    next(error);
  }
});

// Get treatment by ID
router.get('/:id',
  param('id').isUUID(),
  async (req, res, next) => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        return res.status(400).json({ error: 'validation.error', details: errors.array() });
      }

      let treatment = await db
        .selectFrom('treatment_records')
        .innerJoin('patients', 'treatment_records.patient_id', 'patients.id')
        .innerJoin('users', 'treatment_records.dentist_id', 'users.id')
        .select([
          'treatment_records.id',
          'treatment_records.patient_id',
          'treatment_records.appointment_id',
          'treatment_records.dentist_id',
          'treatment_records.category_id',
          'treatment_records.clinical_act_id',
          'treatment_records.treatment_date',
          'treatment_records.tooth_number',
          'treatment_records.diagnosis',
          'treatment_records.treatment_performed',
          'treatment_records.notes',
          'treatment_records.estimated_cost_dzd',
          'treatment_records.created_at',
          'treatment_records.updated_at',
          'patients.full_name as patient_name',
          'patients.patient_code',
          'users.full_name as dentist_name'
        ])
        .where('treatment_records.id', '=', req.params.id)
        .where('treatment_records.tenant_id', '=', req.tenantId)
        .executeTakeFirst();

      if (!treatment) {
        treatment = (await db
          .selectFrom('audit_logs')
          .select('old_values')
          .where('entity_type', '=', 'treatment_records')
          .where('action', '=', 'DELETE')
          .where('entity_id', '=', req.params.id)
          .where('tenant_id', '=', req.tenantId)
          .executeTakeFirst())?.old_values;

        if (!treatment) {
          return res.status(404).json({ error: 'treatment.error.not_found' });
        }

        if (treatment.patient_id) {
          const patient = await db
            .selectFrom('patients')
            .select(['full_name', 'patient_code'])
            .where('id', '=', treatment.patient_id)
            .where('tenant_id', '=', req.tenantId)
            .executeTakeFirst();
          if (patient) {
            treatment.patient_name = patient.full_name;
            treatment.patient_code = patient.patient_code;
          }
        }

        if (treatment.dentist_id) {
          const dentist = await db
            .selectFrom('users')
            .select('full_name')
            .where('id', '=', treatment.dentist_id)
            .where('tenant_id', '=', req.tenantId)
            .executeTakeFirst();
          if (dentist) {
            treatment.dentist_name = dentist.full_name;
          }
        }
      }

      res.json(treatment);
    } catch (error) {
      next(error);
    }
  }
);

// Create treatment record
router.post('/',
  clinicalStaff,
  body('patient_id').optional().isUUID(),
  body('dentist_id').optional().isUUID(),
  body('treatment_date').optional().isISO8601(),
  body('diagnosis').notEmpty(),
  body('treatment_performed').notEmpty(),
  body('estimated_cost_dzd').isFloat({ min: 0 }),
  body('appointment_id').optional().isUUID(),
  body('plan_id').optional().isUUID(),
  body('category_id').optional().isUUID(),
  body('clinical_act_id').optional().isUUID(),
  body('tooth_number').optional().isIn(VALID_TOOTH_NUMBERS),
  async (req, res, next) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ error: 'validation.error', details: errors.array() });
    }

    try {
      if (!(await validateTreatmentRefs(req, res))) return;

      const {
        patient_id,
        dentist_id,
        treatment_date,
        appointment_id,
        plan_id,
        category_id,
        clinical_act_id,
        tooth_number,
        diagnosis,
        treatment_performed,
        notes,
        estimated_cost_dzd
      } = req.body;

      const treatment = await db.transaction().execute(async (trx) => {
        const createdTreatment = await trx
          .insertInto('treatment_records')
          .values({
            patient_id,
            dentist_id,
            treatment_date,
            appointment_id: appointment_id || null,
            plan_id: plan_id || null,
            category_id: category_id || null,
            clinical_act_id: clinical_act_id || null,
            tooth_number: tooth_number || null,
            diagnosis,
            treatment_performed,
            notes: notes || null,
            estimated_cost_dzd,
            tenant_id: req.tenantId
          })
          .returningAll()
          .executeTakeFirst();

        createdTreatment.stock_warnings = await consumeActMaterials(trx, {
          tenantId: req.tenantId,
          actId: clinical_act_id,
          treatmentId: createdTreatment.id,
          userId: req.user?.id,
        });

        return createdTreatment;
      });

      // Log the treatment creation
      if (req.audit) {
        await req.audit.log({
          action: 'CREATE',
          entityType: 'treatment_records',
          entityId: treatment.id,
          tenantId: req.tenantId,
          newValues: treatment
        }, db);
      }

      res.status(201).json(treatment);
    } catch (error) {
      next(error);
    }
  }
);

// Mark work as settled outside the system (or undo it), so it leaves the unbilled list
router.post('/:id/exclude-billing',
  authorize('auth.role.admin', 'auth.role.receptionist'),
  param('id').isUUID(),
  body('excluded').isBoolean(),
  async (req, res, next) => {
    if (!validationResult(req).isEmpty()) {
      return res.status(400).json({ error: 'validation.error' });
    }
    try {
      const row = await db
        .updateTable('treatment_records')
        .set({ billing_excluded: req.body.excluded === true || req.body.excluded === 'true', updated_at: new Date() })
        .where('id', '=', req.params.id)
        .where('tenant_id', '=', req.tenantId)
        .returningAll()
        .executeTakeFirst();
      if (!row) return res.status(404).json({ error: 'treatment.error.not_found' });
      if (req.audit) {
        await req.audit.log({
          action: 'UPDATE', entityType: 'treatment_records', entityId: row.id, tenantId: req.tenantId,
          newValues: { billing_excluded: row.billing_excluded },
        }, db);
      }
      res.json(row);
    } catch (error) {
      next(error);
    }
  }
);

// Update treatment record
router.patch('/:id',
  clinicalStaff,
  param('id').isUUID(),
  body('patient_id').optional().isUUID(),
  body('dentist_id').optional().isUUID(),
  body('treatment_date').optional().isISO8601(),
  body('appointment_id').optional().isUUID(),
  body('plan_id').optional().isUUID(),
  body('category_id').optional().isUUID(),
  body('clinical_act_id').optional().isUUID(),
  body('tooth_number').optional().isIn(VALID_TOOTH_NUMBERS),
  body('diagnosis').optional().notEmpty(),
  body('treatment_performed').optional().notEmpty(),
  body('estimated_cost_dzd').optional().isFloat({ min: 0 }),
  async (req, res, next) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ error: 'validation.error', details: errors.array() });
    }

    try {
      // Get current treatment for audit logging
      const currentTreatment = await db
        .selectFrom('treatment_records')
        .selectAll()
        .where('id', '=', req.params.id)
        .where('tenant_id', '=', req.tenantId)
        .executeTakeFirst();

      if (!currentTreatment) {
        return res.status(404).json({ error: 'treatment.error.not_found' });
      }

      if (!(await validateTreatmentRefs(req, res))) return;

      if (res.conflictCheck(currentTreatment)) return;

      const {
        patient_id,
        dentist_id,
        treatment_date,
        appointment_id,
        plan_id,
        category_id,
        clinical_act_id,
        tooth_number,
        diagnosis,
        treatment_performed,
        notes,
        estimated_cost_dzd
      } = req.body;

      // Build update object with only provided fields
      const updateData = {};
      if (patient_id !== undefined) updateData.patient_id = patient_id;
      if (dentist_id !== undefined) updateData.dentist_id = dentist_id;
      if (treatment_date !== undefined) updateData.treatment_date = treatment_date;
      if (appointment_id !== undefined) updateData.appointment_id = appointment_id;
      if (plan_id !== undefined) updateData.plan_id = plan_id;
      if (category_id !== undefined) updateData.category_id = category_id;
      if (clinical_act_id !== undefined) updateData.clinical_act_id = clinical_act_id;
      if (tooth_number !== undefined) updateData.tooth_number = tooth_number;
      if (diagnosis !== undefined) updateData.diagnosis = diagnosis;
      if (treatment_performed !== undefined) updateData.treatment_performed = treatment_performed;
      if (notes !== undefined) updateData.notes = notes;
      if (estimated_cost_dzd !== undefined) updateData.estimated_cost_dzd = estimated_cost_dzd;
      updateData.updated_at = new Date();

      const actChanged = clinical_act_id !== undefined && clinical_act_id !== currentTreatment.clinical_act_id;
      const outcome = await db.transaction().execute(async (trx) => {
        await trx.selectFrom('treatment_records').select('id')
          .where('id', '=', req.params.id).forUpdate().executeTakeFirst();
        const priceChanged = estimated_cost_dzd !== undefined &&
          Number(estimated_cost_dzd) !== Number(currentTreatment.estimated_cost_dzd);
        const patientChanged = patient_id !== undefined && patient_id !== currentTreatment.patient_id;
        if ((priceChanged || patientChanged || actChanged) && await isBilled(trx, req.tenantId, req.params.id)) {
          return { billed: true };
        }
        const row = await trx
          .updateTable('treatment_records')
          .set(updateData)
          .where('id', '=', req.params.id)
          .where('tenant_id', '=', req.tenantId)
          .returningAll()
          .executeTakeFirst();
        if (actChanged) {
          const ref = { tenantId: req.tenantId, treatmentId: row.id, userId: req.user?.id };
          await reverseTreatmentStock(trx, ref);
          row.stock_warnings = await consumeActMaterials(trx, { ...ref, actId: clinical_act_id });
        }
        return { row };
      });
      if (outcome.billed) {
        return res.status(400).json({ error: 'treatment.error.billed' });
      }
      const treatment = outcome.row;

      // Log the treatment update
      if (req.audit) {
        await req.audit.log({
          action: 'UPDATE',
          entityType: 'treatment_records',
          entityId: treatment.id,
          tenantId: req.tenantId,
          oldValues: currentTreatment,
          newValues: treatment
        }, db);
      }

      res.json(treatment);
    } catch (error) {
      next(error);
    }
  }
);

// Delete treatment record
router.delete('/:id',
  clinicalStaff,
  param('id').isUUID(),
  async (req, res, next) => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        return res.status(400).json({ error: 'validation.error', details: errors.array() });
      }

      const treatment = await db
        .selectFrom('treatment_records')
        .selectAll()
        .where('id', '=', req.params.id)
        .where('tenant_id', '=', req.tenantId)
        .executeTakeFirst();

      if (!treatment) {
        return res.status(404).json({ error: 'treatment.error.not_found' });
      }

      const deleted = await db.transaction().execute(async (trx) => {
        await trx.selectFrom('treatment_records').select('id')
          .where('id', '=', req.params.id).forUpdate().executeTakeFirst();
        if (await isBilled(trx, req.tenantId, req.params.id)) return false;
        await reverseTreatmentStock(trx, {
          tenantId: req.tenantId, treatmentId: req.params.id, userId: req.user?.id,
        });
        await trx
          .deleteFrom('treatment_records')
          .where('id', '=', req.params.id)
          .where('tenant_id', '=', req.tenantId)
          .execute();
        return true;
      });
      if (!deleted) {
        return res.status(400).json({ error: 'treatment.error.billed' });
      }

      treatment.status_key = 'treatment.status.deleted';

      // Log the deletion
      if (req.audit) {
        await req.audit.log({
          action: 'DELETE',
          entityType: 'treatment_records',
          entityId: req.params.id,
          tenantId: req.tenantId,
          oldValues: treatment
        }, db);
      }

      res.status(204).end();
    } catch (error) {
      next(error);
    }
  }
);

module.exports = router;
module.exports.VALID_TOOTH_NUMBERS = VALID_TOOTH_NUMBERS;