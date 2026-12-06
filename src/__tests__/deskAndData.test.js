const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '../../.env') });
const crypto = require('crypto');
const zlib = require('zlib');
const request = require('supertest');
const { sql } = require('kysely');
const app = require('../app');
const db = require('../config/database');
const {
  TEST_ADMIN_EMAIL, TEST_ADMIN_PASSWORD, TEST_DENTIST_EMAIL, TEST_DENTIST_PASSWORD,
  TEST_RECEPTION_EMAIL, TEST_RECEPTION_PASSWORD, loginAs,
} = require('./helpers/config');

const stamp = String(Date.now()).slice(-8);
let admin;
let dentist;
let reception;
let patientId;

const as = (token, req) => req.set('Authorization', `Bearer ${token}`);
const get = (url, token = admin) => as(token, request(app).get(url));
const post = (url, body, token = admin) => as(token, request(app).post(url)).send(body);
const patch = (url, body, token = admin) => as(token, request(app).patch(url)).send(body);
const put = (url, body, token = admin) => as(token, request(app).put(url)).send(body);

const binary = (res, done) => {
  const chunks = [];
  res.on('data', (c) => chunks.push(c));
  res.on('end', () => done(null, Buffer.concat(chunks)));
};

/** Reads the entries of a deflated zip through its central directory. */
function unzip(buffer) {
  const end = buffer.length - 22;
  const count = buffer.readUInt16LE(end + 10);
  let at = buffer.readUInt32LE(end + 16);
  const files = {};
  for (let i = 0; i < count; i++) {
    const size = buffer.readUInt32LE(at + 20);
    const nameLength = buffer.readUInt16LE(at + 28);
    const local = buffer.readUInt32LE(at + 42);
    const name = buffer.toString('utf8', at + 46, at + 46 + nameLength);
    const start = local + 30 + buffer.readUInt16LE(local + 26) + buffer.readUInt16LE(local + 28);
    files[name] = zlib.inflateRawSync(buffer.subarray(start, start + size)).toString('utf8');
    at += 46 + nameLength;
  }
  return files;
}

beforeAll(async () => {
  await sql`SELECT 1`.execute(db);
  admin = await loginAs(app, TEST_ADMIN_EMAIL, TEST_ADMIN_PASSWORD);
  dentist = await loginAs(app, TEST_DENTIST_EMAIL, TEST_DENTIST_PASSWORD);
  reception = await loginAs(app, TEST_RECEPTION_EMAIL, TEST_RECEPTION_PASSWORD);
  const patient = await post('/api/v1/patients', {
    full_name: `Hélène Désaccentuée ${stamp}`, date_of_birth: '1979-03-03', gender: 'patient.gender.female',
    phone: `+2137${stamp}`,
  });
  expect(patient.statusCode).toBe(201);
  patientId = patient.body.id;
});

describe('cash desk', () => {
  it('reconciles a day of payment, expense and refund to the expected cash', async () => {
    const open = (await get('/api/v1/cash-register-sessions/active?allow_null=true')).body;
    if (open) {
      await post(`/api/v1/cash-register-sessions/${open.id}/close`, { counted_cash_dzd: 0 });
    }
    const session = await post('/api/v1/cash-register-sessions', { opening_float_dzd: 1000 }, reception);
    expect(session.statusCode).toBe(201);

    const invoice = await post('/api/v1/checkout', {
      client_request_id: crypto.randomUUID(), patient_id: patientId,
      extra_lines: [{ description: 'Desk line', quantity: 1, unit_price_dzd: 5000 }],
      payment: { amount_dzd: 3000, payment_method_key: 'pay.method.cash' },
    }, reception);
    expect(invoice.statusCode).toBe(201);
    const second = await post('/api/v1/payments', {
      invoice_id: invoice.body.id, amount_dzd: 2000, payment_method_key: 'pay.method.cash',
      payment_date: new Date().toISOString(),
    }, reception);
    expect(second.statusCode).toBe(201);
    const expense = await post('/api/v1/expenses', {
      category_key: 'expense.category.supplies', description: 'Gloves', amount_dzd: 400,
      payment_method_key: 'pay.method.cash',
    });
    expect(expense.statusCode).toBe(201);
    const refused = await post('/api/v1/credit-notes',
      { invoice_id: invoice.body.id, amount_dzd: 500, reason: 'goodwill' }, reception);
    expect(refused.statusCode).toBe(403);
    const refund = await post('/api/v1/credit-notes', {
      invoice_id: invoice.body.id, amount_dzd: 500, reason: 'goodwill', kind: 'refund',
      payment_method_key: 'pay.method.cash',
    });
    expect(refund.statusCode).toBe(201);

    const live = (await get('/api/v1/cash-register-sessions/active')).body;
    expect(live).toMatchObject({
      cash_payments_dzd: 5000, cash_expenses_dzd: 400, cash_refunds_dzd: 500, expected_cash_dzd: 5100,
    });

    const report = await get(`/api/v1/reports/cash-desk?patient=${stamp}`, reception);
    expect(report.statusCode).toBe(200);
    expect(report.body.totals).toMatchObject({
      received_dzd: 5000, refunded_dzd: 500, collected_dzd: 4500, payment_count: 2,
    });
    expect(report.body.payments.map((p) => p.part).sort()).toEqual(['1/2', '2/2']);
    const csv = await get(`/api/v1/reports/cash-desk?patient=${stamp}&format=csv`);
    expect(csv.text).toContain('-500');
    expect((await get('/api/v1/reports/cash-desk', dentist)).statusCode).toBe(403);

    const closed = await post(`/api/v1/cash-register-sessions/${session.body.id}/close`,
      { counted_cash_dzd: 5000 }, reception);
    expect(Number(closed.body.expected_cash_dzd)).toBe(5100);
    expect(Number(closed.body.discrepancy_dzd)).toBe(-100);
  });

  it('adds up and filters the whole range even when the lists are cut', async () => {
    const other = await post('/api/v1/patients', {
      full_name: `Zoubida Limite ${stamp}`, date_of_birth: '1965-04-04', gender: 'patient.gender.female',
      phone: `+2135${stamp}`,
    });
    for (const amount of [100, 200, 300]) {
      const res = await post('/api/v1/checkout', {
        client_request_id: crypto.randomUUID(), patient_id: other.body.id,
        extra_lines: [{ description: 'Limit line', quantity: 1, unit_price_dzd: 1000 }],
        payment: { amount_dzd: amount, payment_method_key: 'pay.method.cash' },
      });
      expect(res.statusCode).toBe(201);
    }
    // a newer payment of someone else: with the filter applied after the cut, older rows were lost
    expect((await post('/api/v1/checkout', {
      client_request_id: crypto.randomUUID(), patient_id: patientId,
      extra_lines: [{ description: 'Newer line', quantity: 1, unit_price_dzd: 50 }],
      payment: { amount_dzd: 50, payment_method_key: 'pay.method.cash' },
    })).statusCode).toBe(201);

    process.env.CASH_DESK_LIST_LIMIT = '2';
    try {
      const url = `/api/v1/reports/cash-desk?patient=${encodeURIComponent(`limite zoubida ${stamp}`)}`;
      const report = (await get(url)).body;
      expect(report.totals).toMatchObject({
        received_dzd: 600, payment_count: 3, billed_dzd: 3000, paid_on_billed_dzd: 600,
        outstanding_dzd: 2400, invoice_count: 3, outstanding_count: 3, collection_rate: 20,
      });
      expect(report.payments).toHaveLength(2);
      expect(report.invoices).toHaveLength(2);
      expect(report.truncated).toEqual({ payments: true, refunds: false, invoices: true });

      const all = (await get('/api/v1/reports/cash-desk')).body;
      expect(all.payments).toHaveLength(2);
      expect(all.totals.payment_count).toBeGreaterThan(3);

      const csv = await get(`${url}&format=csv`);
      expect(csv.text.trim().split(/\r?\n/)).toHaveLength(4);
    } finally {
      delete process.env.CASH_DESK_LIST_LIMIT;
    }
    expect((await get('/api/v1/reports/cash-desk')).body.truncated)
      .toEqual({ payments: false, refunds: false, invoices: false });
  });
});

describe('drug catalog', () => {
  const name = `Amoxicilline Péni ${stamp}`;
  let drug;

  it('adds a drug once, whatever the case and accents', async () => {
    const res = await post('/api/v1/medications', { name, form: 'Gélule', strength: '500 mg' }, dentist);
    expect(res.statusCode).toBe(201);
    drug = res.body;
    const again = await post('/api/v1/medications',
      { name: name.toUpperCase().replace('É', 'E'), form: 'gelule', strength: '500 MG' });
    expect(again.statusCode).toBe(409);
    expect((await post('/api/v1/medications', { name: 'x' }, reception)).statusCode).toBe(403);
  });

  it('finds it without accents and imports only what is new', async () => {
    const found = await get(`/api/v1/medications/catalog?search=peni ${stamp}`, reception);
    expect(found.body.map((m) => m.id)).toEqual([drug.id]);
    const csv = `Médicament;Forme;Dosage;Posologie\n${name};Gelule;500 mg;1x3\n${name};Sirop;250 mg;1x2`;
    const preview = await post('/api/v1/medications/import', { csv });
    expect(preview.body.to_create).toHaveLength(1);
    expect(preview.body.skipped).toEqual([{ line: 2, reason: 'duplicate' }]);
    await post('/api/v1/medications/import', { csv, dry_run: false });
    const both = await get(`/api/v1/medications/search?search=${stamp}`);
    expect(both.body).toHaveLength(2);
  });

  it('updates and removes a clinic entry', async () => {
    const res = await patch(`/api/v1/medications/${drug.id}`, { usual_dosage: '1 x 3' });
    expect(res.body.usual_dosage).toBe('1 x 3');
    expect((await as(admin, request(app).delete(`/api/v1/medications/${drug.id}`))).statusCode).toBe(204);
  });
});

describe('letterhead', () => {
  it('stores clinic and prescriber identity for printing', async () => {
    const res = await put('/api/v1/clinic/letterhead', { name_ar: 'عيادة', footer: 'Merci' });
    expect(res.statusCode).toBe(200);
    expect(res.body).toMatchObject({ name_ar: 'عيادة', footer: 'Merci' });
    expect((await put('/api/v1/clinic/letterhead', { footer: 'no' }, dentist)).statusCode).toBe(403);

    const me = (await get('/api/v1/auth/validate', dentist)).body;
    const own = await put(`/api/v1/clinic/practitioners/${me.id || me.user?.id}`,
      { print_name: 'Dr Test', order_number: '16/123' }, dentist);
    expect(own.statusCode).toBe(200);
    const read = (await get('/api/v1/clinic/letterhead', reception)).body;
    expect(read.practitioners.find((p) => p.print_name === 'Dr Test')).toBeDefined();
  });

  it('keeps the billing start date beside the profile', async () => {
    const before = (await get('/api/v1/clinic')).body.billing_start_date;
    const res = await patch('/api/v1/clinic', { billing_start_date: '2020-01-01', address: 'Rue 1' });
    expect(res.body).toMatchObject({ billing_start_date: '2020-01-01', address: 'Rue 1' });
    await patch('/api/v1/clinic', { billing_start_date: before });
  });
});

describe('security', () => {
  const email = `device-${stamp}@elqods.dz`;
  const password = `Pw-${stamp}-aA1!`;
  let userId;

  beforeAll(async () => {
    const roles = await db.selectFrom('roles').select('id').where('role_key', '=', 'auth.role.receptionist').executeTakeFirst();
    const res = await post('/api/v1/users', {
      email, password, full_name: 'Saved Login', phone: `+2135${stamp}`, role_ids: [roles.id],
    });
    expect(res.statusCode).toBe(201);
    userId = res.body.id;
  });

  it('checks a password without ending the session', async () => {
    expect((await post('/api/v1/auth/verify-password', { password: TEST_ADMIN_PASSWORD })).statusCode).toBe(204);
    const wrong = await post('/api/v1/auth/verify-password', { password: 'nope' });
    expect(wrong.statusCode).toBe(400);
    expect(wrong.body.error).toBe('auth.error.wrong_password');
  });

  it('rotates a saved login and revokes it on password reset', async () => {
    const plain = await request(app).post('/api/v1/auth/login').send({ email, password });
    expect(plain.body.deviceToken).toBeUndefined();
    const login = await request(app).post('/api/v1/auth/login').send({ email, password, remember: true });
    const first = login.body.deviceToken;
    expect(first).toBeDefined();

    // never accepted as a session refresh token
    const asRefresh = await request(app).get('/api/v1/auth/validate')
      .set('Authorization', 'Bearer x.y.z').set('x-refresh-token', first);
    expect(asRefresh.statusCode).toBe(401);

    const next = await request(app).post('/api/v1/auth/device-login').send({ device_token: first });
    expect(next.statusCode).toBe(200);
    expect(next.body.accessToken).toBeDefined();
    const reused = await request(app).post('/api/v1/auth/device-login').send({ device_token: first });
    expect(reused.statusCode).toBe(401);

    const reset = await patch(`/api/v1/users/${userId}/password`, { new_password: `${password}x` });
    expect(reset.statusCode).toBeLessThan(300);
    const stale = await request(app).post('/api/v1/auth/device-login').send({ device_token: next.body.deviceToken });
    expect(stale.statusCode).toBe(401);
  });

  it('forgets a saved login', async () => {
    const login = await request(app).post('/api/v1/auth/login')
      .send({ email, password: `${password}x`, remember: true });
    const token = login.body.deviceToken;
    expect((await request(app).post('/api/v1/auth/device-revoke').send({ device_token: token })).statusCode).toBe(204);
    expect((await request(app).post('/api/v1/auth/device-login').send({ device_token: token })).statusCode).toBe(401);
  });
});

describe('data ownership', () => {
  it('exports the clinic, without credentials, for an admin only', async () => {
    expect((await get('/api/v1/clinic/export', reception)).statusCode).toBe(403);
    const res = await get('/api/v1/clinic/export').buffer(true).parse(binary);
    expect(res.statusCode).toBe(200);
    const files = unzip(res.body);
    expect(files['patients.csv']).toContain(`Désaccentuée ${stamp}`);
    expect(files['patients.csv']).toContain(`+2137${stamp}`);
    expect(files['users.csv']).toContain(TEST_ADMIN_EMAIL);
    expect(Object.values(files).join('')).not.toMatch(/password_hash|\$2[aby]\$/);
    expect(files['invoice_items.csv']).toBeDefined();
    expect(files['prescription_items.csv']).toBeDefined();
  });
});

describe('search', () => {
  it('ignores accents on patients', async () => {
    const res = await get(`/api/v1/patients/search?query=helene desaccentuee ${stamp}`);
    const other = await get(`/api/v1/patients?search=desaccentuee ${stamp} helene`);
    expect([...(res.body || []), ...(other.body || [])]).toContain(patientId);
    expect(other.body).toContain(patientId);
  });
});
