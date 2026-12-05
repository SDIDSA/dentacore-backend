// Act price list. NULL tenant_id = shared starter entries; a clinic that edits one
// gets its own copy under the same act_code, which then hides the shared entry.
const express = require('express');
const { body, param, validationResult } = require('express-validator');
const { sql } = require('kysely');
const { authenticate, authorize } = require('../middleware/auth');
const conflictResolution = require('../middleware/conflictResolution');
const db = require('../config/database');
const { toCsvRow, sanitizeCsvValue, sendCsv } = require('../utils/csv');
const { parseTable, column, parseAmount } = require('../utils/csvParse');
const { fold } = require('../utils/text');

const router = express.Router();
router.use(authenticate);
router.use(conflictResolution);

const ADMIN = authorize('auth.role.admin');
const MAX_PRICE = 100000000;

function visibleActs(executor, tenantId, { includeInactive = false } = {}) {
  let query = executor
    .selectFrom('clinical_acts as a')
    .leftJoin('treatment_categories as c', 'c.id', 'a.category_id')
    .where((eb) => eb.or([
      eb('a.tenant_id', '=', tenantId),
      eb.and([
        eb('a.tenant_id', 'is', null),
        eb.not(eb.exists(eb.selectFrom('clinical_acts as o')
          .select('o.id')
          .where('o.tenant_id', '=', tenantId)
          .whereRef('o.act_code', '=', 'a.act_code'))),
      ]),
    ]));
  if (!includeInactive) query = query.where('a.is_active', '=', true);
  return query;
}

const COLUMNS = [
  'a.id', 'a.act_code', 'a.name', 'a.category_id', 'c.category_key', 'a.standard_cost_dzd',
  'a.default_duration_minutes', 'a.is_active', 'a.created_at',
  sql`a.tenant_id IS NULL`.as('is_global'),
];

function applySearch(query, term) {
  const key = fold(term);
  if (!key) return query;
  const like = `%${key.replace(/[\\%_]/g, '\\$&')}%`;
  return query.where(sql`(fold_text(a.name) LIKE ${like} OR fold_text(a.act_code) LIKE ${like})`);
}

const wantsInactive = (req) => req.query.include_inactive === 'true';

// Full price list (small): used by pickers
router.get('/catalog', async (req, res, next) => {
  try {
    const rows = await applySearch(
      visibleActs(db, req.tenantId, { includeInactive: wantsInactive(req) }), req.query.search)
      .select(COLUMNS)
      .orderBy('a.name')
      .limit(2000)
      .execute();
    res.json(rows);
  } catch (error) {
    next(error);
  }
});

async function listIds(req, res, next) {
  try {
    const rows = await applySearch(
      visibleActs(db, req.tenantId, { includeInactive: wantsInactive(req) }), req.query.search)
      .select('a.id')
      .orderBy('a.name')
      .limit(2000)
      .execute();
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
    const rows = await db
      .selectFrom('clinical_acts as a')
      .leftJoin('treatment_categories as c', 'c.id', 'a.category_id')
      .select(COLUMNS)
      .where('a.id', 'in', ids)
      .where((eb) => eb.or([eb('a.tenant_id', '=', req.tenantId), eb('a.tenant_id', 'is', null)]))
      .execute();
    res.json(rows);
  } catch (error) {
    next(error);
  }
});

router.get('/export', ADMIN, async (req, res, next) => {
  try {
    const rows = await visibleActs(db, req.tenantId).select(COLUMNS).orderBy('a.name').execute();
    const columns = ['code', 'name', 'price_dzd', 'duration_minutes'];
    const body = rows.map((r) => toCsvRow({
      code: sanitizeCsvValue(r.act_code),
      name: sanitizeCsvValue(r.name),
      price_dzd: Number(r.standard_cost_dzd),
      duration_minutes: r.default_duration_minutes,
    }, columns));
    sendCsv(res, `﻿${[columns.join(','), ...body].join('\n')}`, 'acts-price-list.csv');
  } catch (error) {
    next(error);
  }
});

async function findAct(executor, tenantId, id) {
  return executor
    .selectFrom('clinical_acts')
    .selectAll()
    .where('id', '=', id)
    .where((eb) => eb.or([eb('tenant_id', '=', tenantId), eb('tenant_id', 'is', null)]))
    .executeTakeFirst();
}

async function materialsOf(executor, tenantId, actId) {
  return executor
    .selectFrom('clinical_act_materials as m')
    .innerJoin('inventory_items as i', 'i.id', 'm.inventory_item_id')
    .select(['m.inventory_item_id', 'm.quantity_consumed', 'i.name', 'i.current_stock'])
    .where('m.clinical_act_id', '=', actId)
    .where('i.tenant_id', '=', tenantId)
    .orderBy('i.name')
    .execute();
}

/** The clinic's own, editable version of an act (copied from the shared entry on first change). */
async function ownAct(trx, tenantId, act) {
  if (act.tenant_id === tenantId) return act;
  const existing = await trx
    .selectFrom('clinical_acts')
    .selectAll()
    .where('tenant_id', '=', tenantId)
    .where('act_code', '=', act.act_code)
    .executeTakeFirst();
  if (existing) return existing;
  const copy = await trx
    .insertInto('clinical_acts')
    .values({
      tenant_id: tenantId,
      category_id: act.category_id,
      act_code: act.act_code,
      name: act.name,
      standard_cost_dzd: act.standard_cost_dzd,
      default_duration_minutes: act.default_duration_minutes,
      is_active: act.is_active,
    })
    .returningAll()
    .executeTakeFirst();
  for (const m of await materialsOf(trx, tenantId, act.id)) {
    await trx.insertInto('clinical_act_materials').values({
      clinical_act_id: copy.id,
      inventory_item_id: m.inventory_item_id,
      quantity_consumed: m.quantity_consumed,
    }).execute();
  }
  return copy;
}

async function nextActCode(trx, tenantId) {
  const row = await trx
    .selectFrom('clinical_acts')
    .select(sql`MAX(CAST(SUBSTRING(act_code FROM '^ACT-([0-9]+)$') AS INTEGER))`.as('maxnum'))
    .where('tenant_id', '=', tenantId)
    .executeTakeFirst();
  return `ACT-${String(Number(row?.maxnum || 0) + 1).padStart(4, '0')}`;
}

async function validCategory(tenantId, id) {
  if (!id) return true;
  const row = await db
    .selectFrom('treatment_categories')
    .select('id')
    .where('id', '=', id)
    .where((eb) => eb.or([eb('tenant_id', '=', tenantId), eb('tenant_id', 'is', null)]))
    .executeTakeFirst();
  return !!row;
}

function invalid(req, res) {
  const errors = validationResult(req);
  if (errors.isEmpty()) return false;
  res.status(400).json({ error: 'validation.error', details: errors.array() });
  return true;
}

async function audit(req, action, entityId, oldValues, newValues) {
  if (req.audit) {
    await req.audit.log({
      action, entityType: 'clinical_acts', entityId, tenantId: req.tenantId, oldValues, newValues,
    }, db);
  }
}

const fields = (optional) => {
  const req = (chain) => (optional ? chain.optional() : chain);
  return [
    req(body('name')).isString().trim().isLength({ min: 1, max: 255 }),
    req(body('standard_cost_dzd')).isFloat({ min: 0, max: MAX_PRICE }),
    body('act_code').optional({ values: 'falsy' }).isString().trim().isLength({ max: 30 }),
    body('category_id').optional({ values: 'null' }).isUUID(),
    body('default_duration_minutes').optional().isInt({ min: 1, max: 480 }),
    body('is_active').optional().isBoolean(),
  ];
};

router.post('/', ADMIN, ...fields(false), async (req, res, next) => {
  if (invalid(req, res)) return;
  try {
    if (!(await validCategory(req.tenantId, req.body.category_id))) {
      return res.status(400).json({ error: 'validation.error', details: 'category_id is invalid' });
    }
    const created = await db.transaction().execute(async (trx) => {
      await sql`SELECT pg_advisory_xact_lock(hashtext(${`act:${req.tenantId}`}))`.execute(trx);
      const code = req.body.act_code || await nextActCode(trx, req.tenantId);
      return trx
        .insertInto('clinical_acts')
        .values({
          tenant_id: req.tenantId,
          act_code: code,
          name: req.body.name,
          standard_cost_dzd: req.body.standard_cost_dzd,
          category_id: req.body.category_id || null,
          default_duration_minutes: req.body.default_duration_minutes || 30,
          is_active: req.body.is_active !== false,
        })
        .returningAll()
        .executeTakeFirst();
    });
    await audit(req, 'CREATE', created.id, undefined, created);
    res.status(201).json({ ...created, is_global: false });
  } catch (error) {
    if (error.code === '23505') return res.status(409).json({ error: 'act.error.code_exists' });
    next(error);
  }
});

router.post('/import', ADMIN,
  body('csv').isString().isLength({ min: 1, max: 1000000 }),
  body('dry_run').optional().isBoolean(),
  async (req, res, next) => {
    if (invalid(req, res)) return;
    try {
      const rows = parseTable(req.body.csv);
      if (rows.length < 2) return res.status(400).json({ error: 'import.error.empty' });
      const headers = rows[0];
      const nameCol = column(headers, ['name', 'acte', 'nom', 'nom de l acte', 'designation', 'libelle']);
      const priceCol = column(headers, ['price', 'price dzd', 'tarif', 'tarif da', 'prix', 'prix da', 'montant']);
      const codeCol = column(headers, ['code', 'act code']);
      const durationCol = column(headers, ['duration', 'duration minutes', 'duree']);
      if (nameCol < 0 || priceCol < 0) {
        return res.status(400).json({ error: 'import.error.missing_columns' });
      }

      const existing = await visibleActs(db, req.tenantId, { includeInactive: true }).select(COLUMNS).execute();
      const byCode = new Map(existing.map((a) => [fold(a.act_code), a]));
      const byName = new Map(existing.map((a) => [fold(a.name), a]));
      const seen = new Set();
      const toCreate = [];
      const toUpdate = [];
      const skipped = [];
      rows.slice(1).forEach((row, index) => {
        const name = row[nameCol] || '';
        const price = parseAmount(row[priceCol]);
        const code = codeCol >= 0 ? (row[codeCol] || '').replace(/^'/, '') : '';
        const duration = durationCol >= 0 ? Number.parseInt(row[durationCol], 10) : NaN;
        const line = index + 2;
        if (!name || name.length > 255 || code.length > 30) return skipped.push({ line, reason: 'invalid_name' });
        if (price === null || price > MAX_PRICE) return skipped.push({ line, reason: 'invalid_price' });
        const key = code ? `c:${fold(code)}` : `n:${fold(name)}`;
        if (seen.has(key)) return skipped.push({ line, reason: 'duplicate' });
        seen.add(key);
        const match = (code && byCode.get(fold(code))) || byName.get(fold(name));
        const entry = {
          line, act_code: code, name, standard_cost_dzd: price,
          default_duration_minutes: duration >= 1 && duration <= 480 ? duration : null,
        };
        if (!match) toCreate.push(entry);
        else if (Number(match.standard_cost_dzd) !== price) {
          toUpdate.push({ ...entry, id: match.id, previous_cost_dzd: Number(match.standard_cost_dzd) });
        } else skipped.push({ line, reason: 'unchanged' });
        return undefined;
      });

      const dryRun = req.body.dry_run !== false;
      if (!dryRun) {
        await db.transaction().execute(async (trx) => {
          await sql`SELECT pg_advisory_xact_lock(hashtext(${`act:${req.tenantId}`}))`.execute(trx);
          for (const e of toCreate) {
            await trx.insertInto('clinical_acts').values({
              tenant_id: req.tenantId,
              act_code: e.act_code || await nextActCode(trx, req.tenantId),
              name: e.name,
              standard_cost_dzd: e.standard_cost_dzd,
              default_duration_minutes: e.default_duration_minutes || 30,
            }).execute();
          }
          for (const e of toUpdate) {
            const own = await ownAct(trx, req.tenantId, await findAct(trx, req.tenantId, e.id));
            await trx.updateTable('clinical_acts')
              .set({ standard_cost_dzd: e.standard_cost_dzd })
              .where('id', '=', own.id)
              .execute();
          }
        });
        await audit(req, 'UPDATE', null, undefined, { imported: toCreate.length, repriced: toUpdate.length });
      }
      res.json({ dry_run: dryRun, to_create: toCreate, to_update: toUpdate, skipped });
    } catch (error) {
      if (error.code === '23505') return res.status(409).json({ error: 'act.error.code_exists' });
      next(error);
    }
  });

router.get('/:id', param('id').isUUID(), async (req, res, next) => {
  if (invalid(req, res)) return;
  try {
    const row = await db
      .selectFrom('clinical_acts as a')
      .leftJoin('treatment_categories as c', 'c.id', 'a.category_id')
      .select(COLUMNS)
      .where('a.id', '=', req.params.id)
      .where((eb) => eb.or([eb('a.tenant_id', '=', req.tenantId), eb('a.tenant_id', 'is', null)]))
      .executeTakeFirst();
    if (!row) return res.status(404).json({ error: 'act.error.not_found' });
    res.json({ ...row, materials: await materialsOf(db, req.tenantId, row.id) });
  } catch (error) {
    next(error);
  }
});

router.patch('/:id', ADMIN, param('id').isUUID(), ...fields(true), async (req, res, next) => {
  if (invalid(req, res)) return;
  try {
    const act = await findAct(db, req.tenantId, req.params.id);
    if (!act) return res.status(404).json({ error: 'act.error.not_found' });
    if (!(await validCategory(req.tenantId, req.body.category_id))) {
      return res.status(400).json({ error: 'validation.error', details: 'category_id is invalid' });
    }
    const set = {};
    for (const f of ['name', 'standard_cost_dzd', 'category_id', 'default_duration_minutes', 'is_active']) {
      if (req.body[f] !== undefined) set[f] = req.body[f];
    }
    if (req.body.act_code && act.tenant_id) set.act_code = req.body.act_code;
    const updated = await db.transaction().execute(async (trx) => {
      const own = await ownAct(trx, req.tenantId, act);
      if (!Object.keys(set).length) return own;
      return trx.updateTable('clinical_acts').set(set).where('id', '=', own.id).returningAll().executeTakeFirst();
    });
    await audit(req, 'UPDATE', updated.id, act, updated);
    res.json({ ...updated, is_global: false });
  } catch (error) {
    if (error.code === '23505') return res.status(409).json({ error: 'act.error.code_exists' });
    next(error);
  }
});

// Acts are deactivated, never removed: treatments keep their reference.
router.delete('/:id', ADMIN, param('id').isUUID(), async (req, res, next) => {
  if (invalid(req, res)) return;
  try {
    const act = await findAct(db, req.tenantId, req.params.id);
    if (!act) return res.status(404).json({ error: 'act.error.not_found' });
    const own = await db.transaction().execute(async (trx) => {
      const mine = await ownAct(trx, req.tenantId, act);
      await trx.updateTable('clinical_acts').set({ is_active: false }).where('id', '=', mine.id).execute();
      return mine;
    });
    await audit(req, 'DELETE', own.id, act, undefined);
    res.status(204).end();
  } catch (error) {
    next(error);
  }
});

router.get('/:id/materials', param('id').isUUID(), async (req, res, next) => {
  if (invalid(req, res)) return;
  try {
    if (!(await findAct(db, req.tenantId, req.params.id))) {
      return res.status(404).json({ error: 'act.error.not_found' });
    }
    res.json(await materialsOf(db, req.tenantId, req.params.id));
  } catch (error) {
    next(error);
  }
});

router.put('/:id/materials', ADMIN,
  param('id').isUUID(),
  body('materials').isArray({ max: 50 }),
  body('materials.*.inventory_item_id').isUUID(),
  body('materials.*.quantity_consumed').isFloat({ min: 0.001, max: 100000 }),
  async (req, res, next) => {
    if (invalid(req, res)) return;
    try {
      const act = await findAct(db, req.tenantId, req.params.id);
      if (!act) return res.status(404).json({ error: 'act.error.not_found' });
      const materials = new Map(
        req.body.materials.map((m) => [m.inventory_item_id, Number(m.quantity_consumed)]));
      if (materials.size) {
        const owned = await db
          .selectFrom('inventory_items')
          .select('id')
          .where('tenant_id', '=', req.tenantId)
          .where('id', 'in', [...materials.keys()])
          .execute();
        if (owned.length !== materials.size) {
          return res.status(400).json({ error: 'validation.error', details: 'inventory_item_id is invalid' });
        }
      }
      const own = await db.transaction().execute(async (trx) => {
        const mine = await ownAct(trx, req.tenantId, act);
        await trx.deleteFrom('clinical_act_materials').where('clinical_act_id', '=', mine.id).execute();
        if (materials.size) {
          await trx.insertInto('clinical_act_materials')
            .values([...materials].map(([inventory_item_id, quantity_consumed]) => ({
              clinical_act_id: mine.id, inventory_item_id, quantity_consumed,
            })))
            .execute();
        }
        return mine;
      });
      await audit(req, 'UPDATE', own.id, undefined, { materials: [...materials] });
      res.json({ id: own.id, materials: await materialsOf(db, req.tenantId, own.id) });
    } catch (error) {
      next(error);
    }
  });

module.exports = router;
