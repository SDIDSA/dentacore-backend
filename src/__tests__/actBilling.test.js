const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '../../.env') });
const crypto = require('crypto');
const request = require('supertest');
const { sql } = require('kysely');
const app = require('../app');
const db = require('../config/database');
const {
  TEST_ADMIN_EMAIL, TEST_ADMIN_PASSWORD, TEST_DENTIST_EMAIL, TEST_DENTIST_PASSWORD,
  TEST_RECEPTION_EMAIL, TEST_RECEPTION_PASSWORD, loginAs,
} = require('./helpers/config');

const uuid = () => crypto.randomUUID();
let admin;
let dentist;
let reception;
let tenantId;
let dentistId;
let patientId;
let act;
let item;
let slot = 0;

const as = (token, req) => req.set('Authorization', `Bearer ${token}`);
const get = (url, token = admin) => as(token, request(app).get(url));
const post = (url, body, token = admin) => as(token, request(app).post(url)).send(body);

const stockOf = async () => Number((await db.selectFrom('inventory_items')
  .select('current_stock').where('id', '=', item).executeTakeFirst()).current_stock);

async function newAppointment() {
  // far enough ahead to never collide with seeded bookings
  slot += 1;
  const when = new Date(Date.UTC(2031, 0, 1, 8, 0, 0) + slot * 3600000 + (Date.now() % 100000) * 86400000 % (300 * 86400000));
  const res = await post('/api/v1/appointments', {
    patient_id: patientId, dentist_id: dentistId, appointment_date: when.toISOString(), duration_minutes: 30,
  });
  expect(res.statusCode).toBe(201);
  return res.body;
}

async function finish(appointment, treatments, requestId = uuid(), token = admin) {
  return post(`/api/v1/appointments/${appointment.id}/complete`,
    { client_request_id: requestId, treatments }, token);
}

beforeAll(async () => {
  await sql`SELECT 1`.execute(db);
  admin = await loginAs(app, TEST_ADMIN_EMAIL, TEST_ADMIN_PASSWORD);
  dentist = await loginAs(app, TEST_DENTIST_EMAIL, TEST_DENTIST_PASSWORD);
  reception = await loginAs(app, TEST_RECEPTION_EMAIL, TEST_RECEPTION_PASSWORD);

  const user = await db.selectFrom('users').select(['id', 'tenant_id'])
    .where('email', '=', TEST_DENTIST_EMAIL).executeTakeFirst();
  dentistId = user.id;
  tenantId = user.tenant_id;

  const patient = await post('/api/v1/patients', {
    full_name: 'Billing Flow Patient', date_of_birth: '1985-05-05', gender: 'patient.gender.female',
    phone: `+2136${String(Date.now()).slice(-8)}`,
  });
  patientId = patient.body.id;

  const created = await db.insertInto('inventory_items').values({
    tenant_id: tenantId, item_code: `BOM-${Date.now()}`, name: 'Composite capsule', current_stock: 3,
    unit_of_measure: 'unit',
  }).returning('id').executeTakeFirst();
  item = created.id;

  const res = await post('/api/v1/clinical-acts', { name: `Filling ${Date.now()}`, standard_cost_dzd: 3500 });
  expect(res.statusCode).toBe(201);
  act = res.body;
  const materials = await as(admin, request(app).put(`/api/v1/clinical-acts/${act.id}/materials`))
    .send({ materials: [{ inventory_item_id: item, quantity_consumed: 2 }] });
  expect(materials.statusCode).toBe(200);
});

describe('price list', () => {
  it('lets only an admin change it', async () => {
    const res = await post('/api/v1/clinical-acts', { name: 'Nope', standard_cost_dzd: 1 }, reception);
    expect(res.statusCode).toBe(403);
  });

  it('copies a shared act into the clinic on first price change and hides the original', async () => {
    const catalog = (await get('/api/v1/clinical-acts/catalog')).body;
    const shared = catalog.find((a) => a.is_global);
    expect(shared).toBeDefined();
    const res = await as(admin, request(app).patch(`/api/v1/clinical-acts/${shared.id}`))
      .send({ standard_cost_dzd: 1234 });
    expect(res.statusCode).toBe(200);
    expect(res.body.id).not.toBe(shared.id);
    const after = (await get('/api/v1/clinical-acts/catalog')).body.filter((a) => a.act_code === shared.act_code);
    expect(after).toHaveLength(1);
    expect(Number(after[0].standard_cost_dzd)).toBe(1234);
    await db.deleteFrom('clinical_acts').where('id', '=', res.body.id).execute();
  });

  it('finds acts without accents', async () => {
    const res = await get('/api/v1/clinical-acts/catalog?search=detartrage');
    expect(res.body.some((a) => a.act_code === 'DEN-002')).toBe(true);
  });

  it('previews a French CSV import before applying it', async () => {
    const name = `Importe ${Date.now()}`;
    const csv = `Acte;Tarif (DA)\n${name};1 500,50\n;12\n${name} bis;abc`;
    const preview = await post('/api/v1/clinical-acts/import', { csv });
    expect(preview.body.dry_run).toBe(true);
    expect(preview.body.to_create).toHaveLength(1);
    expect(preview.body.skipped).toHaveLength(2);
    const applied = await post('/api/v1/clinical-acts/import', { csv, dry_run: false });
    expect(applied.statusCode).toBe(200);
    const found = (await get(`/api/v1/clinical-acts/catalog?search=${encodeURIComponent(name)}`)).body;
    expect(Number(found[0].standard_cost_dzd)).toBe(1500.5);
  });
});

describe('visit to payment', () => {
  let appointment;
  let treatments;
  const requestId = uuid();

  it('records priced, linked treatments, deducts stock and survives a retry', async () => {
    appointment = await newAppointment();
    const res = await finish(appointment, [{ clinical_act_id: act.id, tooth_numbers: ['16'] }], requestId, dentist);
    expect(res.statusCode).toBe(201);
    treatments = res.body.treatments;
    expect(treatments).toHaveLength(1);
    expect(treatments[0].appointment_id).toBe(appointment.id);
    expect(Number(treatments[0].estimated_cost_dzd)).toBe(3500);
    expect(res.body.appointment.status_key).toBe('appt.status.completed');
    expect(await stockOf()).toBe(1);

    const retry = await finish(appointment, [{ clinical_act_id: act.id, tooth_numbers: ['16'] }], requestId, dentist);
    expect(retry.statusCode).toBe(200);
    expect(retry.body.treatments.map((t) => t.id)).toEqual(treatments.map((t) => t.id));
    expect(await stockOf()).toBe(1);
  });

  it('saves the visit when stock runs short and reports it', async () => {
    const res = await finish(await newAppointment(), [{ clinical_act_id: act.id, price_dzd: 1000 }]);
    expect(res.statusCode).toBe(201);
    expect(res.body.stock_warnings[0]).toMatchObject({ required: 2, deducted: 1 });
    expect(await stockOf()).toBe(0);
    const del = await as(admin, request(app).delete(`/api/v1/treatments/${res.body.treatments[0].id}`));
    expect(del.statusCode).toBe(204);
    expect(await stockOf()).toBe(1);
  });

  it('does not let a dentist take money', async () => {
    const res = await post('/api/v1/checkout', {
      client_request_id: uuid(), patient_id: patientId, treatment_record_ids: [treatments[0].id],
    }, dentist);
    expect(res.statusCode).toBe(403);
  });

  it('bills the visit with a first payment once, even when two requests race', async () => {
    const before = (await get(`/api/v1/patients/${patientId}/billing`)).body;
    expect(before.unbilled.map((t) => t.id)).toContain(treatments[0].id);

    const checkout = () => post('/api/v1/checkout', {
      client_request_id: uuid(), patient_id: patientId, treatment_record_ids: [treatments[0].id],
      discount_dzd: 500, payment: { amount_dzd: 1000, payment_method_key: 'pay.method.cash' },
    }, reception);
    const [a, b] = await Promise.all([checkout(), checkout()]);
    expect([a.statusCode, b.statusCode].sort()).toEqual([201, 409]);
    const invoice = a.statusCode === 201 ? a.body : b.body;
    expect(Number(invoice.total_dzd)).toBe(3000);
    expect(Number(invoice.balance_dzd)).toBe(2000);
    expect(invoice.payment_status_key).toBe('invoice.status.partial');
    expect(invoice.line_items[0].treatment_record_id).toBe(treatments[0].id);

    const after = (await get(`/api/v1/patients/${patientId}/billing`)).body;
    expect(after.unbilled.map((t) => t.id)).not.toContain(treatments[0].id);
    expect(Number(after.balance_dzd)).toBeGreaterThanOrEqual(2000);
  });

  it('protects billed work from deletion and repricing', async () => {
    const del = await as(admin, request(app).delete(`/api/v1/treatments/${treatments[0].id}`));
    expect(del.body.error).toBe('treatment.error.billed');
    const patch = await as(admin, request(app).patch(`/api/v1/treatments/${treatments[0].id}`))
      .send({ estimated_cost_dzd: 1 });
    expect(patch.body.error).toBe('treatment.error.billed');
  });

  it('replays a checkout and releases the work when the invoice is cancelled', async () => {
    const visit = await finish(await newAppointment(), [{ clinical_act_id: act.id }]);
    const treatment = visit.body.treatments[0].id;
    const body = { client_request_id: uuid(), patient_id: patientId, treatment_record_ids: [treatment] };
    const first = await post('/api/v1/checkout', body);
    const second = await post('/api/v1/checkout', body);
    expect(second.statusCode).toBe(200);
    expect(second.body.id).toBe(first.body.id);

    const manual = await post('/api/v1/invoices', {
      patient_id: patientId, issue_date: new Date().toISOString(),
      line_items: [{ description: 'again', quantity: 1, unit_price_dzd: 1, treatment_record_id: treatment }],
    });
    expect(manual.statusCode).toBe(409);

    await as(admin, request(app).patch(`/api/v1/invoices/${first.body.id}/status`))
      .send({ payment_status_key: 'invoice.status.cancelled' });
    const billing = (await get(`/api/v1/patients/${patientId}/billing`)).body;
    expect(billing.unbilled.map((t) => t.id)).toContain(treatment);

    await post(`/api/v1/treatments/${treatment}/exclude-billing`, { excluded: true });
    const excluded = (await get(`/api/v1/patients/${patientId}/billing`)).body;
    expect(excluded.unbilled.map((t) => t.id)).not.toContain(treatment);
  });
});

describe('package plans', () => {
  it('invoices the plan once and never lists its sessions as unbilled', async () => {
    const plan = (await post('/api/v1/treatment-plans', { patient_id: patientId, plan_name: 'Orthodontics' })).body;
    const mode = await as(admin, request(app).patch(`/api/v1/treatment-plans/${plan.id}`))
      .send({ billing_mode: 'package', agreed_total_dzd: 90000 });
    expect(mode.statusCode).toBe(200);

    const visit = await finish(await newAppointment(), [{ clinical_act_id: act.id, plan_id: plan.id }]);
    const billing = (await get(`/api/v1/patients/${patientId}/billing`)).body;
    expect(billing.unbilled.map((t) => t.id)).not.toContain(visit.body.treatments[0].id);

    const invoice = await post(`/api/v1/treatment-plans/${plan.id}/invoice`, {
      client_request_id: uuid(), payment: { amount_dzd: 30000, payment_method_key: 'pay.method.cash' },
    });
    expect(invoice.statusCode).toBe(201);
    expect(Number(invoice.body.balance_dzd)).toBe(60000);
    const again = await post(`/api/v1/treatment-plans/${plan.id}/invoice`, { client_request_id: uuid() });
    expect(again.statusCode).toBe(409);
  });
});
