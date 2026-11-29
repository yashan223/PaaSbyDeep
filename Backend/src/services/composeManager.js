import { execFile } from 'node:child_process';
import { existsSync, writeFileSync, rmSync } from 'fs';
import { join } from 'path';
import { docker, demuxDockerLogBuffer, ensureContainerOnSharedNetwork, SHARED_DOCKER_NETWORK } from './docker.js';
import { sanitizeName } from '../utils/sanitize.js';

function spawnCompose(args, { cwd, signal, onLine } = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile(
      'docker',
      ['compose', ...args],
      { cwd, maxBuffer: 8 * 1024 * 1024, signal },
      (err, stdout = '', stderr = '') => {
        if (err) {
          const combined = [stderr, stdout].filter(Boolean).join('\n').trim();
          reject(new Error(combined || err.message));
          return;
        }
        resolve({ stdout, stderr });
      }
    );

    if (onLine) {
      child.stdout?.on('data', (chunk) => onLine(String(chunk)));
      child.stderr?.on('data', (chunk) => onLine(String(chunk)));
    }
  });
}

export async function isDockerComposeAvailable() {
  try {
    await spawnCompose(['version']);
    return true;
  } catch {
    return false;
  }
}

export function getComposeProjectName(app) {
  const safeName = sanitizeName(app.name);
  return `paasbydeeep-cmp-${safeName}`;
}

export function resolveComposeFile(buildPath, composePath = '') {
  const candidates = [
    composePath,
    'docker-compose.yml',
    'docker-compose.yaml',
    'compose.yml',
    'compose.yaml',
  ].filter(Boolean);
  for (const rel of candidates) {
    const full = join(buildPath, rel);
    if (existsSync(full)) return rel;
  }
  return null;
}

export async function listComposeContainers(app) {
  const project = getComposeProjectName(app);
  const all = await docker.listContainers({
    all: true,
    filters: { label: [`com.docker.compose.project=${project}`] },
  });
  return all;
}

export async function deployComposeProject(app, buildPath, envVarsObj, { appendRawLog, appendLog, logsRef, logCtx, signal }) {
  const available = await isDockerComposeAvailable();
  if (!available) {
    throw new Error('Docker Compose v2 (`docker compose`) is not installed on this host.');
  }

  const composeFile = resolveComposeFile(buildPath, app.compose_path);
  if (!composeFile) {
    throw new Error(`No Compose file found in '${app.root_directory || 'repo root'}'.`);
  }

  const project = getComposeProjectName(app);
  const envFilePath = join(buildPath, '.paasbydeeep.compose.env');
  const envBody = Object.entries(envVarsObj || {})
    .map(([k, v]) => `${k}=${String(v ?? '').replace(/[\r\n]/g, '')}`)
    .join('\n');
  writeFileSync(envFilePath, envBody + '\n', { mode: 0o600 });

  appendLog(logsRef, `Deploying Docker Compose stack (${composeFile}) as project '${project}'...`, logCtx);
  try {
    await spawnCompose(
      ['-p', project, '-f', composeFile, '--env-file', envFilePath, 'up', '-d', '--build', '--remove-orphans'],
      {
        cwd: buildPath,
        signal,
        onLine: (chunk) => appendRawLog(logsRef, chunk, logCtx),
      }
    );
  } finally {
    rmSync(envFilePath, { force: true });
  }

  const containers = await listComposeContainers(app);
  let primaryId = null;
  for (const item of containers) {
    await ensureContainerOnSharedNetwork(item.Id).catch(() => {});
    if (!primaryId && item.State === 'running') {
      primaryId = item.Id;
    }
  }
  if (!primaryId && containers[0]) primaryId = containers[0].Id;

  appendLog(
    logsRef,
    `Compose stack '${project}' running (${containers.length} service container(s) on ${SHARED_DOCKER_NETWORK}).`,
    logCtx
  );

  return { containerId: primaryId, composeFile, containerCount: containers.length };
}

export async function controlComposeProject(app, action) {
  const reposPath = process.env.REPOS_PATH || './data/repos';
  const safeName = sanitizeName(app.name);
  const repoPath = join(reposPath, safeName);
  const buildPath = app.root_directory ? join(repoPath, app.root_directory) : repoPath;
  const project = getComposeProjectName(app);
  const composeFile = existsSync(buildPath) ? resolveComposeFile(buildPath, app.compose_path) : null;

  if (composeFile && existsSync(buildPath)) {
    const cmdMap = {
      start: ['-p', project, '-f', composeFile, 'start'],
      stop: ['-p', project, '-f', composeFile, 'stop'],
      restart: ['-p', project, '-f', composeFile, 'restart'],
      down: ['-p', project, '-f', composeFile, 'down', '--remove-orphans'],
    };
    const args = cmdMap[action];
    if (args) {
      await spawnCompose(args, { cwd: buildPath });
      return;
    }
  }

  const containers = await listComposeContainers(app);
  for (const item of containers) {
    const c = docker.getContainer(item.Id);
    if (action === 'stop' && item.State === 'running') await c.stop({ t: 10 }).catch(() => {});
    if (action === 'start' && item.State !== 'running') await c.start().catch(() => {});
    if (action === 'restart') await c.restart().catch(() => {});
    if (action === 'down') {
      if (item.State === 'running') await c.stop({ t: 10 }).catch(() => {});
      await c.remove({ force: true }).catch(() => {});
    }
  }
}

export async function getComposeLogs(app, tail = 250) {
  const containers = await listComposeContainers(app);
  if (containers.length === 0) {
    return {
      available: false,
      running: false,
      status: 'not_found',
      containerName: getComposeProjectName(app),
      logs: '',
      reason: 'No Docker Compose containers found for this application yet.',
    };
  }

  const chunks = [];
  let runningCount = 0;
  for (const item of containers) {
    if (item.State === 'running') runningCount += 1;
    const svcName = item.Labels?.['com.docker.compose.service'] || item.Names?.[0]?.replace(/^\//, '') || item.Id.slice(0, 12);
    try {
      const c = docker.getContainer(item.Id);
      const info = await c.inspect();
      const raw = await c.logs({ stdout: true, stderr: true, tail: Math.max(40, Math.floor(tail / containers.length)), timestamps: true, follow: false });
      const text = demuxDockerLogBuffer(raw, Boolean(info.Config?.Tty)).trim();
      if (text) chunks.push(`=== [${svcName}] ===\n${text}`);
    } catch {
    }
  }

  return {
    available: true,
    running: runningCount > 0,
    status: runningCount > 0 ? 'running' : 'stopped',
    containerName: getComposeProjectName(app),
    logs: chunks.join('\n\n'),
  };
}
