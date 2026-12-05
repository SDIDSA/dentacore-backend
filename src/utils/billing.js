const { sql } = require('kysely');
const { openCashSessionId } = require('./cashSession');

const money = (value) => Math.round(Number(value || 0) * 100) / 100;

class BillingError extends Error {
  constructor(key, status = 400, details) {
    super(key);
    this.billingKey = key;
    this.statusCode = status;
    this.details = details;
  }
}

/** Express helper: turns billing failures into stable keys. */
function sendBillingError(res, error) {
  if (error instanceof BillingError) {
    res.status(error.statusCode).json({ error: error.billingKey, details: error.details });
    return true;
  }
  if (error.code === '23505' && String(error.constraint || '').includes('uq_invoice_item_treatment')) {
    res.status(409).json({ error: 'billing.error.already_billed' });
    return true;
  }
  return false;
}

/** Serializes concurrent retries of one client request. */
async function lockRequest(trx, tenantId, requestId) {
  await sql`SELECT pg_advisory_xact_lock(hashtext(${`${tenantId}:${requestId}`}))`.execute(trx);
}

async function billingStartDate(executor, tenantId) {
  const row = await executor
    .selectFrom('tenants')
    .select(sql`settings -> 'billing' ->> 'start_date'`.as('start_date'))
    .where('id', '=', tenantId)
    .executeTakeFirst();
  return row?.start_date || null;
}

/**
 * Treatments of a patient that still need to be billed: priced, not on a live
 * invoice line, not covered by a package plan, not excluded by staff, and not older
 * than the clinic's billing start date.
 */
async function unbilledTreatments(executor, tenantId, patientId) {
  const start = await billingStartDate(executor, tenantId);
  let query = executor
    .selectFrom('treatment_records as t')
    .leftJoin('clinical_acts as a', 'a.id', 't.clinical_act_id')
    .leftJoin('treatment_plans as p', 'p.id', 't.plan_id')
    .select([
      't.id', 't.patient_id', 't.appointment_id', 't.clinical_act_id', 't.plan_id',
      't.treatment_date', 't.tooth_number', 't.treatment_performed', 't.diagnosis',
      't.estimated_cost_dzd', 'a.name as act_name', 'a.act_code',
    ])
    .where('t.tenant_id', '=', tenantId)
    .where('t.patient_id', '=', patientId)
    .where('t.estimated_cost_dzd', '>', 0)
    .where('t.billing_excluded', '=', false)
    .where((eb) => eb.or([eb('p.id', 'is', null), eb('p.billing_mode', '=', 'per_act')]))
    .where(({ not, exists, selectFrom }) => not(exists(
      selectFrom('invoice_items as ii')
        .select('ii.id')
        .whereRef('ii.treatment_record_id', '=', 't.id')
        .where('ii.is_voided', '=', false),
    )));
  if (start) query = query.where(sql`t.treatment_date >= ${start}::date`);
  return query.orderBy('t.treatment_date', 'asc').execute();
}

async function isBilled(executor, tenantId, treatmentId) {
  const row = await executor
    .selectFrom('invoice_items')
    .select('id')
    .where('tenant_id', '=', tenantId)
    .where('treatment_record_id', '=', treatmentId)
    .where('is_voided', '=', false)
    .executeTakeFirst();
  return !!row;
}

/**
 * Throws unless the treatment exists for this patient and can go on a new invoice
 * line. The row is locked so two checkouts cannot both take it.
 */
async function assertBillable(trx, tenantId, patientId, treatmentId) {
  const treatment = await trx
    .selectFrom('treatment_records')
    .select(['id', 'patient_id', 'plan_id', 'treatment_performed', 'tooth_number', 'estimated_cost_dzd'])
    .where('id', '=', treatmentId)
    .where('tenant_id', '=', tenantId)
    .forUpdate()
    .executeTakeFirst();
  if (!treatment || treatment.patient_id !== patientId) {
    throw new BillingError('billing.error.invalid_treatment');
  }
  if (await isBilled(trx, tenantId, treatmentId)) {
    throw new BillingError('billing.error.already_billed', 409);
  }
  if (treatment.plan_id) {
    const plan = await trx
      .selectFrom('treatment_plans')
      .select('billing_mode')
      .where('id', '=', treatment.plan_id)
      .executeTakeFirst();
    if (plan?.billing_mode === 'package') throw new BillingError('billing.error.covered_by_plan');
  }
  return treatment;
}

const treatmentLine = (t) => ({
  treatment_record_id: t.id,
  description: t.tooth_number ? `${t.treatment_performed} (${t.tooth_number})` : t.treatment_performed,
  quantity: 1,
  unit_price_dzd: money(t.estimated_cost_dzd),
});

/**
 * Creates an invoice, its lines and an optional first payment inside the caller's
 * transaction. All amounts are computed here.
 */
async function createInvoice(trx, {
  tenantId, userId, patientId, lines, discount = 0, notes, planId, requestId, payment,
}) {
  if (!lines.length) throw new BillingError('billing.error.nothing_to_bill');
  const subtotal = money(lines.reduce((sum, l) => sum + l.quantity * money(l.unit_price_dzd), 0));
  const reduction = money(discount);
  if (reduction < 0 || reduction > subtotal) throw new BillingError('billing.error.discount_too_large');
  const total = money(subtotal - reduction);
  if (payment && money(payment.amount_dzd) > total) throw new BillingError('billing.error.overpayment');

  const now = new Date();
  const due = new Date(now.getTime() + 30 * 86400000);
  const invoice = await trx
    .insertInto('invoices')
    .values({
      tenant_id: tenantId,
      patient_id: patientId,
      issue_date: now,
      due_date: due,
      subtotal_dzd: subtotal,
      discount_dzd: reduction,
      total_dzd: total,
      paid_amount_dzd: 0,
      payment_status_key: 'invoice.status.unpaid',
      notes: notes || null,
      plan_id: planId || null,
      client_request_id: requestId || null,
      created_by: userId,
    })
    .returning('id')
    .executeTakeFirst();

  await trx
    .insertInto('invoice_items')
    .values(lines.map((l) => ({
      tenant_id: tenantId,
      invoice_id: invoice.id,
      treatment_record_id: l.treatment_record_id || null,
      description: l.description,
      quantity: l.quantity,
      unit_price_dzd: money(l.unit_price_dzd),
      total_price_dzd: money(l.quantity * money(l.unit_price_dzd)),
    })))
    .execute();

  if (payment && money(payment.amount_dzd) > 0) {
    await addPayment(trx, { tenantId, userId, invoiceId: invoice.id, ...payment });
  }
  // also settles zero-total invoices, which receive no payment
  await sql`SELECT recompute_invoice_balance(${invoice.id})`.execute(trx);
  return loadInvoice(trx, tenantId, invoice.id);
}

async function addPayment(trx, { tenantId, userId, invoiceId, amount_dzd, payment_method_key }) {
  const methodKey = payment_method_key || 'pay.method.cash';
  const method = await trx
    .selectFrom('payment_methods')
    .select('id')
    .where('method_key', '=', methodKey)
    .executeTakeFirst();
  if (!method) throw new BillingError('validation.error', 400, 'Invalid payment method key');
  await trx
    .insertInto('payments')
    .values({
      tenant_id: tenantId,
      invoice_id: invoiceId,
      payment_method_id: method.id,
      amount_dzd: money(amount_dzd),
      payment_date: new Date(),
      received_by: userId,
      cash_session_id: await openCashSessionId(trx, tenantId, methodKey),
    })
    .execute();
}

const BALANCE_SQL = sql`CASE WHEN invoices.payment_status_key = 'invoice.status.cancelled' THEN 0
  ELSE invoices.total_dzd - invoices.reduced_amount_dzd - invoices.paid_amount_dzd END`;

async function loadInvoice(executor, tenantId, invoiceId) {
  const invoice = await executor
    .selectFrom('invoices')
    .innerJoin('patients', 'patients.id', 'invoices.patient_id')
    .selectAll('invoices')
    .select(['patients.full_name as patient_name', 'patients.patient_code', BALANCE_SQL.as('balance_dzd')])
    .where('invoices.id', '=', invoiceId)
    .where('invoices.tenant_id', '=', tenantId)
    .executeTakeFirst();
  if (!invoice) return null;
  const lineItems = await executor
    .selectFrom('invoice_items')
    .select(['id', 'description', 'quantity', 'unit_price_dzd', 'total_price_dzd', 'treatment_record_id'])
    .where('invoice_id', '=', invoiceId)
    .where('tenant_id', '=', tenantId)
    .execute();
  const payments = await executor
    .selectFrom('payments')
    .innerJoin('payment_methods', 'payment_methods.id', 'payments.payment_method_id')
    .select([
      'payments.id', 'payments.amount_dzd', 'payments.payment_date', 'payments.notes',
      'payment_methods.method_key as payment_method_key',
    ])
    .where('payments.invoice_id', '=', invoiceId)
    .where('payments.tenant_id', '=', tenantId)
    .orderBy('payments.payment_date', 'asc')
    .execute();
  return { ...invoice, line_items: lineItems, payments };
}

/** Everything a checkout screen needs about one patient. */
async function patientBilling(executor, tenantId, patientId) {
  const unbilled = await unbilledTreatments(executor, tenantId, patientId);
  const invoices = await executor
    .selectFrom('invoices')
    .select([
      'id', 'invoice_number', 'issue_date', 'total_dzd', 'paid_amount_dzd', 'reduced_amount_dzd',
      'payment_status_key', 'plan_id', BALANCE_SQL.as('balance_dzd'),
    ])
    .where('tenant_id', '=', tenantId)
    .where('patient_id', '=', patientId)
    .where('payment_status_key', 'not in', ['invoice.status.cancelled', 'invoice.status.paid'])
    .orderBy('issue_date', 'asc')
    .execute();
  return {
    unbilled,
    unbilled_total_dzd: money(unbilled.reduce((s, t) => s + Number(t.estimated_cost_dzd), 0)),
    open_invoices: invoices,
    balance_dzd: money(invoices.reduce((s, i) => s + Number(i.balance_dzd), 0)),
  };
}

module.exports = {
  money,
  BillingError,
  sendBillingError,
  lockRequest,
  billingStartDate,
  unbilledTreatments,
  isBilled,
  assertBillable,
  treatmentLine,
  createInvoice,
  addPayment,
  loadInvoice,
  patientBilling,
  BALANCE_SQL,
};
