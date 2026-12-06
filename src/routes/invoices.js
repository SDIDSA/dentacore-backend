const express = require('express');
const { body, param, validationResult } = require('express-validator');
const { authenticate, adminOnly, frontDesk } = require('../middleware/auth');
const conflictResolution = require('../middleware/conflictResolution');
const { sql } = require('kysely');
const db = require('../config/database');
const { parsePagination, wrapPaginatedResponse } = require('../utils/paginate');

const { assertBillable, sendBillingError } = require('../utils/billing');
const { foldedMatch } = require('../utils/search');
const router = express.Router();

router.use(authenticate);
router.use(conflictResolution);

const VALID_PAYMENT_STATUS_KEYS = ['invoice.status.unpaid', 'invoice.status.partial', 'invoice.status.paid', 'invoice.status.overdue', 'invoice.status.cancelled'];

async function tenantRefExists(tenantId, table, id) {
  const row = await db
    .selectFrom(table)
    .select('id')
    .where('id', '=', id)
    .where('tenant_id', '=', tenantId)
    .executeTakeFirst();
  return !!row;
}

// Search invoices
router.get('/search', async (req, res, next) => {
  try {
    const { search: query } = req.query;
    if (!query || query.trim().length === 0) {
      return res.json([]);
    }

    const results = await db
      .selectFrom('invoices')
      .select('invoices.id')
      .innerJoin('patients', 'invoices.patient_id', 'patients.id')
      .where('invoices.tenant_id', '=', req.tenantId)
      .where((eb) =>
        eb.or([
          foldedMatch('invoices.invoice_number', query),
          foldedMatch('patients.full_name', query),
        ])
      )
      .limit(20)
      .execute();

    res.json(results.map(r => r.id));
  } catch (error) {
    next(error);
  }
});

// Get invoice IDs with optional filters
router.get('/', async (req, res, next) => {
  try {
    const pag = parsePagination(req);
    const { patient_id, start_date, end_date, status } = req.query;

    let query = db
      .selectFrom('invoices')
      .select(['invoices.id'])
      .where('invoices.tenant_id', '=', req.tenantId);

    if (patient_id) {
      query = query.where('invoices.patient_id', '=', patient_id);
    }

    if (start_date) {
      query = query.where('invoices.issue_date', '>=', start_date);
    }

    if (end_date) {
      query = query.where('invoices.issue_date', '<=', end_date + ' 23:59:59');
    }

    if (status) {
      query = query.where('invoices.payment_status_key', '=', status);
    }

    if (pag.paginate) {
      query = query.select([sql`COUNT(*) OVER()`.as('count')]);
    }

    const invoices = await query
      .orderBy('invoices.issue_date', 'desc')
      .limit(pag.paginate ? pag.limit : null)
      .offset(pag.paginate ? pag.offset : null)
      .execute();

    const invoiceIds = invoices.map(i => i.id);
    if (pag.paginate) {
      const count = invoices.length > 0 ? Number(invoices[0].count) : 0;
      res.json(wrapPaginatedResponse(invoiceIds, count, pag.limit, pag.offset));
    } else {
      res.json(invoiceIds);
    }
  } catch (error) {
    next(error);
  }
});

// Get invoices by IDs (batch)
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

    const invoices = await db
      .selectFrom('invoices')
      .innerJoin('patients', 'invoices.patient_id', 'patients.id')
      .select([
        'invoices.id',
        'invoices.invoice_number',
        'invoices.patient_id',
        'invoices.issue_date',
        'invoices.due_date',
        'invoices.subtotal_dzd',
        'invoices.discount_dzd',
        'invoices.total_dzd',
        'invoices.paid_amount_dzd',
        'invoices.payment_status_key',
        'invoices.notes',
        'invoices.created_at',
        'invoices.updated_at',
        'patients.full_name as patient_name',
        'patients.patient_code',
        'patients.phone as patient_phone',
        'patients.email as patient_email',
        'invoices.reduced_amount_dzd',
        'invoices.plan_id',
        sql`CASE WHEN invoices.payment_status_key = 'invoice.status.cancelled' THEN 0
          ELSE invoices.total_dzd - invoices.reduced_amount_dzd - invoices.paid_amount_dzd END`.as('balance_dzd')
      ])
      .where('invoices.id', 'in', idArray)
      .where('invoices.tenant_id', '=', req.tenantId)
      .execute();

    res.json(invoices);
  } catch (error) {
    next(error);
  }
});

// Get invoice by ID with line items
router.get('/:id',
  param('id').isUUID(),
  async (req, res, next) => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        return res.status(400).json({ error: 'validation.error', details: errors.array() });
      }

      let invoice = await db
        .selectFrom('invoices')
        .innerJoin('patients', 'invoices.patient_id', 'patients.id')
        .select([
          'invoices.id',
          'invoices.invoice_number',
          'invoices.patient_id',
          'invoices.issue_date',
          'invoices.due_date',
          'invoices.subtotal_dzd',
          'invoices.discount_dzd',
          'invoices.total_dzd',
          'invoices.paid_amount_dzd',
          'invoices.payment_status_key',
          'invoices.notes',
          'invoices.created_at',
          'invoices.updated_at',
          'patients.full_name as patient_name',
          'patients.patient_code',
          'patients.phone as patient_phone',
          'patients.email as patient_email',
          'invoices.reduced_amount_dzd',
        'invoices.plan_id',
        sql`CASE WHEN invoices.payment_status_key = 'invoice.status.cancelled' THEN 0
          ELSE invoices.total_dzd - invoices.reduced_amount_dzd - invoices.paid_amount_dzd END`.as('balance_dzd')
        ])
        .where('invoices.id', '=', req.params.id)
        .where('invoices.tenant_id', '=', req.tenantId)
        .executeTakeFirst();

      if (!invoice) {
        invoice = (await db
          .selectFrom('audit_logs')
          .select('old_values')
          .where('entity_type', '=', 'invoices')
          .where('action', '=', 'DELETE')
          .where('entity_id', '=', req.params.id)
          .where('tenant_id', '=', req.tenantId)
          .executeTakeFirst())?.old_values;

        if (!invoice) {
          return res.status(404).json({ error: 'invoice.error.not_found' });
        }
      }

      // Get invoice line items
      const lineItems = await db
        .selectFrom('invoice_items')
        .select([
          'id',
          'description',
          'quantity',
          'unit_price_dzd',
          'total_price_dzd',
          'treatment_record_id'
        ])
        .where('invoice_id', '=', req.params.id)
        .where('tenant_id', '=', req.tenantId)
        .orderBy('created_at', 'asc')
        .execute();

      // Get related payments
      const payments = await db
        .selectFrom('payments')
        .innerJoin('payment_methods', 'payments.payment_method_id', 'payment_methods.id')
        .select([
          'payments.id',
          'payments.amount_dzd',
          'payment_methods.method_key as payment_method_key',
          'payments.payment_date',
          'payments.notes'
        ])
        .where('payments.invoice_id', '=', req.params.id)
        .where('payments.tenant_id', '=', req.tenantId)
        .orderBy('payments.payment_date', 'desc')
        .execute();

      res.json({
        ...invoice,
        line_items: lineItems,
        payments
      });
    } catch (error) {
      next(error);
    }
  }
);

// Create invoice
router.post('/',
  frontDesk,
  body('patient_id').isUUID(),
  body('issue_date').isISO8601(),
  body('due_date').optional().isISO8601(),
  body('line_items').isArray({ min: 1 }),
  body('line_items.*.description').notEmpty(),
  body('line_items.*.quantity').isInt({ min: 1 }),
  body('line_items.*.unit_price_dzd').isFloat({ min: 0 }),
  body('line_items.*.treatment_record_id').optional().isUUID(),
  body('discount_dzd').optional().isFloat({ min: 0 }),
  async (req, res, next) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ error: 'validation.error', details: errors.array() });
    }

    try {
      const { patient_id, issue_date, due_date, line_items, notes, discount_dzd = 0 } = req.body;

      // Validate the patient belongs to this tenant
      const patient = await db
        .selectFrom('patients')
        .select('id')
        .where('id', '=', patient_id)
        .where('tenant_id', '=', req.tenantId)
        .executeTakeFirst();
      if (!patient) {
        return res.status(400).json({ error: 'validation.error', details: 'patient_id is invalid' });
      }

      // Validate line-item treatment references belong to this tenant
      for (const item of line_items) {
        if (item.treatment_record_id && !(await tenantRefExists(req.tenantId, 'treatment_records', item.treatment_record_id))) {
          return res.status(400).json({ error: 'validation.error', details: 'line_items.treatment_record_id is invalid' });
        }
      }
      const linked = line_items.map((item) => item.treatment_record_id).filter(Boolean);
      if (new Set(linked).size !== linked.length) {
        return res.status(409).json({ error: 'billing.error.already_billed' });
      }

      // Calculate subtotal
      const subtotal_dzd = line_items.reduce((sum, item) => {
        return sum + (item.quantity * item.unit_price_dzd);
      }, 0);

      // Calculate total
      const total_dzd = subtotal_dzd - discount_dzd;

      // Create invoice + line items atomically
      const invoice = await db.transaction().execute(async (trx) => {
        for (const id of [...linked].sort()) {
          await assertBillable(trx, req.tenantId, patient_id, id);
        }
        const created = await trx
          .insertInto('invoices')
          .values({
            patient_id,
            issue_date,
            due_date: due_date || null,
            subtotal_dzd,
            discount_dzd,
            total_dzd,
            paid_amount_dzd: 0,
            payment_status_key: 'invoice.status.unpaid',
            notes: notes || null,
            created_by: req.user.id,
            tenant_id: req.tenantId
          })
          .returningAll()
          .executeTakeFirst();

        const lineItemsWithInvoiceId = line_items.map(item => ({
          tenant_id: req.tenantId,
          invoice_id: created.id,
          treatment_record_id: item.treatment_record_id || null,
          description: item.description,
          quantity: item.quantity,
          unit_price_dzd: item.unit_price_dzd,
          total_price_dzd: item.quantity * item.unit_price_dzd
        }));

        await trx
          .insertInto('invoice_items')
          .values(lineItemsWithInvoiceId)
          .execute();

        // settles zero-total invoices, which never receive a payment
        await sql`SELECT recompute_invoice_balance(${created.id})`.execute(trx);

        return { invoice: created, lineItems: lineItemsWithInvoiceId };
      });

      // Log the invoice creation
      if (req.audit) {
        await req.audit.log({
          action: 'CREATE',
          entityType: 'invoices',
          entityId: invoice.invoice.id,
          tenantId: req.tenantId,
          newValues: { ...invoice.invoice, line_items: invoice.lineItems }
        }, db);
      }

      res.status(201).json(invoice.invoice);
    } catch (error) {
      if (!sendBillingError(res, error)) next(error);
    }
  }
);

// Update invoice status
router.patch('/:id/status',
  frontDesk,
  param('id').isUUID(),
   body('payment_status_key').isIn(VALID_PAYMENT_STATUS_KEYS),
  async (req, res, next) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ error: 'validation.error', details: errors.array() });
    }

    try {
      const { payment_status_key } = req.body;

      // Get current invoice for audit logging
      const currentInvoice = await db
        .selectFrom('invoices')
        .selectAll()
        .where('id', '=', req.params.id)
        .where('tenant_id', '=', req.tenantId)
        .executeTakeFirst();

      if (!currentInvoice) {
        return res.status(404).json({ error: 'invoice.error.not_found' });
      }

      if (res.conflictCheck(currentInvoice)) return;

      // paid / partial / unpaid are computed from the ledger; only these can be set by hand
      if (!['invoice.status.cancelled', 'invoice.status.overdue'].includes(payment_status_key)) {
        return res.status(400).json({ error: 'invoice.error.status_computed' });
      }
      if (currentInvoice.payment_status_key === 'invoice.status.cancelled') {
        return res.status(400).json({ error: 'invoice.error.cancelled' });
      }

      const outcome = await db.transaction().execute(async (trx) => {
        const locked = await trx
          .selectFrom('invoices')
          .select(['paid_amount_dzd'])
          .where('id', '=', req.params.id)
          .where('tenant_id', '=', req.tenantId)
          .forUpdate()
          .executeTakeFirst();
        if (payment_status_key === 'invoice.status.cancelled') {
          if (Number(locked.paid_amount_dzd) > 0) return { error: 'invoice.error.has_money' };
          // cancelling releases the billed treatments
          await trx
            .updateTable('invoice_items')
            .set({ is_voided: true })
            .where('invoice_id', '=', req.params.id)
            .where('tenant_id', '=', req.tenantId)
            .execute();
        }
        const updated = await trx
          .updateTable('invoices')
          .set({ payment_status_key, updated_at: new Date() })
          .where('id', '=', req.params.id)
          .where('tenant_id', '=', req.tenantId)
          .returningAll()
          .executeTakeFirst();
        return { updated };
      });
      if (outcome.error) {
        return res.status(400).json({ error: outcome.error });
      }
      const invoice = outcome.updated;

      // Log the status update
      if (req.audit) {
        await req.audit.log({
          action: 'UPDATE',
          entityType: 'invoices',
          entityId: invoice.id,
          tenantId: req.tenantId,
          oldValues: { payment_status_key: currentInvoice.payment_status_key },
          newValues: { payment_status_key: invoice.payment_status_key }
        }, db);
      }

      res.json(invoice);
    } catch (error) {
      next(error);
    }
  }
);

const updateInvoice = [
  frontDesk,
  param('id').isUUID(),
  body('patient_id').optional().isUUID(),
  body('issue_date').optional().isISO8601(),
  body('due_date').optional({ values: 'null' }).isISO8601(),
  body('discount_dzd').optional().isFloat({ min: 0 }),
  body('notes').optional().isString(),
  async (req, res, next) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ error: 'validation.error', details: errors.array() });
    }

    try {
      const currentInvoice = await db
        .selectFrom('invoices')
        .selectAll()
        .where('id', '=', req.params.id)
        .where('tenant_id', '=', req.tenantId)
        .executeTakeFirst();

      if (!currentInvoice) {
        return res.status(404).json({ error: 'invoice.error.not_found' });
      }

      if (res.conflictCheck(currentInvoice)) return;

      const { patient_id, issue_date, due_date, discount_dzd, notes } = req.body;

      const updateData = {};
      if (patient_id !== undefined) {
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
      if (issue_date !== undefined) updateData.issue_date = issue_date;
      if (due_date !== undefined) updateData.due_date = due_date;
      if (discount_dzd !== undefined && Number(discount_dzd) !== Number(currentInvoice.discount_dzd)) {
        if (currentInvoice.payment_status_key === 'invoice.status.cancelled') {
          return res.status(400).json({ error: 'invoice.error.cancelled' });
        }
        const held = Number(currentInvoice.paid_amount_dzd) + Number(currentInvoice.reduced_amount_dzd);
        if (Number(currentInvoice.subtotal_dzd) - Number(discount_dzd) < held) {
          return res.status(400).json({ error: 'invoice.error.discount_too_large' });
        }
        updateData.discount_dzd = Number(discount_dzd);
        updateData.total_dzd = Number(currentInvoice.subtotal_dzd) - Number(discount_dzd);
      }

      if (notes !== undefined) updateData.notes = notes;
      updateData.updated_at = new Date();

      let invoice = await db
        .updateTable('invoices')
        .set(updateData)
        .where('id', '=', req.params.id)
        .where('tenant_id', '=', req.tenantId)
        .returningAll()
        .executeTakeFirst();

      if (updateData.total_dzd !== undefined) {
        await sql`SELECT recompute_invoice_balance(${invoice.id})`.execute(db);
        invoice = await db
          .selectFrom('invoices')
          .selectAll()
          .where('id', '=', invoice.id)
          .executeTakeFirst();
      }

      if (req.audit) {
        await req.audit.log({
          action: 'UPDATE',
          entityType: 'invoices',
          entityId: invoice.id,
          tenantId: req.tenantId,
          oldValues: currentInvoice,
          newValues: invoice
        }, db);
      }

      res.json(invoice);
    } catch (error) {
      next(error);
    }
  }
];

router.patch('/:id', ...updateInvoice);
router.put('/:id', ...updateInvoice);

// Delete invoice
router.delete('/:id',
  adminOnly,
  param('id').isUUID(),
  async (req, res, next) => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        return res.status(400).json({ error: 'validation.error', details: errors.array() });
      }

      const invoice = await db
        .selectFrom('invoices')
        .selectAll()
        .where('id', '=', req.params.id)
        .where('tenant_id', '=', req.tenantId)
        .executeTakeFirst();

      if (!invoice) {
        return res.status(404).json({ error: 'invoice.error.not_found' });
      }

      // Check if any payment rows exist for this invoice
      const paymentCountResult = await db
        .selectFrom('payments')
        .select(sql`COUNT(*)`.as('count'))
        .where('invoice_id', '=', req.params.id)
        .where('tenant_id', '=', req.tenantId)
        .executeTakeFirst();

      const paymentCount = Number(paymentCountResult?.count ?? 0);
      if (paymentCount > 0) {
        return res.status(400).json({
          error: 'invoice.error.has_payments',
          message: 'Cannot delete invoice with existing payments'
        });
      }

      await db
        .deleteFrom('invoices')
        .where('id', '=', req.params.id)
        .where('tenant_id', '=', req.tenantId)
        .execute();

      invoice.payment_status_key = 'invoice.status.deleted';

      if (req.audit) {
        await req.audit.log({
          action: 'DELETE',
          entityType: 'invoices',
          entityId: req.params.id,
          tenantId: req.tenantId,
          oldValues: invoice
        });
      }

      res.status(204).end();
    } catch (error) {
      next(error);
    }
  }
);

module.exports = router;