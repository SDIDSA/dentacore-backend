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
const { foldedMatch } = require('../utils/search');

const router = express.Router();
router.use(authenticate);
router.use(authorize('auth.role.admin', 'auth.role.receptionist'));

// the totals always cover the whole range; only the returned lists are cut
const listLimit = () => Number(process.env.CASH_DESK_LIST_LIMIT) || 5000;
const localDay = (column) => sql`(${sql.ref(column)} AT TIME ZONE 'Africa/Algiers')::date`;

function between(builder, column, from, to) {
  let q = builder;
  if (from) q = q.where(sql`${localDay(column)} >= ${from}::date`);
  if (to) q = q.where(sql`${localDay(column)} <= ${to}::date`);
  return q;
}

/** Narrows a query joined to `patients as p` by name, code or phone. */
function forPatient(builder, term) {
  if (!fold(term)) return builder;
  return builder.where((eb) => eb.or(
    ['p.full_name', 'p.patient_code', 'p.phone'].map((column) => foldedMatch(column, term)),
  ));
}

const sum = (expression) => sql`COALESCE(SUM(${expression}), 0)`;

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

      const term = req.query.patient;

      let paymentBase = db
        .selectFrom(numbered)
        .innerJoin('invoices as i', 'i.id', 'n.invoice_id')
        .innerJoin('patients as p', 'p.id', 'i.patient_id')
        .innerJoin('payment_methods as m', 'm.id', 'n.payment_method_id');
      paymentBase = forPatient(between(paymentBase, 'n.payment_date', from, to), term);

      let refundBase = db
        .selectFrom('credit_notes as c')
        .innerJoin('invoices as i', 'i.id', 'c.invoice_id')
        .innerJoin('patients as p', 'p.id', 'c.patient_id')
        .where('c.tenant_id', '=', req.tenantId)
        .where('c.kind', '=', 'refund');
      refundBase = forPatient(between(refundBase, 'c.created_at', from, to), term);

      let invoiceBase = db
        .selectFrom('invoices')
        .innerJoin('patients as p', 'p.id', 'invoices.patient_id')
        .where('invoices.tenant_id', '=', req.tenantId)
        .where('invoices.payment_status_key', '!=', 'invoice.status.cancelled');
      invoiceBase = forPatient(between(invoiceBase, 'invoices.issue_date', from, to), term);

      const csv = req.query.format === 'csv';
      const limit = listLimit();
      // one row beyond the limit tells whether anything was left out; the export takes everything
      const capped = (query) => (csv ? query : query.limit(limit + 1)).execute();

      const [paymentRows, refundRows, invoiceRows] = await Promise.all([
        capped(paymentBase
          .select(['n.id', 'n.invoice_id', 'i.invoice_number', 'i.patient_id', 'n.amount_dzd', 'n.payment_date',
            'n.part', 'n.parts', 'm.method_key as payment_method', ...patientColumns])
          .orderBy('n.payment_date', 'desc')),
        capped(refundBase
          .select(['c.id', 'c.invoice_id', 'i.invoice_number', 'c.credit_note_number', 'c.amount_dzd',
            'c.created_at', 'c.reason', ...patientColumns])
          .orderBy('c.created_at', 'desc')),
        csv ? [] : capped(invoiceBase
          .select(['invoices.id', 'invoices.invoice_number', 'invoices.patient_id', 'invoices.issue_date',
            'invoices.total_dzd', 'invoices.reduced_amount_dzd', 'invoices.paid_amount_dzd',
            'invoices.payment_status_key', BALANCE_SQL.as('balance_dzd'), ...patientColumns])
          .orderBy('invoices.issue_date', 'desc')),
      ]);

      const numberPart = (r) => ({ ...r, part: `${r.part}/${r.parts}` });

      if (csv) {
        const columns = ['date', 'patient_code', 'patient', 'invoice', 'instalment', 'method', 'amount_dzd'];
        const lines = [
          ...paymentRows.map(numberPart).map((r) => ({
            date: new Date(r.payment_date).toISOString().slice(0, 10), patient_code: r.patient_code,
            patient: sanitizeCsvValue(r.patient_name), invoice: r.invoice_number, instalment: r.part,
            method: r.payment_method, amount_dzd: Number(r.amount_dzd),
          })),
          ...refundRows.map((r) => ({
            date: new Date(r.created_at).toISOString().slice(0, 10), patient_code: r.patient_code,
            patient: sanitizeCsvValue(r.patient_name), invoice: r.invoice_number,
            instalment: r.credit_note_number, method: 'refund', amount_dzd: -Number(r.amount_dzd),
          })),
        ].map((row) => toCsvRow(row, columns));
        return sendCsv(res, `\uFEFF${[columns.join(','), ...lines].join('\n')}`, 'cash-desk.csv');
      }

      const [paid, returned, owed] = await Promise.all([
        paymentBase.select([sum(sql`n.amount_dzd`).as('amount'), sql`COUNT(*)`.as('count')])
          .executeTakeFirstOrThrow(),
        refundBase.select(sum(sql`c.amount_dzd`).as('amount')).executeTakeFirstOrThrow(),
        invoiceBase.select([
          sum(sql`invoices.total_dzd - invoices.reduced_amount_dzd`).as('billed'),
          sum(sql`invoices.paid_amount_dzd`).as('paid'),
          sum(BALANCE_SQL).as('outstanding'),
          sql`COUNT(*)`.as('count'),
          sql`COUNT(*) FILTER (WHERE ${BALANCE_SQL} > 0)`.as('open'),
        ]).executeTakeFirstOrThrow(),
      ]);

      const received = money(Number(paid.amount));
      const refunded = money(Number(returned.amount));
      const billed = money(Number(owed.billed));
      const paidOnBilled = money(Number(owed.paid));

      res.json({
        from,
        to,
        totals: {
          received_dzd: received,
          refunded_dzd: refunded,
          collected_dzd: money(received - refunded),
          payment_count: Number(paid.count),
          billed_dzd: billed,
          paid_on_billed_dzd: paidOnBilled,
          outstanding_dzd: money(Number(owed.outstanding)),
          invoice_count: Number(owed.count),
          outstanding_count: Number(owed.open),
          collection_rate: billed > 0 ? money((paidOnBilled / billed) * 100) : 0,
        },
        truncated: {
          payments: paymentRows.length > limit,
          refunds: refundRows.length > limit,
          invoices: invoiceRows.length > limit,
        },
        payments: paymentRows.slice(0, limit).map(numberPart),
        refunds: refundRows.slice(0, limit),
        invoices: invoiceRows.slice(0, limit),
      });
    } catch (error) {
      next(error);
    }
  });

module.exports = router;
