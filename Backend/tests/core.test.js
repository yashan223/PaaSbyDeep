import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import crypto from 'node:crypto';
import express from 'express';
import { classifyProject, detectProjectFromDir } from '../src/services/projectDetector.js';
import webhookRouter from '../src/routes/webhook.js';
import {
  sanitizeRepoUrl,
  sanitizeSubdirPath,
  sanitizeShellHook,
  sanitizeAgentUrl,
} from '../src/utils/sanitize.js';
import {
  isValidCronExpression,
  normalizeCronExpression,
  matchesCronDate,
  getNextCronRun,
} from '../src/utils/cron.js';
import { generateNginxConfig } from '../src/services/domainManager.js';
import { isValidBucketName, sanitizeObjectKey, generateMinioPresignedUrl } from '../src/services/minioS3.js';
import { createWorkerAgentApp } from '../src/worker/agentServer.js';

test('projectDetector detects pnpm, yarn, bun, Django Gunicorn, Java, Rust, Ruby, PHP, .NET, Compose, and monorepos', () => {
  const pnpmRes = classifyProject({
    files: ['package.json', 'pnpm-lock.yaml'],
    packageJson: { name: 'api', scripts: { start: 'node server.js' } },
  });
  assert.equal(pnpmRes.projectType, 'nodejs');
  assert.match(pnpmRes.dockerfileContent, /pnpm install --prod/);

  const bunRes = classifyProject({
    files: ['package.json', 'bun.lockb'],
    packageJson: { name: 'bun-app', dependencies: { next: '14.0.0' } },
  });
  assert.equal(bunRes.projectType, 'nextjs');
  assert.match(bunRes.dockerfileContent, /oven\/bun:1-alpine/);

  const djangoRes = classifyProject({
    files: ['requirements.txt', 'manage.py'],
    requirementsTxt: 'Django==5.0\npsycopg2-binary\n',
    wsgiModule: 'core.wsgi',
  });
  assert.equal(djangoRes.projectType, 'python');
  assert.match(djangoRes.dockerfileContent, /gunicorn core\.wsgi:application/);

  const mavenRes = classifyProject({ files: ['pom.xml'] });
  assert.equal(mavenRes.projectType, 'java');
  assert.match(mavenRes.dockerfileContent, /mvn -B -DskipTests package/);

  const rustRes = classifyProject({ files: ['Cargo.toml'] });
  assert.equal(rustRes.projectType, 'rust');
  assert.match(rustRes.dockerfileContent, /cargo build --release/);

  const dotnetRes = classifyProject({ files: ['WebApi.csproj'] });
  assert.equal(dotnetRes.projectType, 'dotnet');
  assert.match(dotnetRes.dockerfileContent, /dotnet publish -c Release/);

  const phpRes = classifyProject({ files: ['composer.json', 'public'], composerJson: '{"require":{"laravel/framework":"^11.0"}}' });
  assert.equal(phpRes.projectType, 'php');
  assert.equal(phpRes.label, 'PHP (Laravel)');

  const rubyRes = classifyProject({ files: ['Gemfile', 'config.ru'], gemfile: "gem 'rails'" });
  assert.equal(rubyRes.projectType, 'ruby');

  const composeRes = classifyProject({ files: ['docker-compose.yml'] });
  assert.equal(composeRes.projectType, 'compose');
  assert.equal(composeRes.hasCompose, true);

  // Monorepo root directory inspection
  const tmpRoot = mkdtempSync(join(tmpdir(), 'paas-mono-'));
  try {
    mkdirSync(join(tmpRoot, 'apps', 'backend'), { recursive: true });
    writeFileSync(join(tmpRoot, 'apps', 'backend', 'go.mod'), 'module example.com/api\n');
    const detected = detectProjectFromDir(tmpRoot, 'Dockerfile', 'apps/backend');
    assert.equal(detected.projectType, 'go');
    assert.ok(detected.buildContextPath.endsWith(join('apps', 'backend')));
    assert.throws(() => detectProjectFromDir(tmpRoot, 'Dockerfile', '../outside'), /Invalid root directory/);
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('sanitize and cron helpers enforce safe inputs and schedule evaluation', () => {
  assert.equal(sanitizeRepoUrl('https://github.com/org/app'), 'https://github.com/org/app');
  assert.equal(sanitizeRepoUrl('https://gitlab.com/org/app'), 'https://gitlab.com/org/app');
  assert.equal(sanitizeRepoUrl('https://bitbucket.org/org/app'), 'https://bitbucket.org/org/app');
  assert.equal(sanitizeRepoUrl('https://evil.com/org/app'), null);

  assert.equal(sanitizeSubdirPath('./apps/api/'), 'apps/api');
  assert.equal(sanitizeSubdirPath('../../etc'), null);
  assert.equal(sanitizeSubdirPath('/etc'), null);

  assert.equal(sanitizeShellHook('npx prisma migrate deploy'), 'npx prisma migrate deploy');
  assert.equal(sanitizeShellHook("cmd\nrm -rf /"), null);

  assert.equal(sanitizeAgentUrl('http://203.0.113.10:4001/'), 'http://203.0.113.10:4001');
  assert.equal(sanitizeAgentUrl('ftp://bad.host'), null);

  assert.equal(normalizeCronExpression('@daily'), '0 2 * * *');
  assert.equal(isValidCronExpression('*/5 * * * *'), true);
  assert.equal(isValidCronExpression('99 * * * *'), false);

  const utcDate = new Date(Date.UTC(2026, 10, 28, 2, 0, 0));
  assert.equal(matchesCronDate('0 2 * * *', utcDate), true);
  assert.equal(matchesCronDate('5 2 * * *', utcDate), false);
  const nextRun = getNextCronRun('0 * * * *', utcDate);
  assert.ok(nextRun instanceof Date && nextRun.getUTCMinutes() === 0);
});

test('domainManager generates Nginx load-balancing upstream block for replicas and S3 presign signs valid URL', () => {
  const cfgSingle = generateNginxConfig({ domain: 'app.example.com', port: 3000, appName: 'demo' });
  assert.match(cfgSingle, /proxy_pass http:\/\/127\.0\.0\.1:3000;/);
  assert.doesNotMatch(cfgSingle, /upstream /);

  const cfgMulti = generateNginxConfig({
    domain: 'app.example.com',
    upstreamPorts: [41001, 41002],
    appName: 'demo',
  });
  assert.match(cfgMulti, /upstream paasbydeeep_app_example_com/);
  assert.match(cfgMulti, /least_conn;/);
  assert.match(cfgMulti, /server 127\.0\.0\.1:41001;/);
  assert.match(cfgMulti, /server 127\.0\.0\.1:41002;/);

  assert.equal(isValidBucketName('my-assets-01'), true);
  assert.equal(isValidBucketName('MyBucket'), false);
  assert.equal(sanitizeObjectKey('../etc/passwd'), '');
  assert.equal(sanitizeObjectKey('uploads/logo.png'), 'uploads/logo.png');

  const presigned = generateMinioPresignedUrl({
    endpoint: 'https://s3.example.com',
    accessKey: 'paasadmin',
    secretKey: 'supersecret123',
    bucketName: 'my-assets-01',
    key: 'folder/test file.png',
    expiresInSeconds: 600,
  });
  assert.match(presigned.url, /^https:\/\/s3\.example\.com\/my-assets-01\/folder\/test%20file\.png\?/);
  assert.match(presigned.url, /X-Amz-Algorithm=AWS4-HMAC-SHA256/);
  assert.match(presigned.url, /X-Amz-Signature=[a-f0-9]{64}/);
});

test('worker agent server enforces Bearer token authentication and serves health checks', async () => {
  const token = 'test-worker-token-0123456789abcdef';
  const app = createWorkerAgentApp(token);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;

  try {
    const pingRes = await fetch(`${base}/agent/ping`);
    assert.equal(pingRes.status, 200);
    const pingJson = await pingRes.json();
    assert.equal(pingJson.ok, true);

    const unauthRes = await fetch(`${base}/agent/health`);
    assert.equal(unauthRes.status, 401);

    const wrongRes = await fetch(`${base}/agent/health`, {
      headers: { Authorization: 'Bearer wrong-token' },
    });
    assert.equal(wrongRes.status, 401);

    const okRes = await fetch(`${base}/agent/health`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(okRes.status, 200);
    const okJson = await okRes.json();
    assert.equal(okJson.ok, true);
    assert.ok(okJson.metrics);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('multi-provider webhook endpoints reject invalid secrets for GitHub, GitLab, and Bitbucket', async () => {
  const prevSecret = process.env.WEBHOOK_SECRET;
  process.env.WEBHOOK_SECRET = 'super-secret-webhook-value-123456';

  const app = express();
  app.use(express.json({ verify: (req, _res, buf) => { req.rawBody = buf; } }));
  app.use('/api/webhook', webhookRouter);

  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}/api/webhook`;

  try {
    // GitHub invalid HMAC -> 401
    const ghBad = await fetch(`${base}/github/1`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-hub-signature-256': 'sha256=deadbeef' },
      body: JSON.stringify({ ref: 'refs/heads/main' }),
    });
    assert.equal(ghBad.status, 401);

    // GitLab wrong token -> 401
    const glBad = await fetch(`${base}/gitlab/1`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-gitlab-token': 'wrong-token' },
      body: JSON.stringify({ ref: 'refs/heads/main' }),
    });
    assert.equal(glBad.status, 401);

    // Bitbucket wrong token -> 401
    const bbBad = await fetch(`${base}/bitbucket/1?token=wrong`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ push: { changes: [] } }),
    });
    assert.equal(bbBad.status, 401);

    // Valid HMAC generation helper sanity
    const payload = JSON.stringify({ zen: 'keep it simple' });
    const sig = 'sha256=' + crypto.createHmac('sha256', process.env.WEBHOOK_SECRET).update(payload).digest('hex');
    assert.match(sig, /^sha256=[a-f0-9]{64}$/);
  } finally {
    process.env.WEBHOOK_SECRET = prevSecret;
    await new Promise((resolve) => server.close(resolve));
  }
});
