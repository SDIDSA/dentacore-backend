// The server zip is copied around and kept on disk: nothing from the developer's .env may be in it.
// Runs package-backend.ps1 on a throwaway copy of the backend with a made-up .env.
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const onWindows = process.platform === 'win32' ? describe : describe.skip;

const SECRETS = {
  CLOUDINARY_CLOUD_NAME: 'leak-check-cloud-name',
  CLOUDINARY_API_KEY: 'leak-check-api-key-000000',
  CLOUDINARY_API_SECRET: 'leak-check-api-secret-000000',
  JWT_SECRET: 'leak-check-jwt-secret-000000',
  SMTP_PASS: 'leak-check-smtp-password-000000',
};

const powershell = (args, cwd) => execFileSync(
  'powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', ...args],
  { cwd, encoding: 'utf8', stdio: 'pipe' });

const filesUnder = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
  const full = path.join(dir, entry.name);
  return entry.isDirectory() ? filesUnder(full) : [full];
});

onWindows('server package', () => {
  let work;
  let unpacked;

  beforeAll(() => {
    work = fs.mkdtempSync(path.join(os.tmpdir(), 'sera-pkg-test-'));
    const copy = path.join(work, 'backend');
    fs.mkdirSync(copy);
    for (const name of ['server.js', 'package.json', 'package-lock.json', 'db.sql', 'seed-prod.sql',
      'seed.sql', 'prod.ps1', 'prod.sh', 'README-HOSTED.txt', '.env.example', 'package-backend.ps1',
      'brand-site.ps1', 'src', 'public', 'scripts', 'deploy', 'docs']) {
      fs.cpSync(path.join(ROOT, name), path.join(copy, name), { recursive: true });
    }
    fs.writeFileSync(path.join(copy, '.env'),
      Object.entries(SECRETS).map(([key, value]) => `${key}=${value}`).join('\n'));

    const out = path.join(work, 'out');
    powershell(['-File', path.join(copy, 'package-backend.ps1'), '-Version', '0.0.0-test', '-OutDir', out], copy);
    unpacked = path.join(work, 'unpacked');
    powershell(['-Command', `Expand-Archive -LiteralPath '${path.join(out, 'sera-backend-0.0.0-test.zip')}' `
      + `-DestinationPath '${unpacked}'`], work);
  }, 180000);

  afterAll(() => {
    if (work) fs.rmSync(work, { recursive: true, force: true });
  });

  it('holds nothing from the developer .env', () => {
    const leaks = filesUnder(unpacked).flatMap((file) => {
      const content = fs.readFileSync(file);
      return Object.keys(SECRETS)
        .filter((key) => content.includes(SECRETS[key]))
        .map((key) => `${path.relative(unpacked, file)}: ${key}`);
    });
    expect(leaks).toEqual([]);
    expect(filesUnder(unpacked).map((file) => path.basename(file))).not.toContain('.env');
  });

  it('ships the tracked .env.example as it is, placeholders included', () => {
    const lines = (file) => fs.readFileSync(file, 'utf8').split(/\r?\n/);
    const shipped = lines(path.join(unpacked, 'sera-backend', '.env.example'));
    expect(shipped).toEqual(lines(path.join(ROOT, '.env.example')));
    expect(shipped).toContain('CLOUDINARY_API_SECRET=change_me');
  });
});
