const crypto = require('node:crypto');
const express = require('express');
const rateLimit = require('express-rate-limit');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { body, validationResult } = require('express-validator');
const db = require('../config/database');
const { sql } = require('kysely');
const { authenticate } = require('../middleware/auth');
const logger = require('../config/logger');
const { sessionTokens, deviceToken, passwordVersion } = require('../utils/tokens');
const { primaryRoleKey } = require('../utils/roleUtil');
const { EMAIL_NORMALIZE } = require('../utils/email');

const router = express.Router();

const loginLimiter = rateLimit({
  windowMs: 5 * 60 * 1000,
  max: 20,
  message: { error: 'auth.error.too_many_attempts' },
  standardHeaders: true,
  legacyHeaders: false,
  skip: () => process.env.NODE_ENV === 'test',
});

const error = (res, code, err) => {
  return res.status(code).json({ error: err })
}

function sessionBody(user, tokens) {
  return {
    ...tokens,
    id: user.id,
    fullName: user.full_name,
    roleKey: primaryRoleKey(user.role_keys),
    roleKeys: user.role_keys,
    tenantId: user.tenant_id,
  };
}

/** Verifies a device token and returns its claims, or null when unusable. */
function readDeviceToken(token) {
  try {
    const claims = jwt.verify(token, process.env.JWT_REFRESH_SECRET);
    return claims.typ === 'device' ? claims : null;
  } catch {
    return null;
  }
}

/** Marks a token used; false when it already was. */
async function consume(claims) {
  return db.transaction().execute(async (trx) => {
    await sql`SELECT pg_advisory_xact_lock(hashtext(${claims.jti}))`.execute(trx);
    const used = await trx.selectFrom('token_blacklist').select('id')
      .where('jti', '=', claims.jti).executeTakeFirst();
    if (used) return false;
    await trx.insertInto('token_blacklist').values({
      jti: claims.jti, token_type: 'refresh', user_id: claims.id, tenant_id: claims.tenant_id,
      expires_at: new Date(claims.exp * 1000),
    }).execute();
    return true;
  });
}

// Saved login: exchange the single-use device token for a session and the next device token.
router.post('/device-login', loginLimiter,
  body('device_token').isString().notEmpty(),
  async (req, res, next) => {
    if (!validationResult(req).isEmpty()) {
      return res.status(400).json({ error: 'validation.error' });
    }
    try {
      const claims = readDeviceToken(req.body.device_token);
      if (!claims) return error(res, 401, 'auth.error.saved_login_expired');
      const result = await sql`SELECT * FROM get_user_by_email(${claims.email})`.execute(db);
      const user = result.rows[0];
      if (!user || user.id !== claims.id || claims.pv !== passwordVersion(user.password_hash)) {
        return error(res, 401, 'auth.error.saved_login_expired');
      }
      if (user.status_key !== 'user.status.active') return error(res, 403, 'auth.error.account_inactive');
      if (!(await consume(claims))) return error(res, 401, 'auth.error.saved_login_expired');
      await db.updateTable('users').set({ last_login_at: new Date() }).where('id', '=', user.id).execute();
      res.json({ ...sessionBody(user, sessionTokens(user)), deviceToken: deviceToken(user) });
    } catch (err) {
      next(err);
    }
  }
);

// Forgetting a saved login revokes its token.
router.post('/device-revoke', loginLimiter,
  body('device_token').isString().notEmpty(),
  async (req, res, next) => {
    try {
      const claims = readDeviceToken(req.body.device_token);
      if (claims) await consume(claims);
      res.status(204).end();
    } catch (err) {
      next(err);
    }
  }
);

router.post('/login', loginLimiter,
  body('email').isEmail().normalizeEmail(EMAIL_NORMALIZE),
  body('password').notEmpty(),
  async (req, res, next) => {

    // Validate input first before opening DB connection
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ error: 'validation.error', details: errors.array() });
    }

    try {
      const { email, password } = req.body;

      const result = await sql`SELECT * FROM get_user_by_email(${email})`.execute(db);
      const user = result.rows[0];

      if (!user) {
        return error(res, 401, 'auth.error.invalid_credentials');
      }

      if (user.status_key !== 'user.status.active') {
        return error(res, 403, 'auth.error.account_inactive');
      }

      const isValidPassword = await bcrypt.compare(password, user.password_hash);
      if (!isValidPassword) {
        return error(res, 401, 'auth.error.invalid_credentials');
      }

      const { accessToken, refreshToken } = sessionTokens(user);

      // Blacklist old refresh token on login for rotation security
      const oldRefreshToken = req.headers['x-refresh-token'];
      if (oldRefreshToken) {
        try {
          const oldDecoded = jwt.decode(oldRefreshToken);
          if (oldDecoded?.jti && oldDecoded.exp) {
            const existing = await db
              .selectFrom('token_blacklist')
              .select('id')
              .where('jti', '=', oldDecoded.jti)
              .executeTakeFirst();
            if (!existing) {
              await db.insertInto('token_blacklist').values({
                jti: oldDecoded.jti, token_type: 'refresh',
                user_id: user.id, tenant_id: user.tenant_id,
                expires_at: new Date(oldDecoded.exp * 1000)
              }).execute();
            }
          }
        } catch (err) { console.error('Token blacklist error:', err); }
      }

      const newLoginTime = new Date();

      await db
        .updateTable('users')
        .set({ last_login_at: newLoginTime })
        .where('id', '=', user.id)
        .execute();


      if (req.audit) {
        await req.audit.log({
          action: 'UPDATE',
          entityType: 'users',
          entityId: user.id,
          tenantId: user.tenant_id,
          oldValues: { last_login_at: user.last_login_at },
          newValues: { last_login_at: newLoginTime }
        });
      }

      return res.json({
        ...sessionBody(user, { accessToken, refreshToken }),
        ...(req.body.remember === true ? { deviceToken: deviceToken(user) } : {}),
      });

    } catch (err) {
      next(err);
    }
  }
);

// Validate token
router.get('/validate', authenticate, async (req, res, next) => {
  try {
    const user = await db
      .selectFrom('users')
      .select([
        'users.id',
        'users.full_name',
        'users.status_key',
        'users.tenant_id',
        sql`ARRAY(SELECT rl.role_key FROM user_roles ur JOIN roles rl ON rl.id = ur.role_id WHERE ur.user_id = users.id)`.as('role_keys')
      ])
        .where('users.id', '=', req.user.id)
        .where('users.tenant_id', '=', req.tenantId)
      .executeTakeFirst();

    if (!user) {
      return error(res, 401, 'auth.error.invalid_token');
    }

    if (user.status_key !== 'user.status.active') {
      return error(res, 403, 'auth.error.account_inactive');
    }

    // Return the rotated tokens if issued, otherwise the ones from the request
    const accessToken = res.getHeader('x-access-token') || req.headers.authorization?.split(' ')[1];
    const refreshToken = res.getHeader('x-refresh-token') || req.headers['x-refresh-token'];

    return res.json({
      accessToken,
      refreshToken,
      id: user.id,
      fullName: user.full_name,
      roleKey: primaryRoleKey(user.role_keys),
      roleKeys: user.role_keys,
      tenantId: user.tenant_id
    });
  } catch (e) {
    logger.error('token validation failed', { error: e.message });
    return error(res, 401, 'auth.error.invalid_token');
  }
});

// Self-service password change (any signed-in staff member). The admin-only
// PATCH /users/:id/password is for resetting someone else's password; this one
// requires the caller's current password.
const passwordLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  message: { error: 'auth.error.too_many_attempts' },
  standardHeaders: true,
  legacyHeaders: false,
  skip: () => process.env.NODE_ENV === 'test',
});

router.patch('/password', authenticate, passwordLimiter,
  body('current_password').isString().notEmpty(),
  body('new_password').isString().isLength({ min: 8, max: 128 }),
  async (req, res, next) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ error: 'validation.error', details: errors.array() });
    }
    try {
      const { current_password, new_password } = req.body;
      const user = await db
        .selectFrom('users')
        .select(['id', 'password_hash'])
        .where('id', '=', req.user.id)
        .where('tenant_id', '=', req.tenantId)
        .executeTakeFirst();
      if (!user) return error(res, 404, 'user.error.not_found');

      if (!(await bcrypt.compare(current_password, user.password_hash))) {
        return error(res, 400, 'auth.error.wrong_current_password');
      }
      if (await bcrypt.compare(new_password, user.password_hash)) {
        return error(res, 400, 'auth.error.password_unchanged');
      }

      await db
        .updateTable('users')
        .set({ password_hash: await bcrypt.hash(new_password, 12) })
        .where('id', '=', user.id)
        .execute();

      if (req.audit) {
        await req.audit.log({
          action: 'UPDATE', entityType: 'users', entityId: user.id, tenantId: req.tenantId,
          oldValues: { password_changed: false }, newValues: { password_changed: true },
        }, db);
      }
      res.status(204).end();
    } catch (e) {
      next(e);
    }
  }
);

const verifyLimiter = rateLimit({
  windowMs: 5 * 60 * 1000,
  max: 10,
  keyGenerator: (req) => req.user.id,
  skipSuccessfulRequests: true,
  message: { error: 'auth.error.too_many_attempts' },
  standardHeaders: true,
  legacyHeaders: false,
  skip: () => process.env.NODE_ENV === 'test',
});

// Re-authentication before sensitive screens and after the idle lock. Never answers 401,
// which clients read as "session over".
router.post('/verify-password', authenticate, verifyLimiter,
  body('password').isString().notEmpty(),
  async (req, res, next) => {
    if (!validationResult(req).isEmpty()) {
      return res.status(400).json({ error: 'validation.error' });
    }
    try {
      const user = await db.selectFrom('users').select(['password_hash', 'status_key'])
        .where('id', '=', req.user.id).where('tenant_id', '=', req.tenantId).executeTakeFirst();
      if (!user || user.status_key !== 'user.status.active') {
        return error(res, 403, 'auth.error.account_inactive');
      }
      if (!(await bcrypt.compare(req.body.password, user.password_hash))) {
        return error(res, 400, 'auth.error.wrong_password');
      }
      res.status(204).end();
    } catch (e) {
      next(e);
    }
  }
);

// Logout - revoke tokens
router.post('/logout', authenticate, async (req, res, next) => {
  try {
    const authHeader = req.headers.authorization;
    const refreshToken = req.headers['x-refresh-token'];

    const tokens = [];
    if (authHeader) {
      const accessToken = authHeader.split(' ')[1];
      const decoded = jwt.decode(accessToken);
      if (decoded?.jti && decoded.exp) {
        tokens.push({
          jti: decoded.jti,
          token_type: 'access',
          user_id: req.user.id,
          tenant_id: req.tenantId,
          expires_at: new Date(decoded.exp * 1000)
        });
      }
    }

    if (refreshToken) {
      const decodedRefresh = jwt.decode(refreshToken);
      if (decodedRefresh?.jti && decodedRefresh.exp) {
        tokens.push({
          jti: decodedRefresh.jti,
          token_type: 'refresh',
          user_id: req.user.id,
          tenant_id: req.tenantId,
          expires_at: new Date(decodedRefresh.exp * 1000)
        });
      }
    }

    for (const token of tokens) {
      const existing = await db
        .selectFrom('token_blacklist')
        .select('id')
        .where('jti', '=', token.jti)
        .executeTakeFirst();

      if (!existing) {
        await db
          .insertInto('token_blacklist')
          .values(token)
          .execute();
      }
    }

    res.json({ message: 'auth.logout.success' });
  } catch (e) {
    next(e);
  }
});

module.exports = router;
