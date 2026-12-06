const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '../../.env') });
const request = require('supertest');
const { sql } = require('kysely');
const app = require('../app');
const db = require('../config/database');
const {
  TEST_ADMIN_EMAIL, TEST_ADMIN_PASSWORD, TEST_DENTIST_EMAIL, TEST_DENTIST_PASSWORD,
  TEST_RECEPTION_EMAIL, TEST_RECEPTION_PASSWORD, loginAs,
} = require('./helpers/config');

const stamp = String(Date.now()).slice(-7);
let admin;
let dentist;
let reception;
let patientId;
let dentistId;
let tenantId;
let day = 0;

const as = (token, req) => req.set('Authorization', `Bearer ${token}`);
const post = (url, body, token = reception) => as(token, request(app).post(url)).send(body);
const patch = (url, body, token = reception) => as(token, request(app).patch(url)).send(body);

/** A fresh far-future day per case, clear of seeded appointments. */
const nextDay = () => {
  day += 1;
  return (time) => new Date(Date.UTC(2033, 2, day, ...time)).toISOString();
};
const book = (date, extra = {}, token = reception) => post('/api/v1/appointments', {
  patient_id: patientId, dentist_id: dentistId, appointment_date: date, duration_minutes: 30, ...extra,
}, token);

beforeAll(async () => {
  await sql`SELECT 1`.execute(db);
  admin = await loginAs(app, TEST_ADMIN_EMAIL, TEST_ADMIN_PASSWORD);
  dentist = await loginAs(app, TEST_DENTIST_EMAIL, TEST_DENTIST_PASSWORD);
  reception = await loginAs(app, TEST_RECEPTION_EMAIL, TEST_RECEPTION_PASSWORD);
  const user = await db.selectFrom('users').select(['id', 'tenant_id'])
    .where('email', '=', TEST_DENTIST_EMAIL).executeTakeFirstOrThrow();
  dentistId = user.id;
  tenantId = user.tenant_id;
  const patient = await post('/api/v1/patients', {
    full_name: `Overlap Case ${stamp}`, date_of_birth: '1988-05-05', gender: 'patient.gender.female',
    phone: `+21366${stamp}`,
  });
  expect(patient.statusCode).toBe(201);
  patientId = patient.body.id;
});

describe('booking into a busy slot', () => {
  it('is refused with the clashing bookings named', async () => {
    const at = nextDay();
    const first = await book(at([9, 0]));
    expect(first.statusCode).toBe(201);
    const clash = await book(at([9, 15]));
    expect(clash.statusCode).toBe(409);
    expect(clash.body.error).toBe('appointment.error.overlap');
    expect(clash.body.conflicts).toEqual([{
      id: first.body.id,
      patient_name: `Overlap Case ${stamp}`,
      appointment_date: first.body.appointment_date,
      duration_minutes: 30,
    }]);
  });

  it('is accepted when staff of any role confirm it, and the audit entry says so', async () => {
    const at = nextDay();
    const first = await book(at([9, 0]));
    for (const [token, minute] of [[reception, 5], [dentist, 10], [admin, 15]]) {
      const forced = await book(at([9, minute]), { allow_overlap: true }, token);
      expect(forced.statusCode).toBe(201);
      const entry = await db.selectFrom('audit_logs').select('new_values')
        .where('entity_id', '=', forced.body.id).where('action', '=', 'CREATE').executeTakeFirstOrThrow();
      expect(JSON.stringify(entry.new_values)).toContain(first.body.id);
    }
  });

  it('may be confirmed even for the very same start time', async () => {
    const at = nextDay();
    await book(at([9, 0]));
    expect((await book(at([9, 0]))).statusCode).toBe(409);
    expect((await book(at([9, 0]), { allow_overlap: true })).statusCode).toBe(201);
  });

  it('lets only one of two simultaneous unconfirmed bookings through', async () => {
    const at = nextDay();
    const answers = await Promise.all([book(at([9, 0])), book(at([9, 0])), book(at([9, 10]))]);
    expect(answers.map((a) => a.statusCode).sort()).toEqual([201, 409, 409]);
  });

  it('does not block later edits of a deliberately double-booked appointment', async () => {
    const at = nextDay();
    await book(at([9, 0]));
    const second = await book(at([9, 10]), { allow_overlap: true });
    const url = `/api/v1/appointments/${second.body.id}`;
    // clients resend every field, unchanged
    const noted = await patch(url, {
      dentist_id: dentistId, appointment_date: at([9, 10]), duration_minutes: 30, notes: 'brings x-rays',
    });
    expect(noted.statusCode).toBe(200);
    expect((await patch(url, { status_key: 'appt.status.confirmed' })).statusCode).toBe(200);
    expect((await patch(`${url}/status`, { status_key: 'appt.status.in_progress' })).statusCode).toBe(200);
    expect((await patch(url, { status_key: 'appt.status.cancelled' })).statusCode).toBe(200);
  });

  it('is checked again when the time or length really changes', async () => {
    const at = nextDay();
    const first = await book(at([9, 0]));
    const later = await book(at([11, 0]));
    const url = `/api/v1/appointments/${later.body.id}`;
    const moved = await patch(url, { appointment_date: at([9, 15]) });
    expect(moved.statusCode).toBe(409);
    expect(moved.body.conflicts.map((c) => c.id)).toEqual([first.body.id]);
    expect((await patch(url, { appointment_date: at([8, 0]), duration_minutes: 90 })).statusCode).toBe(409);
    expect((await patch(url, { appointment_date: at([9, 15]), allow_overlap: true })).statusCode).toBe(200);
  });

  it.each([
    ['appt.status.cancelled', ''],
    ['appt.status.no_show', ''],
    ['appt.status.cancelled', '/status'],
    ['appt.status.no_show', '/status'],
  ])('is checked when a %s booking is revived through PATCH %s', async (gone, suffix) => {
    const at = nextDay();
    const old = await book(at([9, 0]));
    const url = `/api/v1/appointments/${old.body.id}`;
    expect((await patch(`${url}/status`, { status_key: gone })).statusCode).toBe(200);
    expect((await book(at([9, 0]))).statusCode).toBe(201);
    const revive = await patch(`${url}${suffix}`, { status_key: 'appt.status.scheduled' });
    expect(revive.statusCode).toBe(409);
    expect(revive.body.conflicts).toHaveLength(1);
    const forced = await patch(`${url}${suffix}`, { status_key: 'appt.status.scheduled', allow_overlap: true });
    expect(forced.statusCode).toBe(200);
  });
});

describe('approving a web booking into a busy slot', () => {
  it('is refused with the clash named, and goes through once confirmed', async () => {
    const at = nextDay();
    const first = await book(at([9, 0]));
    const staged = await db.insertInto('web_bookings').values({
      tenant_id: tenantId,
      full_name: `Web Guest ${stamp}`,
      phone: `+21377${stamp}`,
      dentist_id: dentistId,
      appointment_date: at([9, 0]),
      duration_minutes: 30,
    }).returning('id').executeTakeFirstOrThrow();
    const url = `/api/v1/web-bookings/${staged.id}/approve`;

    const refused = await post(url, {});
    expect(refused.statusCode).toBe(409);
    expect(refused.body.error).toBe('appointment.error.overlap');
    expect(refused.body.conflicts.map((c) => c.id)).toEqual([first.body.id]);
    // nothing was half done
    const made = await db.selectFrom('patients').select('id').where('phone', '=', `+21377${stamp}`).execute();
    expect(made).toHaveLength(0);

    const forced = await post(url, { allow_overlap: true });
    expect(forced.statusCode).toBe(200);
    expect(forced.body.booking.status_key).toBe('web_booking.status.approved');
  });
});
