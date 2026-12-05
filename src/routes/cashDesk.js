// GET /api/v1/reports/cash-desk: what came in and what is still owed, for a date range
// and optionally one patient. Open to reception, unlike the admin-only reports.
const express = require('express');
const { query, validationResult } = require('express-validator');
const { sql } = require('kysely');
const { authenticate, authorize } = require('../middleware/auth');
const db = require('../config/database');
const { toCsvRow, sanitizeCsvValue, sendCsv } = require('../utils/csv');
const { fold } = require('../utils/text');
const { money, BALANCE_SQL } = require('../utils/billing');

const router = express.Router();
router.use(authenticate);
router.use(authorize('auth.role.admin', 'auth.role.receptionist'));

const LIMIT = 5000;
const localDay = (column) => sql`(${sql.ref(column)} AT TIME ZONE 'Africa/Algiers')::date`;

function between(builder, column, from, to) {
  let q = builder;
  if (from) q = q.where(sql`${localDay(column)} >= ${from}::date`);
  if (to) q = q.where(sql`${localDay(column)} <= ${to}::date`);
  return q;
}

function forPatient(rows, term) {
  const key = fold(term);
  if (!key) return rows;
  return rows.filter((r) => [r.patient_name, r.patient_code, r.phone].some((v) => fold(v).includes(key)));
}

router.get('/',
  query('from').optional({ values: 'falsy' }).isISO8601(),
  query('to').optional({ values: 'falsy' }).isISO8601(),
  query('patient').optional().isString(),
  query('format').optional().isIn(['json', 'csv']),
  async (req, res, next) => {
    if (!validationResult(req).isEmpty()) {
      return res.status(400).json({ error: 'validation.error' });
    }
    try {
      let from = req.query.from ? String(req.query.from).slice(0, 10) : null;
      let to = req.query.to ? String(req.query.to).slice(0, 10) : null;
      if (from && to && from > to) [from, to] = [to, from];

      const patientColumns = ['p.full_name as patient_name', 'p.patient_code', 'p.phone'];

      // instalment numbers come from all payments of the invoice, not just the range
      const numbered = db
        .selectFrom('payments')
        .select([
          'payments.id', 'payments.invoice_id', 'payments.amount_dzd', 'payments.payment_date',
          'payments.payment_method_id',
          sql`ROW_NUMBER() OVER (PARTITION BY payments.invoice_id ORDER BY payments.payment_date, payments.created_at)`.as('part'),
          sql`COUNT(*) OVER (PARTITION BY payments.invoice_id)`.as('parts'),
        ])
        .where('payments.tenant_id', '=', req.tenantId)
        .as('n');

      let paymentQuery = db
        .selectFrom(numbered)
        .innerJoin('invoices as i', 'i.id', 'n.invoice_id')
        .innerJoin('patients as p', 'p.id', 'i.patient_id')
        .innerJoin('payment_methods as m', 'm.id', 'n.payment_method_id')
        .select(['n.id', 'n.invoice_id', 'i.invoice_number', 'i.patient_id', 'n.amount_dzd', 'n.payment_date',
          'n.part', 'n.parts', 'm.method_key as payment_method', ...patientColumns]);
      paymentQuery = between(paymentQuery, 'n.payment_date', from, to);

      let refundQuery = db
        .selectFrom('credit_notes as c')
        .innerJoin('invoices as i', 'i.id', 'c.invoice_id')
        .innerJoin('patients as p', 'p.id', 'c.patient_id')
        .select(['c.id', 'c.invoice_id', 'i.invoice_number', 'c.credit_note_number', 'c.amount_dzd',
          'c.created_at', 'c.reason', ...patientColumns])
        .where('c.tenant_id', '=', req.tenantId)
        .where('c.kind', '=', 'refund');
      refundQuery = between(refundQuery, 'c.created_at', from, to);

      let invoiceQuery = db
        .selectFrom('invoices')
        .innerJoin('patients as p', 'p.id', 'invoices.patient_id')
        .select(['invoices.id', 'invoices.invoice_number', 'invoices.patient_id', 'invoices.issue_date',
          'invoices.total_dzd', 'invoices.reduced_amount_dzd', 'invoices.paid_amount_dzd',
          'invoices.payment_status_key', BALANCE_SQL.as('balance_dzd'), ...patientColumns])
        .where('invoices.tenant_id', '=', req.tenantId)
        .where('invoices.payment_status_key', '!=', 'invoice.status.cancelled');
      invoiceQuery = between(invoiceQuery, 'invoices.issue_date', from, to);

      const [paymentRows, refundRows, invoiceRows] = await Promise.all([
        paymentQuery.orderBy('n.payment_date', 'desc').limit(LIMIT).execute(),
        refundQuery.orderBy('c.created_at', 'desc').limit(LIMIT).execute(),
        invoiceQuery.orderBy('invoices.issue_date', 'desc').limit(LIMIT).execute(),
      ]);

      const payments = forPatient(paymentRows, req.query.patient)
        .map((r) => ({ ...r, part: `${r.part}/${r.parts}` }));
      const refunds = forPatient(refundRows, req.query.patient);
      const invoices = forPatient(invoiceRows, req.query.patient);

      const total = (rows, pick) => money(rows.reduce((s, r) => s + Number(pick(r)), 0));
      const received = total(payments, (r) => r.amount_dzd);
      const refunded = total(refunds, (r) => r.amount_dzd);
      const billed = total(invoices, (r) => Number(r.total_dzd) - Number(r.reduced_amount_dzd));
      const paidOnBilled = total(invoices, (r) => r.paid_amount_dzd);
      const outstanding = total(invoices, (r) => r.balance_dzd);

      if (req.query.format === 'csv') {
        const columns = ['date', 'patient_code', 'patient', 'invoice', 'instalment', 'method', 'amount_dzd'];
        const lines = [
          ...payments.map((r) => ({
            date: new Date(r.payment_date).toISOString().slice(0, 10), patient_code: r.patient_code,
            patient: sanitizeCsvValue(r.patient_name), invoice: r.invoice_number, instalment: r.part,
            method: r.payment_method, amount_dzd: Number(r.amount_dzd),
          })),
          ...refunds.map((r) => ({
            date: new Date(r.created_at).toISOString().slice(0, 10), patient_code: r.patient_code,
            patient: sanitizeCsvValue(r.patient_name), invoice: r.invoice_number,
            instalment: r.credit_note_number, method: 'refund', amount_dzd: -Number(r.amount_dzd),
          })),
        ].map((row) => toCsvRow(row, columns));
        return sendCsv(res, `\uFEFF${[columns.join(','), ...lines].join('\n')}`, 'cash-desk.csv');
      }

      res.json({
        from,
        to,
        totals: {
          received_dzd: received,
          refunded_dzd: refunded,
          collected_dzd: money(received - refunded),
          payment_count: payments.length,
          billed_dzd: billed,
          paid_on_billed_dzd: paidOnBilled,
          outstanding_dzd: outstanding,
          invoice_count: invoices.length,
          outstanding_count: invoices.filter((r) => Number(r.balance_dzd) > 0).length,
          collection_rate: billed > 0 ? money((paidOnBilled / billed) * 100) : 0,
        },
        payments,
        refunds,
        invoices,
      });
    } catch (error) {
      next(error);
    }
  });

module.exports = router;
