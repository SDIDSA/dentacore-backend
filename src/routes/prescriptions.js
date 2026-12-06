const express = require('express');
const { body, param, query, validationResult } = require('express-validator');
const { sql } = require('kysely');
const { authenticate, clinicalStaff } = require('../middleware/auth');
const conflictResolution = require('../middleware/conflictResolution');
const db = require('../config/database');
const { parsePagination, wrapPaginatedResponse } = require('../utils/paginate');
const { foldedMatch } = require('../utils/search');

const router = express.Router();

router.use(authenticate);
router.use(conflictResolution);

async function tenantRefExists(tenantId, table, id) {
  const row = await db
    .selectFrom(table)
    .select('id')
    .where('id', '=', id)
    .where('tenant_id', '=', tenantId)
    .executeTakeFirst();
  return !!row;
}

const SORT_FIELDS_MAP = {
  created_at: 'prescriptions.created_at',
  status_key: 'prescriptions.status_key',
  updated_at: 'prescriptions.updated_at',
};
const SORT_ORDERS = ['asc', 'desc'];

const MAX_ITEMS = 30;

/**
 * Validates prescription lines. Nothing is guessed: a line without a medication,
 * dosage or a whole number of days is rejected.
 */
function normalizeItems(raw) {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_ITEMS) {
    return { error: 'prescription.error.items_required' };
  }
  const items = [];
  for (const [index, it] of raw.entries()) {
    const medication = String(it?.medication_name ?? '').trim();
    const dosage = String(it?.dosage ?? '').trim();
    const duration = String(it?.duration_days ?? it?.duration ?? '').trim();
    if (!medication || medication.length > 255 || !dosage || dosage.length > 100) {
      return { error: 'prescription.error.line_incomplete', line: index + 1 };
    }
    if (!/^\d{1,3}$/.test(duration) || Number(duration) < 1 || Number(duration) > 365) {
      return { error: 'prescription.error.invalid_duration', line: index + 1 };
    }
    items.push({
      medication_name: medication,
      dosage,
      frequency_key: String(it.frequency_key || it.frequency || 'prescription.frequency.once_daily').slice(0, 50),
      duration_days: Number(duration),
      instructions: it.instructions ? String(it.instructions) : null,
      sort_order: index,
    });
  }
  return { items };
}

function withLegacyFields(header, items) {
  const first = items[0];
  return {
    ...header,
    ...(first ? {
      medication_name: first.medication_name,
      dosage: first.dosage,
      frequency: first.frequency_key,
      duration: String(first.duration_days),
    } : {}),
    items,
  };
}

// Search prescriptions
router.get('/search', async (req, res, next) => {
  try {
    const { search: query } = req.query;
    if (!query || query.trim().length === 0) {
      return res.json([]);
    }

    const results = await db
      .selectFrom('prescriptions')
      .select('prescriptions.id')
      .innerJoin('patients', 'prescriptions.patient_id', 'patients.id')
      .leftJoin('prescription_items', 'prescriptions.id', 'prescription_items.prescription_id')
      .where('prescriptions.tenant_id', '=', req.tenantId)
      .where((eb) =>
        eb.or([
          foldedMatch('prescription_items.medication_name', query),
          foldedMatch('prescriptions.prescription_number', query),
          foldedMatch('patients.full_name', query),
        ])
      )
      .distinct()
      .limit(20)
      .execute();

    res.json(results.map(r => r.id));
  } catch (error) {
    next(error);
  }
});

// List prescriptions
router.get('/',
  query('patient_id').optional().isUUID(),
  query('search').optional().isString(),
  query('sort_by').optional().isIn(Object.keys(SORT_FIELDS_MAP)),
  query('sort_order').optional().isIn(SORT_ORDERS),
  async (req, res, next) => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        return res.status(400).json({ error: 'validation.error', details: errors.array() });
      }

      const pag = parsePagination(req);
      const { patient_id, search, sort_by, sort_order } = req.query;

      let qb = db
        .selectFrom('prescriptions')
        .select([
          'prescriptions.id',
          'prescriptions.prescription_number',
          'prescriptions.status_key',
          'prescriptions.patient_id',
          'prescriptions.dentist_id',
          'prescriptions.notes',
          'prescriptions.created_at',
          'prescriptions.updated_at',
        ])
        .where('prescriptions.tenant_id', '=', req.tenantId);

      if (patient_id) {
        qb = qb.where('prescriptions.patient_id', '=', patient_id);
      }

      if (search) {
        qb = qb
          .leftJoin('prescription_items', 'prescriptions.id', 'prescription_items.prescription_id')
          .where((eb) =>
            eb.or([
              foldedMatch('prescription_items.medication_name', search),
              foldedMatch('prescriptions.prescription_number', search),
            ])
          )
          .distinct();
      }

      if (pag.paginate) {
        qb = qb.select([sql`COUNT(*) OVER()`.as('count')]);
      }

      const sortField = sort_by && SORT_FIELDS_MAP[sort_by] ? SORT_FIELDS_MAP[sort_by] : 'prescriptions.created_at';
      const sortDir = sort_order && SORT_ORDERS.includes(sort_order) ? sort_order : 'desc';

      const items = await qb
        .orderBy(sortField, sortDir)
        .limit(pag.paginate ? pag.limit : null)
        .offset(pag.paginate ? pag.offset : null)
        .execute();

      const ids = items.map(p => p.id);
      if (pag.paginate) {
        const total = items.length > 0 ? Number(items[0].count) : 0;
        res.json(wrapPaginatedResponse(ids, total, pag.limit, pag.offset));
      } else {
        res.json(ids);
      }
    } catch (error) {
      next(error);
    }
  }
);

// Get prescriptions by IDs (batch)
router.get('/batch',
  query('ids').optional().isString(),
  async (req, res, next) => {
    try {
      const { ids } = req.query;
      if (!ids) {
        return res.status(400).json({ error: 'ids query parameter is required' });
      }

      const idArray = ids.split(',').map(id => id.trim()).filter(id => id.length > 0);
      if (idArray.length === 0) {
        return res.json([]);
      }

      const prescriptions = await db
        .selectFrom('prescriptions')
        .leftJoin('patients', 'prescriptions.patient_id', 'patients.id')
        .select([
          'prescriptions.id',
          'prescriptions.prescription_number',
          'prescriptions.notes',
          'prescriptions.status_key',
          'prescriptions.patient_id',
          'prescriptions.dentist_id',
          'prescriptions.created_by',
          'prescriptions.created_at',
          'prescriptions.updated_at',
          'patients.full_name as patient_name',
        ])
        .where('prescriptions.id', 'in', idArray)
        .where('prescriptions.tenant_id', '=', req.tenantId)
        .execute();

      if (prescriptions.length === 0) {
        return res.json([]);
      }

      const pIds = prescriptions.map(p => p.id);
      const allItems = await db
        .selectFrom('prescription_items')
        .selectAll()
        .where('prescription_id', 'in', pIds)
        .where('tenant_id', '=', req.tenantId)
        .orderBy('sort_order', 'asc')
        .orderBy('created_at', 'asc')
        .execute();

      const itemsByPrescription = {};
      for (const it of allItems) {
        if (!itemsByPrescription[it.prescription_id]) itemsByPrescription[it.prescription_id] = [];
        itemsByPrescription[it.prescription_id].push(it);
      }

      for (const p of prescriptions) {
        p.items = itemsByPrescription[p.id] || [];
        if (p.items.length > 0) {
          p.medication_name = p.items[0].medication_name;
          p.dosage = p.items[0].dosage;
          p.frequency = p.items[0].frequency_key;
          p.duration = String(p.items[0].duration_days);
        }
      }

      res.json(prescriptions);
    } catch (error) {
      next(error);
    }
  }
);

// Get single prescription
router.get('/:id',
  param('id').isUUID(),
  async (req, res, next) => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        return res.status(400).json({ error: 'validation.error', details: errors.array() });
      }

      const item = await db
        .selectFrom('prescriptions')
        .leftJoin('patients', 'prescriptions.patient_id', 'patients.id')
        .select([
          'prescriptions.id',
          'prescriptions.prescription_number',
          'prescriptions.notes',
          'prescriptions.status_key',
          'prescriptions.patient_id',
          'prescriptions.dentist_id',
          'prescriptions.created_by',
          'prescriptions.created_at',
          'prescriptions.updated_at',
          'patients.full_name as patient_name',
        ])
        .where('prescriptions.id', '=', req.params.id)
        .where('prescriptions.tenant_id', '=', req.tenantId)
        .executeTakeFirst();

      if (!item) {
        return res.status(404).json({ error: 'prescription.error.not_found' });
      }

      const items = await db
        .selectFrom('prescription_items')
        .selectAll()
        .where('prescription_id', '=', item.id)
        .where('tenant_id', '=', req.tenantId)
        .orderBy('sort_order', 'asc')
        .orderBy('created_at', 'asc')
        .execute();

      item.items = items;
      if (items.length > 0) {
        item.medication_name = items[0].medication_name;
        item.dosage = items[0].dosage;
        item.frequency = items[0].frequency_key;
        item.duration = String(items[0].duration_days);
      }

      res.json(item);
    } catch (error) {
      next(error);
    }
  }
);

// Create prescription (supports multi-drug line items and legacy single-drug fallback)
router.post('/',
  clinicalStaff,
  body('patient_id').isUUID(),
  body('items').optional().isArray({ min: 1 }),
  body('items.*.medication_name').optional().trim().notEmpty(),
  body('items.*.dosage').optional().trim().notEmpty(),
  body('medication_name').optional().trim(),
  body('dosage').optional().trim(),
  body('notes').optional().isString(),
  body('status_key').optional().isIn([
    'prescription.status.active', 'prescription.status.completed', 'prescription.status.cancelled'
  ]),
  async (req, res, next) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ error: 'validation.error', details: errors.array() });
    }

    try {
      const { patient_id, notes, status_key } = req.body;

      // Multi-line payload, or the legacy single-drug fields
      const rawItems = Array.isArray(req.body.items) && req.body.items.length > 0
        ? req.body.items
        : (req.body.medication_name ? [{
          medication_name: req.body.medication_name,
          dosage: req.body.dosage,
          frequency_key: req.body.frequency_key || req.body.frequency,
          duration_days: req.body.duration_days ?? req.body.duration,
          instructions: req.body.instructions,
        }] : []);
      const parsed = normalizeItems(rawItems);
      if (parsed.error) {
        return res.status(400).json({ error: parsed.error, line: parsed.line });
      }
      const itemsList = parsed.items;

      const result = await db.transaction().execute(async (trx) => {
        const patient = await trx
          .selectFrom('patients')
          .select('full_name')
          .where('id', '=', patient_id)
          .where('tenant_id', '=', req.tenantId)
          .executeTakeFirst();

        if (!patient) {
          const err = new Error('INVALID_PATIENT');
          err.statusCode = 400;
          throw err;
        }

        await sql`SELECT pg_advisory_xact_lock(hashtext(${req.tenantId}))`.execute(trx);

        // Generate prescription number (RX-YYYYMM-NNNN)
        const now = new Date();
        const yearStr = now.getFullYear().toString();
        const monthStr = String(now.getMonth() + 1).padStart(2, '0');
        const prefix = 'RX-' + yearStr + monthStr + '-';

        const lastRow = await trx
          .selectFrom('prescriptions')
          .select('prescription_number')
          .where('tenant_id', '=', req.tenantId)
          .where('prescription_number', 'like', prefix + '%')
          .orderBy('prescription_number', 'desc')
          .executeTakeFirst();

        let seq = 1;
        if (lastRow) {
          const lastSeq = Number.parseInt(lastRow.prescription_number.substring(prefix.length), 10);
          if (!Number.isNaN(lastSeq)) seq = lastSeq + 1;
        }
        const prescriptionNumber = prefix + String(seq).padStart(4, '0');

        const createdHeader = await trx
          .insertInto('prescriptions')
          .values({
            tenant_id: req.tenantId,
            patient_id,
            dentist_id: req.user?.id || null,
            prescription_number: prescriptionNumber,
            notes: notes || null,
            status_key: status_key || 'prescription.status.active',
            created_by: req.user?.id || null,
          })
          .returningAll()
          .executeTakeFirst();

        const lineItemsToInsert = itemsList.map(it => ({
          tenant_id: req.tenantId,
          prescription_id: createdHeader.id,
          medication_name: it.medication_name,
          dosage: it.dosage,
          frequency_key: it.frequency_key,
          duration_days: it.duration_days,
          instructions: it.instructions,
          sort_order: it.sort_order
        }));

        const createdItems = await trx
          .insertInto('prescription_items')
          .values(lineItemsToInsert)
          .returningAll()
          .execute();

        return {
          header: createdHeader,
          items: createdItems,
          patientName: patient.full_name
        };
      });

      if (req.audit) {
        await req.audit.log({
          action: 'CREATE',
          entityType: 'prescriptions',
          entityId: result.header.id,
          tenantId: req.tenantId,
          newValues: { ...result.header, items: result.items },
        });
      }

      const legacyFields = result.items.length > 0 ? {
        medication_name: result.items[0].medication_name,
        dosage: result.items[0].dosage,
        frequency: result.items[0].frequency_key,
        duration: String(result.items[0].duration_days),
      } : {};

      res.status(201).json({
        ...result.header,
        ...legacyFields,
        patient_name: result.patientName,
        items: result.items
      });
    } catch (error) {
      if (error.statusCode === 400) {
        return res.status(400).json({ error: 'validation.error', details: 'patient_id is invalid' });
      }
      next(error);
    }
  }
);

// Update prescription: header fields and, when `items` is sent, the full list of lines
router.patch('/:id',
  clinicalStaff,
  param('id').isUUID(),
  body('notes').optional({ values: 'null' }).isString(),
  body('patient_id').optional().isUUID(),
  body('status_key').optional().isIn([
    'prescription.status.active', 'prescription.status.completed', 'prescription.status.cancelled'
  ]),
  body('items').optional().isArray(),
  async (req, res, next) => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        return res.status(400).json({ error: 'validation.error', details: errors.array() });
      }

      const current = await db
        .selectFrom('prescriptions')
        .selectAll()
        .where('id', '=', req.params.id)
        .where('tenant_id', '=', req.tenantId)
        .executeTakeFirst();

      if (!current) {
        return res.status(404).json({ error: 'prescription.error.not_found' });
      }

      if (res.conflictCheck(current)) return;

      const { notes, status_key, patient_id } = req.body;
      let parsed = null;
      if (req.body.items !== undefined) {
        parsed = normalizeItems(req.body.items);
        if (parsed.error) {
          return res.status(400).json({ error: parsed.error, line: parsed.line });
        }
      }

      const updateData = {};
      if (notes !== undefined) updateData.notes = notes;
      if (status_key !== undefined) updateData.status_key = status_key;
      if (patient_id !== undefined && patient_id !== current.patient_id) {
        const patient = await db
          .selectFrom('patients')
          .select('id')
          .where('id', '=', patient_id)
          .where('tenant_id', '=', req.tenantId)
          .executeTakeFirst();
        if (!patient) {
          return res.status(400).json({ error: 'validation.error', details: 'patient_id is invalid' });
        }
        updateData.patient_id = patient_id;
      }

      const { header, items } = await db.transaction().execute(async (trx) => {
        let row = current;
        if (parsed || Object.keys(updateData).length > 0) {
          row = await trx
            .updateTable('prescriptions')
            .set({ ...updateData, updated_at: new Date() })
            .where('id', '=', req.params.id)
            .where('tenant_id', '=', req.tenantId)
            .returningAll()
            .executeTakeFirst();
        }
        if (parsed) {
          await trx
            .deleteFrom('prescription_items')
            .where('prescription_id', '=', row.id)
            .where('tenant_id', '=', req.tenantId)
            .execute();
          await trx
            .insertInto('prescription_items')
            .values(parsed.items.map((it) => ({ ...it, tenant_id: req.tenantId, prescription_id: row.id })))
            .execute();
        }
        const lines = await trx
          .selectFrom('prescription_items')
          .selectAll()
          .where('prescription_id', '=', row.id)
          .where('tenant_id', '=', req.tenantId)
          .orderBy('sort_order', 'asc')
          .orderBy('created_at', 'asc')
          .execute();
        return { header: row, items: lines };
      });

      if (req.audit && (parsed || Object.keys(updateData).length > 0)) {
        await req.audit.log({
          action: 'UPDATE',
          entityType: 'prescriptions',
          entityId: header.id,
          tenantId: req.tenantId,
          oldValues: current,
          newValues: parsed ? { ...header, items } : header,
        });
      }

      res.json(withLegacyFields(header, items));
    } catch (error) {
      next(error);
    }
  }
);

// Delete prescription
router.delete('/:id',
  clinicalStaff,
  param('id').isUUID(),
  async (req, res, next) => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        return res.status(400).json({ error: 'validation.error', details: errors.array() });
      }

      const item = await db
        .selectFrom('prescriptions')
        .selectAll()
        .where('id', '=', req.params.id)
        .where('tenant_id', '=', req.tenantId)
        .executeTakeFirst();

      if (!item) {
        return res.status(404).json({ error: 'prescription.error.not_found' });
      }

      await db
        .deleteFrom('prescriptions')
        .where('id', '=', req.params.id)
        .where('tenant_id', '=', req.tenantId)
        .execute();

      item.status_key = 'prescription.status.deleted';

      if (req.audit) {
        await req.audit.log({
          action: 'DELETE',
          entityType: 'prescriptions',
          entityId: req.params.id,
          tenantId: req.tenantId,
          oldValues: item,
        });
      }

      res.status(204).end();
    } catch (error) {
      next(error);
    }
  }
);

module.exports = router;
