// Runs the Jest suite against a throwaway database without letting anything from
// the developer .env take effect (it holds real media and mail accounts).
// Used by deploy-server.ps1; usage: node scripts/test-isolated.js <db port>
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const dotenv = require('dotenv');

const root = path.resolve(__dirname, '..');
const port = process.argv[2];
if (!/^\d+$/.test(port || '')) {
  console.error('usage: node scripts/test-isolated.js <db port>');
  process.exit(2);
}

const env = { ...process.env };
// dotenv never overrides a variable that exists, even an empty one
const envFile = path.join(root, '.env');
if (fs.existsSync(envFile)) {
  for (const key of Object.keys(dotenv.parse(fs.readFileSync(envFile)))) env[key] = '';
}
for (const key of Object.keys(env)) {
  if (/^(TEST_|SMTP_|CLOUDINARY_|DB_|JWT_)/.test(key)) env[key] = '';
}

Object.assign(env, {
  NODE_ENV: 'test',
  PORT: '4000',
  DB_HOST: '127.0.0.1',
  DB_PORT: port,
  DB_NAME: 'dentacore_test',
  DB_USER: 'dentacore',
  DB_PASSWORD: 'dentacore_test',
  DB_SSL: 'false',
  JWT_SECRET: 'test-jwt-secret',
  JWT_REFRESH_SECRET: 'test-jwt-refresh-secret',
  JWT_EXPIRES_IN: '24h',
  JWT_REFRESH_EXPIRES_IN: '7d',
  CLOUDINARY_CLOUD_NAME: 'test',
  CLOUDINARY_API_KEY: 'test',
  CLOUDINARY_API_SECRET: 'test',
  MAX_FILE_SIZE: '20971520',
  LOG_LEVEL: 'info',
  LOG_FILE: 'false',
  REMINDER_INTERVAL_MS: '900000',
  CORS_ORIGIN: 'http://localhost:4000',
});

const run = spawnSync(
  process.execPath,
  ['--experimental-vm-modules', path.join('node_modules', 'jest', 'bin', 'jest.js'),
    '--forceExit', '--detectOpenHandles', '--silent'],
  { cwd: root, env, stdio: 'inherit' },
);
process.exit(run.status === null ? 1 : run.status);
