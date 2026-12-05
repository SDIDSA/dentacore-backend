// Drug catalog used to fill prescriptions. NULL tenant_id = shared, read-only entries.
const express = require('express');
const { body, param, validationResult } = require('express-validator');
const { sql } = require('kysely');
const { authenticate, authorize } = require('../middleware/auth');
const conflictResolution = require('../middleware/conflictResolution');
const db = require('../config/database');
const { parseTable, column } = require('../utils/csvParse');
const { fold } = require('../utils/text');
const { foldedMatch } = require('../utils/search');

const router = express.Router();
router.use(authenticate);
router.use(conflictResolution);

const PRESCRIBERS = authorize('auth.role.admin', 'auth.role.dentist');
const COLUMNS = [
  'id', 'name', 'form', 'strength', 'usual_dosage', 'note', 'is_active', 'created_at',
  sql`tenant_id IS NULL`.as('is_global'),
];

/** Two entries are the same drug when name, form and strength match ignoring case and accents. */
const drugKey = (m) => [m.name, m.form, m.strength].map(fold).join('|');

const inScope = (tenantId) => (eb) => eb.or([eb('tenant_id', '=', tenantId), eb('tenant_id', 'is', null)]);

function visible(tenantId, { includeInactive = false, search } = {}) {
  let query = db.selectFrom('medications').where(inScope(tenantId));
  if (!includeInactive) query = query.where('is_active', '=', true);
  if (search && fold(search)) {
    query = query.where(foldedMatch(sql`concat_ws(' ', name, form, strength)`, search));
  }
  return query;
}

async function findDuplicate(executor, tenantId, drug, exceptId) {
  const rows = await executor
    .selectFrom('medications')
    .select(['id', 'name', 'form', 'strength'])
    .where(inScope(tenantId))
    .execute();
  const key = drugKey(drug);
  return rows.find((r) => r.id !== exceptId && drugKey(r) === key);
}

const lockCatalog = (trx, tenantId) =>
  sql`SELECT pg_advisory_xact_lock(hashtext(${`drug:${tenantId}`}))`.execute(trx);

function invalid(req, res) {
  const errors = validationResult(req);
  if (errors.isEmpty()) return false;
  res.status(400).json({ error: 'validation.error', details: errors.array() });
  return true;
}

async function audit(req, action, entityId, oldValues, newValues) {
  if (req.audit) {
    await req.audit.log({
      action, entityType: 'medications', entityId, tenantId: req.tenantId, oldValues, newValues,
    }, db);
  }
}

const fields = (optional) => {
  const name = body('name');
  return [
    (optional ? name.optional() : name).isString().trim().isLength({ min: 1, max: 255 }),
    body('form').optional().isString().trim().isLength({ max: 100 }),
    body('strength').optional().isString().trim().isLength({ max: 100 }),
    body('usual_dosage').optional().isString().trim().isLength({ max: 100 }),
    body('note').optional({ values: 'null' }).isString().isLength({ max: 2000 }),
    body('is_active').optional().isBoolean(),
  ];
};

router.get('/catalog', async (req, res, next) => {
  try {
    const rows = await visible(req.tenantId, {
      includeInactive: req.query.include_inactive === 'true', search: req.query.search,
    }).select(COLUMNS).orderBy('name').orderBy('strength').limit(3000).execute();
    res.json(rows);
  } catch (error) {
    next(error);
  }
});

async function listIds(req, res, next) {
  try {
    const rows = await visible(req.tenantId, { search: req.query.search || req.query.query || req.query.q })
      .select('id').orderBy('name').limit(500).execute();
    res.json(rows.map((r) => r.id));
  } catch (error) {
    next(error);
  }
}

router.get('/', listIds);
router.get('/search', listIds);

router.get('/batch', async (req, res, next) => {
  try {
    const ids = String(req.query.ids || '').split(',').map((s) => s.trim()).filter(Boolean);
    if (!ids.length) return res.json([]);
    const rows = await visible(req.tenantId, { includeInactive: true })
      .select(COLUMNS).where('id', 'in', ids).execute();
    res.json(rows);
  } catch (error) {
    next(error);
  }
});

router.post('/', PRESCRIBERS, ...fields(false), async (req, res, next) => {
  if (invalid(req, res)) return;
  try {
    const values = {
      tenant_id: req.tenantId,
      name: req.body.name,
      form: req.body.form || '',
      strength: req.body.strength || '',
      usual_dosage: req.body.usual_dosage || '',
      note: req.body.note || null,
    };
    const created = await db.transaction().execute(async (trx) => {
      await lockCatalog(trx, req.tenantId);
      if (await findDuplicate(trx, req.tenantId, values)) return null;
      return trx.insertInto('medications').values(values).returningAll().executeTakeFirst();
    });
    if (!created) return res.status(409).json({ error: 'medication.error.duplicate' });
    await audit(req, 'CREATE', created.id, undefined, created);
    res.status(201).json({ ...created, is_global: false });
  } catch (error) {
    next(error);
  }
});

// CSV columns: name (required), form, strength, usual dosage, note. Known drugs are skipped.
router.post('/import', PRESCRIBERS,
  body('csv').isString().isLength({ min: 1, max: 1000000 }),
  body('dry_run').optional().isBoolean(),
  async (req, res, next) => {
    if (invalid(req, res)) return;
    try {
      const rows = parseTable(req.body.csv);
      if (rows.length < 2) return res.status(400).json({ error: 'import.error.empty' });
      const headers = rows[0];
      const columns = {
        name: column(headers, ['name', 'nom', 'medicament', 'designation', 'drug']),
        form: column(headers, ['form', 'forme']),
        strength: column(headers, ['strength', 'dosage', 'concentration']),
        usual_dosage: column(headers, ['usual dosage', 'posologie', 'posologie usuelle']),
        note: column(headers, ['note', 'notes', 'remarque']),
      };
      if (columns.name < 0) return res.status(400).json({ error: 'import.error.missing_columns' });
      const dryRun = req.body.dry_run !== false;

      const result = await db.transaction().execute(async (trx) => {
        await lockCatalog(trx, req.tenantId);
        const known = await trx.selectFrom('medications')
          .select(['name', 'form', 'strength'])
          .where(inScope(req.tenantId))
          .execute();
        const keys = new Set(known.map(drugKey));
        const toCreate = [];
        const skipped = [];
        rows.slice(1).forEach((row, index) => {
          const read = (key) => (columns[key] >= 0 ? (row[columns[key]] || '') : '');
          const drug = {
            name: read('name'), form: read('form'), strength: read('strength'),
            usual_dosage: read('usual_dosage'), note: read('note') || null,
          };
          const line = index + 2;
          const tooLong = [drug.form, drug.strength, drug.usual_dosage].some((v) => v.length > 100);
          if (!drug.name || drug.name.length > 255 || tooLong) {
            skipped.push({ line, reason: 'invalid_name' });
          } else if (keys.has(drugKey(drug))) {
            skipped.push({ line, reason: 'duplicate' });
          } else {
            keys.add(drugKey(drug));
            toCreate.push({ line, ...drug });
          }
        });
        if (!dryRun) {
          for (const { line: _, ...drug } of toCreate) {
            await trx.insertInto('medications').values({ tenant_id: req.tenantId, ...drug }).execute();
          }
        }
        return { to_create: toCreate, skipped };
      });
      if (!dryRun) await audit(req, 'CREATE', null, undefined, { imported: result.to_create.length });
      res.json({ dry_run: dryRun, ...result });
    } catch (error) {
      next(error);
    }
  });

async function ownedForWrite(req, res) {
  const row = await db.selectFrom('medications').selectAll()
    .where('id', '=', req.params.id)
    .where(inScope(req.tenantId))
    .executeTakeFirst();
  if (!row) {
    res.status(404).json({ error: 'medication.error.not_found' });
    return null;
  }
  if (!row.tenant_id) {
    res.status(403).json({ error: 'medication.error.shared_readonly' });
    return null;
  }
  return row;
}

router.get('/:id', param('id').isUUID(), async (req, res, next) => {
  if (invalid(req, res)) return;
  try {
    const row = await visible(req.tenantId, { includeInactive: true })
      .select(COLUMNS).where('id', '=', req.params.id).executeTakeFirst();
    if (!row) return res.status(404).json({ error: 'medication.error.not_found' });
    res.json(row);
  } catch (error) {
    next(error);
  }
});

router.patch('/:id', PRESCRIBERS, param('id').isUUID(), ...fields(true), async (req, res, next) => {
  if (invalid(req, res)) return;
  try {
    const current = await ownedForWrite(req, res);
    if (!current) return;
    const changes = {};
    for (const key of ['name', 'form', 'strength', 'usual_dosage', 'note', 'is_active']) {
      if (req.body[key] !== undefined) changes[key] = req.body[key];
    }
    if (!Object.keys(changes).length) return res.json({ ...current, is_global: false });
    const updated = await db.transaction().execute(async (trx) => {
      await lockCatalog(trx, req.tenantId);
      if (await findDuplicate(trx, req.tenantId, { ...current, ...changes }, current.id)) return null;
      return trx.updateTable('medications')
        .set({ ...changes, updated_at: new Date() })
        .where('id', '=', current.id).returningAll().executeTakeFirst();
    });
    if (!updated) return res.status(409).json({ error: 'medication.error.duplicate' });
    await audit(req, 'UPDATE', updated.id, current, updated);
    res.json({ ...updated, is_global: false });
  } catch (error) {
    next(error);
  }
});

router.delete('/:id', PRESCRIBERS, param('id').isUUID(), async (req, res, next) => {
  if (invalid(req, res)) return;
  try {
    const current = await ownedForWrite(req, res);
    if (!current) return;
    // prescriptions copy the name, so removing a catalog entry never changes history
    await db.deleteFrom('medications').where('id', '=', current.id).execute();
    await audit(req, 'DELETE', current.id, current, undefined);
    res.status(204).end();
  } catch (error) {
    next(error);
  }
});

module.exports = router;
