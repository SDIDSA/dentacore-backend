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

const stamp = String(Date.now()).slice(-7);
const tokens = {};

const call = (method, url, role) => request(app)[method](url).set('Authorization', `Bearer ${tokens[role]}`);

beforeAll(async () => {
  await sql`SELECT 1`.execute(db);
  tokens.A = await loginAs(app, TEST_ADMIN_EMAIL, TEST_ADMIN_PASSWORD);
  tokens.D = await loginAs(app, TEST_DENTIST_EMAIL, TEST_DENTIST_PASSWORD);
  tokens.R = await loginAs(app, TEST_RECEPTION_EMAIL, TEST_RECEPTION_PASSWORD);
});

/**
 * One row per line of the role matrix. The ids are random and the bodies empty, so an allowed role
 * gets as far as validation or "not found" without writing anything.
 */
const id = crypto.randomUUID();
const other = crypto.randomUUID();
const MATRIX = [
  ['ADR', 'post', '/patients'],
  ['ADR', 'patch', `/patients/${id}`],
  ['ADR', 'patch', `/patients/${id}/status`],
  ['A', 'delete', `/patients/${id}`],
  ['AR', 'get', '/patients/export'],
  ['AR', 'post', '/patients/import'],
  ['ADR', 'post', '/appointments'],
  ['ADR', 'patch', `/appointments/${id}`],
  ['ADR', 'patch', `/appointments/${id}/status`],
  ['AR', 'delete', `/appointments/${id}`],
  ['AD', 'post', '/treatments'],
  ['AD', 'patch', `/treatments/${id}`],
  ['AD', 'delete', `/treatments/${id}`],
  ['AD', 'post', '/prescriptions'],
  ['AD', 'patch', `/prescriptions/${id}`],
  ['AD', 'delete', `/prescriptions/${id}`],
  ['AD', 'post', '/treatment-plans'],
  ['AD', 'patch', `/treatment-plans/${id}`],
  ['AD', 'delete', `/treatment-plans/${id}`],
  ['AD', 'post', `/treatment-plans/${id}/treatments`],
  ['AD', 'delete', `/treatment-plans/${id}/treatments/${other}`],
  ['AR', 'post', `/treatment-plans/${id}/invoice`],
  ['AD', 'post', '/odontogram/condition'],
  ['AD', 'put', `/odontogram/${id}/tooth/11`],
  ['AD', 'delete', `/odontogram/${id}/tooth/11`],
  ['ADR', 'post', '/xrays/upload'],
  ['AD', 'patch', `/xrays/${id}`],
  ['AD', 'delete', `/xrays/${id}`],
  ['AR', 'post', '/invoices'],
  ['AR', 'patch', `/invoices/${id}`],
  ['AR', 'put', `/invoices/${id}`],
  ['AR', 'patch', `/invoices/${id}/status`],
  ['A', 'delete', `/invoices/${id}`],
  ['AR', 'post', '/expenses'],
  ['AR', 'patch', `/expenses/${id}`],
  ['AR', 'patch', `/expenses/${id}/status`],
  ['A', 'delete', `/expenses/${id}`],
  ['A', 'delete', `/inventory/items/${id}`],
  ['A', 'delete', `/inventory/categories/${id}`],
  ['A', 'delete', `/inventory/suppliers/${id}`],
  ['A', 'delete', `/purchase-orders/${id}`],
];

describe('role matrix', () => {
  const cases = MATRIX.flatMap(([allowed, method, url]) => ['A', 'D', 'R'].map((role) => (
    [role, allowed.includes(role) ? 'may' : 'may not', method.toUpperCase(), url.replace(id, ':id').replace(other, ':other'), method, url]
  )));

  it.each(cases)('%s %s %s %s', async (role, verdict, _label, _shown, method, url) => {
    const res = await call(method, `/api/v1${url}`, role).send({});
    if (verdict === 'may') {
      expect(res.statusCode).not.toBe(403);
    } else {
      expect(res.statusCode).toBe(403);
      expect(res.body.error).toBe('auth.error.forbidden');
    }
  });

  it('keeps reading open to every clinic role', async () => {
    const urls = ['/patients', '/appointments', '/treatments', '/prescriptions', '/treatment-plans',
      '/invoices', '/expenses', '/inventory/items', '/purchase-orders'];
    for (const role of ['A', 'D', 'R']) {
      for (const url of urls) {
        const res = await call('get', `/api/v1${url}`, role);
        expect([url, role, res.statusCode]).toEqual([url, role, 200]);
      }
    }
  });
});

describe('deleting a patient', () => {
  let count = 0;
  let tenantId;
  let dentistId;

  const newPatient = async () => {
    count += 1;
    const res = await call('post', '/api/v1/patients', 'A').send({
      full_name: `Delete Guard ${stamp} ${count}`, date_of_birth: '1990-01-01',
      gender: 'patient.gender.male', phone: `+21355${String(count).padStart(7, '0')}`,
    });
    expect(res.statusCode).toBe(201);
    return res.body.id;
  };
  const remove = (patientId) => call('delete', `/api/v1/patients/${patientId}`, 'A');
  const stillThere = async (patientId) => !!(await db.selectFrom('patients').select('id')
    .where('id', '=', patientId).executeTakeFirst());
  const insert = (table, values) => db.insertInto(table).values({ tenant_id: tenantId, ...values }).execute();

  beforeAll(async () => {
    const user = await db.selectFrom('users').select(['id', 'tenant_id'])
      .where('email', '=', TEST_DENTIST_EMAIL).executeTakeFirstOrThrow();
    dentistId = user.id;
    tenantId = user.tenant_id;
  });

  const appointment = async (patientId, statusKey, day) => {
    await insert('appointments', {
      patient_id: patientId,
      dentist_id: dentistId,
      appointment_date: new Date(Date.UTC(2031, 0, day, 9)),
      duration_minutes: 30,
      status_key: statusKey,
    });
  };

  const records = [
    ['a treatment record', (p) => call('post', '/api/v1/treatments', 'A').send({
      patient_id: p, dentist_id: dentistId, treatment_date: new Date().toISOString(), diagnosis: 'Caries', treatment_performed: 'Filling', estimated_cost_dzd: 1000,
    })],
    ['a prescription', (p) => call('post', '/api/v1/prescriptions', 'A').send({
      patient_id: p,
      dentist_id: dentistId,
      prescription_date: new Date().toISOString(),
      items: [{ medication_name: 'Test drug', dosage: '1', duration_days: 3 }],
    })],
    ['a treatment plan', (p) => call('post', '/api/v1/treatment-plans', 'A').send({
      patient_id: p, plan_name: 'Plan',
    })],
    ['an odontogram condition', (p) => call('put', `/api/v1/odontogram/${p}/tooth/11`, 'A').send({
      condition: 'caries',
    })],
  ];

  it.each(records)('is refused when there is %s', async (_name, create) => {
    const patientId = await newPatient();
    const created = await create(patientId);
    expect([created.statusCode, created.body.error]).toEqual([expect.any(Number), undefined]);
    const res = await remove(patientId);
    expect(res.statusCode).toBe(400);
    expect(res.body.error).toBe('patient.error.has_records');
    expect(await stillThere(patientId)).toBe(true);
  });

  it('is refused when there is an x-ray', async () => {
    const patientId = await newPatient();
    const media = await sql`
      INSERT INTO media (tenant_id, cloudinary_public_id, cloudinary_url)
      VALUES (${tenantId}, ${`test/${stamp}`}, 'https://example.test/x.png')
      RETURNING id`.execute(db);
    await insert('xrays', { patient_id: patientId, media_id: media.rows[0].id });
    const res = await remove(patientId);
    expect(res.body.error).toBe('patient.error.has_records');
  });

  it('is refused after a completed appointment', async () => {
    const patientId = await newPatient();
    await appointment(patientId, 'appt.status.completed', 2);
    const res = await remove(patientId);
    expect(res.body.error).toBe('patient.error.has_records');
  });

  it('is allowed to the admin for an empty record, with a booking not yet honoured', async () => {
    const patientId = await newPatient();
    await appointment(patientId, 'appt.status.scheduled', 3);
    expect((await remove(patientId)).statusCode).toBe(204);
    expect(await stillThere(patientId)).toBe(false);
  });

  it('keeps naming invoices as the reason when there are some', async () => {
    const patientId = await newPatient();
    const invoice = await call('post', '/api/v1/checkout', 'A').send({
      client_request_id: crypto.randomUUID(),
      patient_id: patientId,
      extra_lines: [{ description: 'Line', quantity: 1, unit_price_dzd: 100 }],
    });
    expect(invoice.statusCode).toBe(201);
    expect((await remove(patientId)).body.error).toBe('patient.error.has_invoices');
  });
});
