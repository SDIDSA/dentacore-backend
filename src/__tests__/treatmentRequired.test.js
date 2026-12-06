// patient_id, dentist_id and treatment_date are NOT NULL columns: leaving one out is the caller's
// mistake and has to be answered as such, not as a server error from the database.
const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '../../.env') });
const request = require('supertest');
const app = require('../app');
const db = require('../config/database');
const { TEST_ADMIN_EMAIL, TEST_ADMIN_PASSWORD, TEST_DENTIST_EMAIL, loginAs } = require('./helpers/config');

let token;
let complete;

const create = (body) => request(app).post('/api/v1/treatments')
  .set('Authorization', `Bearer ${token}`).send(body);

beforeAll(async () => {
  token = await loginAs(app, TEST_ADMIN_EMAIL, TEST_ADMIN_PASSWORD);
  const dentist = await db.selectFrom('users').select(['id', 'tenant_id'])
    .where('email', '=', TEST_DENTIST_EMAIL).executeTakeFirstOrThrow();
  const patient = await db.selectFrom('patients').select('id')
    .where('tenant_id', '=', dentist.tenant_id).limit(1).executeTakeFirstOrThrow();
  complete = {
    patient_id: patient.id,
    dentist_id: dentist.id,
    treatment_date: new Date().toISOString(),
    diagnosis: 'Required fields check',
    treatment_performed: 'None',
    estimated_cost_dzd: 0,
  };
});

afterAll(async () => {
  await db.deleteFrom('treatment_records').where('diagnosis', '=', 'Required fields check').execute();
  await db.destroy();
});

describe('POST /treatments', () => {
  it.each(['patient_id', 'dentist_id', 'treatment_date'])('refuses a record without %s', async (field) => {
    for (const missing of [undefined, null]) {
      const res = await create({ ...complete, [field]: missing });
      expect(res.statusCode).toBe(400);
      expect(res.body.error).toBe('validation.error');
      expect(res.body.details.map((d) => d.path)).toContain(field);
    }
  });

  it('still records a complete one', async () => {
    const res = await create(complete);
    expect(res.statusCode).toBe(201);
    expect(res.body.dentist_id).toBe(complete.dentist_id);
  });
});
