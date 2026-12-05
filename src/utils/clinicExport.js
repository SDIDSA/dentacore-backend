// Everything a clinic owns, as one CSV per table. Credentials are never selected.
const { sql } = require('kysely');
const { escapeCsv, sanitizeCsvValue } = require('./csv');
const { createZip } = require('./zip');

const own = (table) => ({ table, where: (t) => sql`x.tenant_id = ${t}` });
const ownOrShared = (table) => ({ table, where: (t) => sql`(x.tenant_id = ${t} OR x.tenant_id IS NULL)` });
const everyone = (table) => ({ table, where: () => sql`TRUE` });

const USER_COLUMNS = [
  'id', 'email', 'full_name', 'phone', 'address', 'status_key', 'created_at', 'print_name',
  'print_name_ar', 'print_title', 'print_title_ar', 'order_number',
];

const TABLES = [
  own('patients'), own('patient_medical_alerts'),
  { ...own('users'), columns: USER_COLUMNS },
  {
    table: 'user_roles',
    where: (t) => sql`x.user_id IN (SELECT id FROM users WHERE tenant_id = ${t})`,
  },
  everyone('roles'), everyone('wilayas'), everyone('payment_methods'),
  everyone('medical_risk_factors'), ownOrShared('treatment_categories'),
  ownOrShared('clinical_acts'),
  {
    table: 'clinical_act_materials',
    where: (t) => sql`x.clinical_act_id IN (SELECT id FROM clinical_acts WHERE tenant_id = ${t})`,
  },
  own('appointments'), own('working_hours'), own('web_bookings'),
  own('treatment_plans'), own('treatment_records'), own('odontogram_conditions'),
  own('prescriptions'), own('prescription_items'), ownOrShared('medications'),
  own('invoices'), own('invoice_items'), own('payments'), own('credit_notes'),
  own('cash_register_sessions'), own('expenses'),
  own('suppliers'), ownOrShared('inventory_categories'), own('inventory_items'),
  own('purchase_orders'), own('purchase_order_items'), own('stock_movements'),
  own('media'), own('xrays'),
];

// numbers and phone numbers keep their sign; anything else starting like a formula is neutralised
const PLAIN_NUMBER = /^[+-]?\d[\d .]*$/;

function cell(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'object') return escapeCsv(JSON.stringify(value));
  const text = String(value);
  return escapeCsv(PLAIN_NUMBER.test(text) ? text : sanitizeCsvValue(text));
}

async function columnsOf(executor, table) {
  const result = await sql`
    SELECT column_name FROM information_schema.columns
    WHERE table_schema = current_schema() AND table_name = ${table}
    ORDER BY ordinal_position`.execute(executor);
  return result.rows.map((r) => r.column_name).filter((c) => !/password|secret|token/i.test(c));
}

async function exportClinic(executor, tenantId) {
  const entries = [];
  const counts = {};
  for (const spec of TABLES) {
    const columns = spec.columns || await columnsOf(executor, spec.table);
    if (!columns.length) continue;
    const result = await sql`
      SELECT row_to_json(y) AS row FROM (
        SELECT ${sql.join(columns.map((c) => sql.ref(`x.${c}`)))}
        FROM ${sql.table(spec.table)} AS x
        WHERE ${spec.where(tenantId)}
      ) AS y`.execute(executor);
    const lines = result.rows.map((r) => columns.map((c) => cell(r.row[c])).join(','));
    counts[spec.table] = lines.length;
    entries.push({ name: `${spec.table}.csv`, data: `﻿${[columns.join(','), ...lines].join('\n')}` });
  }
  return { zip: createZip(entries), counts };
}

module.exports = { exportClinic };
