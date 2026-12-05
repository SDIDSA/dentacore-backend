// POST /api/v1/checkout: one transaction turning recorded treatments (and manual
// lines) into an invoice with an optional first payment.
const express = require('express');
const { body, validationResult } = require('express-validator');
const { authenticate, authorize } = require('../middleware/auth');
const db = require('../config/database');
const { emitToTenant } = require('../socket');
const {
  money, BillingError, sendBillingError, lockRequest, assertBillable, treatmentLine,
  createInvoice, loadInvoice,
} = require('../utils/billing');

const router = express.Router();
router.use(authenticate);

router.post('/',
  authorize('auth.role.admin', 'auth.role.receptionist'),
  body('client_request_id').isUUID(),
  body('patient_id').isUUID(),
  body('treatment_record_ids').optional().isArray({ max: 200 }),
  body('treatment_record_ids.*').isUUID(),
  body('extra_lines').optional().isArray({ max: 100 }),
  body('extra_lines.*.description').isString().trim().notEmpty(),
  body('extra_lines.*.quantity').isInt({ min: 1, max: 999 }),
  body('extra_lines.*.unit_price_dzd').isFloat({ min: 0 }),
  body('discount_dzd').optional().isFloat({ min: 0 }),
  body('notes').optional({ values: 'null' }).isString(),
  body('payment').optional({ values: 'null' }).isObject(),
  body('payment.amount_dzd').optional().isFloat({ min: 0 }),
  body('payment.payment_method_key').optional().isString(),
  async (req, res, next) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ error: 'validation.error', details: errors.array() });
    }
    try {
      const { client_request_id: requestId, patient_id: patientId } = req.body;
      const ids = [...new Set(req.body.treatment_record_ids || [])].sort();
      const outcome = await db.transaction().execute(async (trx) => {
        await lockRequest(trx, req.tenantId, requestId);
        const previous = await trx
          .selectFrom('invoices')
          .select('id')
          .where('tenant_id', '=', req.tenantId)
          .where('client_request_id', '=', requestId)
          .executeTakeFirst();
        if (previous) {
          return { replayed: true, invoice: await loadInvoice(trx, req.tenantId, previous.id) };
        }

        const patient = await trx
          .selectFrom('patients')
          .select('id')
          .where('id', '=', patientId)
          .where('tenant_id', '=', req.tenantId)
          .executeTakeFirst();
        if (!patient) throw new BillingError('validation.error', 400, 'patient_id is invalid');

        const lines = [];
        for (const id of ids) {
          lines.push(treatmentLine(await assertBillable(trx, req.tenantId, patientId, id)));
        }
        for (const line of req.body.extra_lines || []) {
          lines.push({
            description: line.description.trim(),
            quantity: Number(line.quantity),
            unit_price_dzd: money(line.unit_price_dzd),
          });
        }
        const invoice = await createInvoice(trx, {
          tenantId: req.tenantId,
          userId: req.user.id,
          patientId,
          lines,
          discount: req.body.discount_dzd || 0,
          notes: req.body.notes,
          requestId,
          payment: req.body.payment,
        });
        return { replayed: false, invoice };
      });

      if (!outcome.replayed) {
        if (req.audit) {
          await req.audit.log({
            action: 'CREATE',
            entityType: 'invoices',
            entityId: outcome.invoice.id,
            tenantId: req.tenantId,
            newValues: outcome.invoice,
          }, db);
        }
        emitToTenant(req.tenantId, 'invoice:created', { id: outcome.invoice.id });
      }
      res.status(outcome.replayed ? 200 : 201).json(outcome.invoice);
    } catch (error) {
      if (!sendBillingError(res, error)) next(error);
    }
  }
);

module.exports = router;
