const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '../../.env') });
const request = require('supertest');
const { sql } = require('kysely');
const app = require('../app');
const db = require('../config/database');
const {
  TEST_ADMIN_EMAIL, TEST_ADMIN_PASSWORD, TEST_RECEPTION_EMAIL, TEST_RECEPTION_PASSWORD, loginAs,
} = require('./helpers/config');

let adminToken;
let receptionToken;
const phone = `+2136${String(Date.now()).slice(-8)}`;

const auth = (req, token = adminToken) => req.set('Authorization', `Bearer ${token}`);

async function newPatient(name, number = phone) {
  const res = await auth(request(app).post('/api/v1/patients')).send({
    full_name: name, date_of_birth: '2010-02-02', gender: 'patient.gender.male', phone: number,
  });
  expect(res.statusCode).toBe(201);
  return res.body;
}

async function newInvoice(patientId, amount) {
  const res = await auth(request(app).post('/api/v1/invoices')).send({
    patient_id: patientId,
    issue_date: new Date().toISOString(),
    line_items: [{ description: 'Safety test line', quantity: 1, unit_price_dzd: amount }],
  });
  expect(res.statusCode).toBe(201);
  return res.body;
}

const pay = (invoiceId, amount, token = adminToken) => auth(request(app).post('/api/v1/payments'), token).send({
  invoice_id: invoiceId,
  amount_dzd: amount,
  payment_method_key: 'pay.method.cash',
  payment_date: new Date().toISOString(),
});

const invoiceById = async (id) => (await auth(request(app).get(`/api/v1/invoices/${id}`))).body;

beforeAll(async () => {
  await sql`SELECT 1`.execute(db);
  adminToken = await loginAs(app, TEST_ADMIN_EMAIL, TEST_ADMIN_PASSWORD);
  receptionToken = await loginAs(app, TEST_RECEPTION_EMAIL, TEST_RECEPTION_PASSWORD);
});

describe('patients sharing a phone', () => {
  it('registers two patients on one number and lists both as matches', async () => {
    const first = await newPatient('Sibling One');
    const second = await newPatient('Sibling Two');
    expect(first.id).not.toBe(second.id);
    const res = await auth(request(app).get('/api/v1/patients/phone-matches').query({ phone }));
    expect(res.statusCode).toBe(200);
    expect(res.body.map((p) => p.full_name)).toEqual(expect.arrayContaining(['Sibling One', 'Sibling Two']));
  });
});

describe('prescription lines', () => {
  let patientId;
  let rx;

  beforeAll(async () => {
    patientId = (await newPatient('Rx Patient', `+2137${String(Date.now()).slice(-8)}`)).id;
  });

  it('rejects an unreadable duration instead of inventing one', async () => {
    const res = await auth(request(app).post('/api/v1/prescriptions')).send({
      patient_id: patientId,
      items: [{ medication_name: 'Amoxicillin', dosage: '1g', duration_days: '7 days' }],
    });
    expect(res.statusCode).toBe(400);
    expect(res.body.error).toBe('prescription.error.invalid_duration');
  });

  it('replaces the lines on update and keeps their order', async () => {
    const created = await auth(request(app).post('/api/v1/prescriptions')).send({
      patient_id: patientId,
      items: [{ medication_name: 'Amoxicillin', dosage: '1g', duration_days: 5 }],
    });
    expect(created.statusCode).toBe(201);
    rx = created.body;

    const updated = await auth(request(app).patch(`/api/v1/prescriptions/${rx.id}`)).send({
      items: [
        { medication_name: 'Ibuprofen', dosage: '400mg', duration_days: 3 },
        { medication_name: 'Chlorhexidine', dosage: '15ml', duration_days: 10 },
      ],
    });
    expect(updated.statusCode).toBe(200);
    expect(updated.body.medication_name).toBe('Ibuprofen');

    const read = await auth(request(app).get(`/api/v1/prescriptions/${rx.id}`));
    expect(read.body.items.map((i) => i.medication_name)).toEqual(['Ibuprofen', 'Chlorhexidine']);
  });

  it('leaves the lines alone when only the status changes', async () => {
    const res = await auth(request(app).patch(`/api/v1/prescriptions/${rx.id}`))
      .send({ status_key: 'prescription.status.completed' });
    expect(res.body.items).toHaveLength(2);
  });
});

describe('ledger rules', () => {
  let patientId;

  beforeAll(async () => {
    patientId = (await newPatient('Ledger Patient', `+2135${String(Date.now()).slice(-8)}`)).id;
  });

  it('limits refunds cumulatively and lowers the money held', async () => {
    const invoice = await newInvoice(patientId, 5000);
    expect((await pay(invoice.id, 3000)).statusCode).toBe(201);
    const note = (amount) => auth(request(app).post('/api/v1/credit-notes'))
      .send({ invoice_id: invoice.id, amount_dzd: amount, reason: 'refund' });
    expect((await note(2000)).statusCode).toBe(201);
    const second = await note(2000);
    expect(second.statusCode).toBe(400);
    expect(second.body.error).toBe('credit_note.error.exceeds_paid_amount');
    const after = await invoiceById(invoice.id);
    expect(Number(after.paid_amount_dzd)).toBe(1000);
    expect(Number(after.balance_dzd)).toBe(4000);
    expect(after.payment_status_key).toBe('invoice.status.partial');
  });

  it('applies a reduction to the amount owed', async () => {
    const invoice = await newInvoice(patientId, 4000);
    await pay(invoice.id, 3000);
    const tooMuch = await auth(request(app).post('/api/v1/credit-notes'))
      .send({ invoice_id: invoice.id, amount_dzd: 1500, reason: 'x', kind: 'reduction' });
    expect(tooMuch.body.error).toBe('credit_note.error.exceeds_balance');
    const ok = await auth(request(app).post('/api/v1/credit-notes'))
      .send({ invoice_id: invoice.id, amount_dzd: 1000, reason: 'goodwill', kind: 'reduction' });
    expect(ok.statusCode).toBe(201);
    const after = await invoiceById(invoice.id);
    expect(Number(after.balance_dzd)).toBe(0);
    expect(after.payment_status_key).toBe('invoice.status.paid');
  });

  it('keeps credit notes admin only', async () => {
    const invoice = await newInvoice(patientId, 1000);
    await pay(invoice.id, 500);
    const res = await auth(request(app).post('/api/v1/credit-notes'), receptionToken)
      .send({ invoice_id: invoice.id, amount_dzd: 100, reason: 'x' });
    expect(res.statusCode).toBe(403);
  });

  it('takes no payment on a cancelled invoice and never revives it', async () => {
    const invoice = await newInvoice(patientId, 2000);
    const cancel = await auth(request(app).patch(`/api/v1/invoices/${invoice.id}/status`))
      .send({ payment_status_key: 'invoice.status.cancelled' });
    expect(cancel.statusCode).toBe(200);
    const res = await pay(invoice.id, 100);
    expect(res.statusCode).toBe(400);
    expect(res.body.error).toBe('payment.error.invoice_cancelled');
    expect((await invoiceById(invoice.id)).payment_status_key).toBe('invoice.status.cancelled');
  });

  it('refuses to cancel an invoice that holds money, or to set a computed status', async () => {
    const invoice = await newInvoice(patientId, 2000);
    await pay(invoice.id, 100);
    const cancel = await auth(request(app).patch(`/api/v1/invoices/${invoice.id}/status`))
      .send({ payment_status_key: 'invoice.status.cancelled' });
    expect(cancel.body.error).toBe('invoice.error.has_money');
    const forced = await auth(request(app).patch(`/api/v1/invoices/${invoice.id}/status`))
      .send({ payment_status_key: 'invoice.status.paid' });
    expect(forced.body.error).toBe('invoice.error.status_computed');
  });
});
