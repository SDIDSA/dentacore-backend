const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '../../.env') });
const request = require('supertest');
const app = require('../app');
const db = require('../config/database');
const {
  TEST_ADMIN_EMAIL, TEST_ADMIN_PASSWORD, TEST_DENTIST_EMAIL, TEST_DENTIST_PASSWORD,
  TEST_RECEPTION_EMAIL, TEST_RECEPTION_PASSWORD, loginAs,
} = require('./helpers/config');

const FIELDS = ['full_name', 'id', 'role_id', 'role_ids', 'role_key', 'role_keys', 'status_key'];
const tokens = {};
let dentist;
let receptionist;

const get = (url, role) => request(app).get(url).set('Authorization', `Bearer ${tokens[role]}`);
const user = (email) => db.selectFrom('users').select(['id', 'tenant_id', 'full_name'])
  .where('email', '=', email).executeTakeFirstOrThrow();

beforeAll(async () => {
  tokens.admin = await loginAs(app, TEST_ADMIN_EMAIL, TEST_ADMIN_PASSWORD);
  tokens.dentist = await loginAs(app, TEST_DENTIST_EMAIL, TEST_DENTIST_PASSWORD);
  tokens.reception = await loginAs(app, TEST_RECEPTION_EMAIL, TEST_RECEPTION_PASSWORD);
  dentist = await user(TEST_DENTIST_EMAIL);
  receptionist = await user(TEST_RECEPTION_EMAIL);
});

describe.each(['reception', 'dentist'])('the dentist list for %s', (role) => {
  it('names the clinic dentists, so a booking can be made', async () => {
    const list = await get('/api/v1/users', role);
    expect(list.statusCode).toBe(200);
    expect(list.body).toContain(dentist.id);
    expect(list.body).not.toContain(receptionist.id);

    const batch = await get(`/api/v1/users/batch?ids=${list.body.join(',')}`, role);
    expect(batch.statusCode).toBe(200);
    expect(batch.body).toHaveLength(list.body.length);
    for (const entry of batch.body) {
      expect(entry.role_keys).toContain('auth.role.dentist');
      expect(Object.keys(entry).sort()).toEqual(FIELDS);
    }
    expect(batch.body.find((e) => e.id === dentist.id).full_name).toBe(dentist.full_name);
  });

  it('gives nothing about other staff, however it is asked', async () => {
    const batch = await get(`/api/v1/users/batch?ids=${receptionist.id}`, role);
    expect(batch.body).toEqual([]);
    const filtered = await get('/api/v1/users?role=auth.role.receptionist', role);
    expect(filtered.body).not.toContain(receptionist.id);
    // an e-mail address cannot be probed through the search filter
    const probe = await get(`/api/v1/users?search=${encodeURIComponent(TEST_DENTIST_EMAIL)}`, role);
    expect(probe.body).toEqual([]);
  });

  it.each(['/api/v1/users/search?search=a', '/api/v1/users/meta/roles', 'one'])(
    'keeps %s for admins',
    async (url) => {
      const res = await get(url === 'one' ? `/api/v1/users/${dentist.id}` : url, role);
      expect(res.statusCode).toBe(403);
    },
  );

  it('cannot change accounts', async () => {
    const res = await request(app).patch(`/api/v1/users/${dentist.id}`)
      .set('Authorization', `Bearer ${tokens[role]}`).send({ full_name: 'Changed' });
    expect(res.statusCode).toBe(403);
  });
});

describe('the staff list for an admin', () => {
  it('is still complete', async () => {
    const list = await get('/api/v1/users', 'admin');
    expect(list.body).toEqual(expect.arrayContaining([dentist.id, receptionist.id]));
    const batch = await get(`/api/v1/users/batch?ids=${receptionist.id}`, 'admin');
    expect(batch.body[0].email).toBe(TEST_RECEPTION_EMAIL);
  });
});
