const crypto = require('node:crypto');
const jwt = require('jsonwebtoken');
const { primaryRoleKey } = require('./roleUtil');

/** Changes whenever the password does, so a password change or reset revokes saved sign-ins. */
function passwordVersion(passwordHash) {
  return crypto.createHmac('sha256', process.env.JWT_REFRESH_SECRET)
    .update(String(passwordHash)).digest('hex').slice(0, 32);
}

function sessionTokens(user) {
  const accessToken = jwt.sign(
    {
      jti: crypto.randomUUID(),
      id: user.id,
      email: user.email,
      role_key: primaryRoleKey(user.role_keys),
      role_keys: user.role_keys,
      tenant_id: user.tenant_id,
    },
    process.env.JWT_SECRET,
    { expiresIn: process.env.JWT_EXPIRES_IN || '24h' }
  );
  const refreshToken = jwt.sign(
    { jti: crypto.randomUUID(), id: user.id, email: user.email, tenant_id: user.tenant_id },
    process.env.JWT_REFRESH_SECRET,
    { expiresIn: process.env.JWT_REFRESH_EXPIRES_IN || '7d' }
  );
  return { accessToken, refreshToken };
}

/** Long-lived, single-use token a client keeps for a saved login instead of the password. */
function deviceToken(user) {
  return jwt.sign(
    {
      jti: crypto.randomUUID(), typ: 'device', id: user.id, email: user.email,
      tenant_id: user.tenant_id, pv: passwordVersion(user.password_hash),
    },
    process.env.JWT_REFRESH_SECRET,
    { expiresIn: process.env.JWT_DEVICE_EXPIRES_IN || '180d' }
  );
}

module.exports = { sessionTokens, deviceToken, passwordVersion };
