const express = require('express');
const { body, param, query, validationResult } = require('express-validator');
const { authenticate, authorize } = require('../middleware/auth');
const { openCashSessionId } = require('../utils/cashSession');
const conflictResolution = require('../middleware/conflictResolution');
const { sql } = require('kysely');
const db = require('../config/database');
const { parsePagination, wrapPaginatedResponse } = require('../utils/paginate');

const router = express.Router();

router.use(authenticate);
router.use(conflictResolution);

async function generateCreditNoteNumber(tenantId, trx = db) {
  const now = new Date();
  const yearStr = now.getFullYear().toString();
  const monthStr = String(now.getMonth() + 1).padStart(2, '0');
  const prefix = `CN-${yearStr}${monthStr}-`;

  const lastNote = await trx
    .selectFrom('credit_notes')
    .select('credit_note_number')
    .where('tenant_id', '=', tenantId)
    .where('credit_note_number', 'like', `${prefix}%`)
    .orderBy('credit_note_number', 'desc')
    .limit(1)
    .executeTakeFirst();

  let seq = 1;
  if (lastNote && lastNote.credit_note_number) {
    const parts = lastNote.credit_note_number.split('-');
    if (parts.length === 3) {
      const parsed = parseInt(parts[2], 10);
      if (!isNaN(parsed)) seq = parsed + 1;
    }
  }

  return `${prefix}${String(seq).padStart(4, '0')}`;
}

// GET / - List credit notes
router.get('/',
  query('invoice_id').optional().isUUID(),
  query('patient_id').optional().isUUID(),
  async (req, res, next) => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        return res.status(400).json({ error: 'validation.error', details: errors.array() });
      }

      const pag = parsePagination(req);
      const { invoice_id, patient_id, ids_only } = req.query;

      let qb = db
        .selectFrom('credit_notes')
        .selectAll()
        .where('tenant_id', '=', req.tenantId);

      if (invoice_id) {
        qb = qb.where('invoice_id', '=', invoice_id);
      }
      if (patient_id) {
        qb = qb.where('patient_id', '=', patient_id);
      }

      if (pag.paginate) {
        qb = qb.select(sql`COUNT(*) OVER()`.as('total_count'));
      }

      const results = await qb
        .orderBy('created_at', 'desc')
        .limit(pag.paginate ? pag.limit : null)
        .offset(pag.paginate ? pag.offset : null)
        .execute();

      if (pag.paginate) {
        const count = results.length > 0 ? Number(results[0].total_count) : 0;
        const cleanResults = results.map(r => {
          const { total_count: _, ...rest } = r;
          return ids_only === 'true' ? rest.id : rest;
        });
        return res.json(wrapPaginatedResponse(cleanResults, count, pag.limit, pag.offset));
      }

      if (ids_only === 'true') {
        return res.json(results.map(r => r.id));
      }

      res.json(results);
    } catch (error) {
      next(error);
    }
  }
);

// GET /batch - Get credit notes by IDs
router.get('/batch',
  query('ids').isString(),
  async (req, res, next) => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        return res.status(400).json({ error: 'validation.error', details: errors.array() });
      }

      const { ids } = req.query;
      const idArray = ids.split(',').map(id => id.trim()).filter(id => id.length > 0);
      if (idArray.length === 0) {
        return res.json([]);
      }

      const notes = await db
        .selectFrom('credit_notes')
        .selectAll()
        .where('id', 'in', idArray)
        .where('tenant_id', '=', req.tenantId)
        .execute();

      res.json(notes);
    } catch (error) {
      next(error);
    }
  }
);

// GET /:id - Get single credit note
router.get('/:id',
  param('id').isUUID(),
  async (req, res, next) => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        return res.status(400).json({ error: 'validation.error', details: errors.array() });
      }

      const note = await db
        .selectFrom('credit_notes')
        .selectAll()
        .where('id', '=', req.params.id)
        .where('tenant_id', '=', req.tenantId)
        .executeTakeFirst();

      if (!note) {
        return res.status(404).json({ error: 'credit_note.error.not_found', message: 'Credit note not found' });
      }

      res.json(note);
    } catch (error) {
      next(error);
    }
  }
);

// POST / - Create credit note
router.post('/',
  authorize('auth.role.admin'),
  body('invoice_id').isUUID(),
  body('amount_dzd').isFloat({ min: 0.01 }),
  body('reason').trim().notEmpty(),
  body('kind').optional().isIn(['refund', 'reduction']),
  body('payment_method_key').optional().isString(),
  async (req, res, next) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ error: 'validation.error', details: errors.array() });
    }

    try {
      const { invoice_id, reason } = req.body;
      const amount = Number(req.body.amount_dzd);
      const kind = req.body.kind || 'refund';
      const methodKey = kind === 'refund' ? (req.body.payment_method_key || 'pay.method.cash') : null;

      const outcome = await db.transaction().execute(async (trx) => {
        await sql`SELECT pg_advisory_xact_lock(hashtext(${'cn:' + req.tenantId}))`.execute(trx);

        const invoice = await trx
          .selectFrom('invoices')
          .selectAll()
          .where('id', '=', invoice_id)
          .where('tenant_id', '=', req.tenantId)
          .forUpdate()
          .executeTakeFirst();
        if (!invoice) return { status: 404, body: { error: 'invoice.error.not_found' } };
        if (invoice.payment_status_key === 'invoice.status.cancelled') {
          return { status: 400, body: { error: 'invoice.error.cancelled' } };
        }

        // paid_amount_dzd is already net of earlier refunds, so the limits are cumulative
        const paid = Number(invoice.paid_amount_dzd);
        const balance = Number(invoice.total_dzd) - Number(invoice.reduced_amount_dzd) - paid;
        if (kind === 'refund' && amount > paid) {
          return {
            status: 400,
            body: {
              error: 'credit_note.error.exceeds_paid_amount',
              message: `Refund (${amount}) exceeds the money held on the invoice (${paid})`
            }
          };
        }
        if (kind === 'reduction' && amount > balance) {
          return {
            status: 400,
            body: {
              error: 'credit_note.error.exceeds_balance',
              message: `Reduction (${amount}) exceeds the outstanding balance (${balance})`
            }
          };
        }

        let methodId = null;
        if (methodKey) {
          const method = await trx
            .selectFrom('payment_methods')
            .select('id')
            .where('method_key', '=', methodKey)
            .executeTakeFirst();
          if (!method) {
            return { status: 400, body: { error: 'validation.error', details: 'Invalid payment method key' } };
          }
          methodId = method.id;
        }

        const row = await trx
          .insertInto('credit_notes')
          .values({
            tenant_id: req.tenantId,
            credit_note_number: await generateCreditNoteNumber(req.tenantId, trx),
            invoice_id: invoice.id,
            patient_id: invoice.patient_id,
            amount_dzd: amount,
            reason,
            kind,
            payment_method_id: methodId,
            cash_session_id: methodKey ? await openCashSessionId(trx, req.tenantId, methodKey) : null,
            issued_by: req.userId || req.user?.id || null,
            created_at: sql`NOW()`
          })
          .returningAll()
          .executeTakeFirst();
        return { status: 201, body: { ...row, payment_method_key: methodKey } };
      });

      if (outcome.status === 201 && req.audit) {
        await req.audit.log({
          action: 'CREATE',
          entityType: 'credit_notes',
          entityId: outcome.body.id,
          tenantId: req.tenantId,
          newValues: outcome.body
        }, db);
      }

      res.status(outcome.status).json(outcome.body);
    } catch (error) {
      next(error);
    }
  }
);

module.exports = router;
