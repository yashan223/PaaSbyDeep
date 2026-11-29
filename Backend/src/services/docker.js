import Docker from 'dockerode';
import net from 'node:net';
import { randomUUID } from 'node:crypto';
import { simpleGit } from 'simple-git';
import tar from 'tar-fs';
import { existsSync, writeFileSync, rmSync } from 'fs';
import { join } from 'path';
import { getDb } from '../db/database.js';
import { sanitizeName } from '../utils/sanitize.js';
import { decryptSecret } from '../utils/crypto.js';
import { broadcast } from './ws.js';
import { detectProjectFromDir } from './projectDetector.js';
import { getPlatformSettings } from './settingsService.js';
import { sendNotification } from './notificationService.js';
import { recordAudit } from './auditService.js';
import {
  syncDomainNginxConfig,
  syncAppLoadBalancerNginx,
  removeAppLoadBalancerNginx,
} from './domainManager.js';

export const docker = new Docker();
export const SHARED_DOCKER_NETWORK = 'paasbydeeep-net';

const SENSITIVE_PATTERNS = /TOKEN|SECRET|KEY|PASSWORD|PASSWD|PASS|CREDENTIAL|AUTH/i;
const MAX_LOG_CHARS = 50000;
const MAX_DEPLOYMENTS_PER_APP = 20;
const activeDeploymentLogs = new Map();

export class DeploymentCancelledError extends Error {
  constructor(message = 'Deployment was cancelled.') {
    super(message);
    this.name = 'DeploymentCancelledError';
    this.isCancelled = true;
  }
}

export function assertNotCancelled(signal) {
  if (signal?.aborted) {
    throw new DeploymentCancelledError();
  }
}

export function getActiveDeploymentLogs(deploymentId) {
  return activeDeploymentLogs.get(Number(deploymentId)) || '';
}

export function redactSecrets(text) {
  if (!text) return '';
  return String(text)
    .replace(/https:\/\/[^@\s]+@/gi, 'https://[REDACTED]@')
    .replace(/\b(ghp_[A-Za-z0-9_]+|github_pat_[A-Za-z0-9_]+|glpat-[A-Za-z0-9_-]+)\b/g, '[REDACTED]')
    .replace(/(x-access-token|oauth2|x-token-auth):[^\s@]+/gi, '$1:[REDACTED]')
    .replace(/(Bearer\s+)[A-Za-z0-9._-]+/gi, '$1[REDACTED]');
}

function redactEnvVars(envVarsObj) {
  const redacted = {};
  for (const [k, v] of Object.entries(envVarsObj)) {
    redacted[k] = SENSITIVE_PATTERNS.test(k) ? '[REDACTED]' : v;
  }
  return redacted;
}

function envObjectToArray(envVarsObj) {
  return Object.entries(envVarsObj).map(([k, v]) => `${k}=${v}`);
}

export function appendLog(logsRef, line, ctx) {
  const cleanLine = redactSecrets(line);
  const chunk = cleanLine + '\n';
  logsRef.value += chunk;
  if (logsRef.value.length > MAX_LOG_CHARS) {
    logsRef.value = '... [older logs truncated] ...\n' + logsRef.value.slice(-MAX_LOG_CHARS);
  }
  process.stdout.write(`[Deploy] ${cleanLine}\n`);
  if (ctx) {
    activeDeploymentLogs.set(Number(ctx.deploymentId), logsRef.value);
    broadcast({
      type: 'deploy:log',
      appId: ctx.appId,
      appName: ctx.appName,
      deploymentId: ctx.deploymentId,
      chunk,
    });
  }
}

export function appendRawLog(logsRef, text, ctx) {
  const cleanText = redactSecrets(text);
  if (!cleanText) return;
  logsRef.value += cleanText;
  if (logsRef.value.length > MAX_LOG_CHARS) {
    logsRef.value = '... [older logs truncated] ...\n' + logsRef.value.slice(-MAX_LOG_CHARS);
  }
  if (ctx) {
    activeDeploymentLogs.set(Number(ctx.deploymentId), logsRef.value);
    broadcast({
      type: 'deploy:log',
      appId: ctx.appId,
      appName: ctx.appName,
      deploymentId: ctx.deploymentId,
      chunk: cleanText,
    });
  }
}

function streamToString(stream, onChunk, signal = null) {
  return new Promise((resolve, reject) => {
    let output = '';
    let settled = false;

    const onAbort = () => {
      if (settled) return;
      settled = true;
      try {
        stream.destroy?.();
      } catch {
      }
      reject(new DeploymentCancelledError());
    };

    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    docker.modem.followProgress(
      stream,
      (err) => {
        if (signal) signal.removeEventListener('abort', onAbort);
        if (settled) return;
        settled = true;
        if (err) return reject(err);
        resolve(output);
      },
      (event) => {
        if (settled) return;
        let piece = '';
        if (event.stream) piece += event.stream;
        if (event.error) piece += `ERROR: ${event.error}\n`;
        if (event.status) piece += `${event.status}${event.progress ? ' ' + event.progress : ''}\n`;
        if (piece) {
          output += piece;
          if (onChunk) onChunk(piece);
        }
      }
    );
  });
}

export async function ensureDockerNetwork() {
  try {
    await docker.getNetwork(SHARED_DOCKER_NETWORK).inspect();
    return true;
  } catch (err) {
    if (err.statusCode === 404) {
      try {
        await docker.createNetwork({ Name: SHARED_DOCKER_NETWORK, Driver: 'bridge', CheckDuplicate: true });
        return true;
      } catch (createErr) {
        if (createErr.statusCode === 409) return true;
        console.warn('[Docker] Network creation warning:', createErr.message);
        return false;
      }
    }
    return false;
  }
}

export async function ensureContainerOnSharedNetwork(containerId) {
  if (!containerId) return false;
  const ok = await ensureDockerNetwork();
  if (!ok) return false;
  try {
    const info = await docker.getContainer(containerId).inspect();
    if (info?.NetworkSettings?.Networks?.[SHARED_DOCKER_NETWORK]) {
      return true;
    }
    await docker.getNetwork(SHARED_DOCKER_NETWORK).connect({ Container: containerId });
    return true;
  } catch (err) {
    if (err.statusCode === 409) return true;
    return false;
  }
}

function isPortFree(port, host = '127.0.0.1') {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.listen({ port, host, exclusive: true }, () => {
      srv.close(() => resolve(true));
    });
  });
}

export async function allocateHostPort(sql, { start = 41000, end = 49999, host = '127.0.0.1', exclude = new Set() } = {}) {
  const reserved = new Set([...exclude].map(Number));
  try {
    const [appRows, svcRows, prevRows] = await Promise.all([
      sql`SELECT port, replica_containers FROM applications`,
      sql`SELECT port, console_port FROM managed_services`,
      sql`SELECT host_port FROM preview_environments WHERE host_port IS NOT NULL AND status IN ('running', 'deploying', 'pending')`.catch(() => []),
    ]);
    for (const r of appRows) {
      if (r.port) reserved.add(Number(r.port));
      const slots = Array.isArray(r.replica_containers) ? r.replica_containers : [];
      for (const s of slots) {
        if (s?.port) reserved.add(Number(s.port));
      }
    }
    for (const s of svcRows) {
      if (s.port) reserved.add(Number(s.port));
      if (s.console_port) reserved.add(Number(s.console_port));
    }
    for (const p of prevRows) {
      if (p.host_port) reserved.add(Number(p.host_port));
    }
  } catch {
  }

  for (let p = start; p <= end; p++) {
    if (reserved.has(p)) continue;
    if (await isPortFree(p, host)) {
      reserved.add(p);
      return p;
    }
  }
  throw new Error(`No free host port available in range ${start}-${end}.`);
}

export async function findAppContainer(app) {
  const safeName = sanitizeName(app.name);
  const containerName = safeName ? `paasbydeeep-${safeName}` : null;

  if (app.container_id) {
    try {
      const c = docker.getContainer(app.container_id);
      const info = await c.inspect();
      return { container: c, info, containerName: info.Name?.replace(/^\//, '') || containerName };
    } catch (err) {
      if (err.statusCode !== 404) throw err;
    }
  }

  const replicas = Array.isArray(app.replica_containers) ? app.replica_containers : [];
  for (const r of replicas) {
    const ref = r?.containerId || r?.containerName;
    if (!ref) continue;
    try {
      const c = docker.getContainer(ref);
      const info = await c.inspect();
      return { container: c, info, containerName: info.Name?.replace(/^\//, '') || r.containerName };
    } catch (err) {
      if (err.statusCode !== 404) throw err;
    }
  }

  if (containerName) {
    try {
      const c = docker.getContainer(containerName);
      const info = await c.inspect();
      return { container: c, info, containerName };
    } catch (err) {
      if (err.statusCode !== 404) throw err;
    }
  }

  return null;
}

export async function findAllAppContainers(app) {
  const foundMap = new Map();
  const tryAdd = async (idOrName) => {
    if (!idOrName) return;
    try {
      const c = docker.getContainer(idOrName);
      const info = await c.inspect();
      foundMap.set(info.Id, { container: c, info, containerName: info.Name?.replace(/^\//, '') || idOrName });
    } catch {
    }
  };

  if (app.id) {
    try {
      const labeled = await docker.listContainers({
        all: true,
        filters: { label: [`paasbydeeep.app_id=${app.id}`, 'paasbydeeep.role=live'] },
      });
      for (const item of labeled) {
        await tryAdd(item.Id);
      }
    } catch {
    }
  }

  const replicas = Array.isArray(app.replica_containers) ? app.replica_containers : [];
  for (const r of replicas) {
    await tryAdd(r?.containerId || r?.containerName);
  }
  await tryAdd(app.container_id);
  const safeName = sanitizeName(app.name);
  if (safeName) await tryAdd(`paasbydeeep-${safeName}`);

  return [...foundMap.values()];
}

export function demuxDockerLogBuffer(buffer, isTty = false) {
  if (!buffer || buffer.length === 0) return '';
  if (isTty || typeof buffer === 'string') {
    return buffer.toString('utf8');
  }

  const chunks = [];
  let offset = 0;
  while (offset + 8 <= buffer.length) {
    const streamType = buffer[offset];
    const zero1 = buffer[offset + 1];
    const zero2 = buffer[offset + 2];
    const zero3 = buffer[offset + 3];
    const payloadSize = buffer.readUInt32BE(offset + 4);

    const validHeader = (streamType === 0 || streamType === 1 || streamType === 2)
      && zero1 === 0 && zero2 === 0 && zero3 === 0
      && offset + 8 + payloadSize <= buffer.length;

    if (!validHeader) {
      return buffer.toString('utf8');
    }

    chunks.push(buffer.subarray(offset + 8, offset + 8 + payloadSize).toString('utf8'));
    offset += 8 + payloadSize;
  }

  return chunks.join('');
}

export async function getContainerLogs(app, { tail = 300 } = {}) {
  if (app.app_type === 'compose') {
    const { getComposeLogs } = await import('./composeManager.js');
    return getComposeLogs(app, tail);
  }

  try {
    const found = await findAppContainer(app);
    if (!found) {
      return {
        available: false,
        running: false,
        status: 'not_found',
        containerName: null,
        logs: '',
        reason: app.app_type === 'cron'
          ? 'Cron app runs on schedule or via "Run Now"; inspect Deployments logs for run output.'
          : 'No Docker container found for this application yet.',
      };
    }

    const { container, info, containerName } = found;
    const rawBuffer = await container.logs({
      stdout: true,
      stderr: true,
      tail,
      timestamps: true,
      follow: false,
    });
    const decoded = demuxDockerLogBuffer(rawBuffer, Boolean(info.Config?.Tty));
    return {
      available: true,
      running: Boolean(info.State?.Running),
      status: info.State?.Status || 'unknown',
      containerName,
      logs: redactSecrets(decoded),
    };
  } catch (err) {
    return {
      available: false,
      running: false,
      status: 'unavailable',
      containerName: null,
      logs: '',
      reason: err.message || 'Unable to read container logs from Docker.',
    };
  }
}

export async function getContainerStats(app) {
  try {
    const all = await findAllAppContainers(app);
    const active = all.filter((f) => f.info.State?.Running);
    if (all.length === 0) {
      return { available: false, running: false, status: 'not_found' };
    }
    const targetList = active.length > 0 ? active : [all[0]];
    const primary = targetList[0];

    let cpuPercent = 0;
    let memoryUsedBytes = 0;
    let memoryLimitBytes = 0;
    let netRxBytes = 0;
    let netTxBytes = 0;
    let pids = 0;
    let restartCount = 0;

    for (const item of targetList) {
      restartCount += Number(item.info.RestartCount || 0);
      if (!item.info.State?.Running) continue;
      const stats = await item.container.stats({ stream: false });
      const cpuDelta = Number(stats.cpu_stats?.cpu_usage?.total_usage || 0)
        - Number(stats.precpu_stats?.cpu_usage?.total_usage || 0);
      const systemDelta = Number(stats.cpu_stats?.system_cpu_usage || 0)
        - Number(stats.precpu_stats?.system_cpu_usage || 0);
      const onlineCpus = Number(
        stats.cpu_stats?.online_cpus
        || stats.cpu_stats?.cpu_usage?.percpu_usage?.length
        || 1
      );
      if (systemDelta > 0 && cpuDelta > 0) {
        cpuPercent += (cpuDelta / systemDelta) * onlineCpus * 100;
      }
      const memStats = stats.memory_stats || {};
      const cacheBytes = Number(memStats.stats?.inactive_file ?? memStats.stats?.cache ?? 0);
      memoryUsedBytes += Math.max(0, Number(memStats.usage || 0) - cacheBytes);
      memoryLimitBytes += Number(memStats.limit || 0);
      if (stats.networks && typeof stats.networks === 'object') {
        for (const iface of Object.values(stats.networks)) {
          netRxBytes += Number(iface?.rx_bytes || 0);
          netTxBytes += Number(iface?.tx_bytes || 0);
        }
      }
      pids += Number(stats.pids_stats?.current || 0);
    }

    const memoryPercent = memoryLimitBytes > 0
      ? Number(((memoryUsedBytes / memoryLimitBytes) * 100).toFixed(1))
      : 0;

    return {
      available: true,
      running: active.length > 0,
      replicaCount: targetList.length,
      containerName: primary.containerName,
      status: active.length > 0 ? 'running' : (primary.info.State?.Status || 'stopped'),
      startedAt: primary.info.State?.StartedAt || null,
      restartCount,
      cpuPercent: Number(cpuPercent.toFixed(2)),
      memoryUsedBytes,
      memoryLimitBytes,
      memoryPercent,
      netRxBytes,
      netTxBytes,
      pids,
    };
  } catch (err) {
    return {
      available: false,
      running: false,
      status: 'unavailable',
      reason: err.message || 'Unable to inspect container stats.',
    };
  }
}

export async function startContainerExecSession(app, { cols = 100, rows = 24, onData, onClose }) {
  const found = await findAppContainer(app);
  if (!found || !found.info.State?.Running) {
    throw new Error('Application container must be running to open a terminal.');
  }

  const exec = await found.container.exec({
    AttachStdin: true,
    AttachStdout: true,
    AttachStderr: true,
    Tty: true,
    Env: ['TERM=xterm-256color', `COLUMNS=${cols}`, `LINES=${rows}`],
    Cmd: ['/bin/sh', '-c', 'if command -v bash >/dev/null 2>&1; then exec bash; else exec sh; fi'],
  });

  const stream = await exec.start({ hijack: true, stdin: true, Tty: true });
  const sessionId = randomUUID();

  try {
    await exec.resize({ h: rows, w: cols });
  } catch {
  }

  stream.on('data', (chunk) => {
    if (onData) onData(chunk.toString('utf8'));
  });
  stream.on('end', () => {
    if (onClose) onClose('closed');
  });
  stream.on('close', () => {
    if (onClose) onClose('closed');
  });
  stream.on('error', (err) => {
    if (onClose) onClose(err.message);
  });

  return {
    sessionId,
    write(data) {
      if (stream.writable) stream.write(String(data));
    },
    async resize(nextCols, nextRows) {
      try {
        await exec.resize({
          w: Math.min(Math.max(Number(nextCols) || 80, 20), 400),
          h: Math.min(Math.max(Number(nextRows) || 24, 5), 200),
        });
      } catch {
      }
    },
    close() {
      try {
        stream.end();
        stream.destroy();
      } catch {
      }
    },
  };
}

async function removeContainerList(containers) {
  for (const item of containers) {
    try {
      const info = item.info || (await item.container.inspect().catch(() => null));
      if (info?.State?.Running) {
        await item.container.stop({ t: 10 }).catch(() => {});
      }
      await item.container.remove({ force: true }).catch(() => {});
      console.log(`[Docker] Removed container ${item.containerName || info?.Name || ''}`);
    } catch {
    }
  }
}

export async function cleanupContainer(app) {
  if (app.app_type === 'compose') {
    const { controlComposeProject } = await import('./composeManager.js');
    await controlComposeProject(app, 'down').catch(() => {});
  }
  const safeName = sanitizeName(app.name);
  if (safeName) {
    await removeAppLoadBalancerNginx(safeName).catch(() => {});
  }
  const containers = await findAllAppContainers(app);
  await removeContainerList(containers);
}

function buildAppVolumeBinds(safeName, rawVolumes) {
  if (!Array.isArray(rawVolumes)) return [];
  const binds = [];
  for (const vol of rawVolumes) {
    if (!vol || !vol.name || !vol.containerPath) continue;
    const safeVol = String(vol.name).toLowerCase().replace(/[^a-z0-9_-]/g, '-').slice(0, 40);
    const mountPath = String(vol.containerPath).trim();
    if (!safeVol || !mountPath.startsWith('/')) continue;
    binds.push(`paasbydeeep-vol-${safeName}-${safeVol}:${mountPath}`);
  }
  return binds;
}

export async function probeHttpHealth(port, healthPath, timeoutMs = 15000) {
  if (!port || !healthPath || !String(healthPath).startsWith('/')) {
    return { checked: false, status: 'unknown' };
  }
  const url = `http://127.0.0.1:${port}${healthPath}`;
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(2500) });
      if (res.status < 400) {
        return { checked: true, status: 'healthy', httpStatus: res.status };
      }
    } catch {
    }
    await new Promise((r) => setTimeout(r, 1200));
  }
  return { checked: true, status: 'unhealthy' };
}

function computeResourceLimits(app, platformSettings) {
  const defaultMemoryMb = Math.max(128, Number(platformSettings.default_memory_mb) || 512);
  const effectiveMemoryMb = app.memory_limit_mb && Number(app.memory_limit_mb) >= 128
    ? Number(app.memory_limit_mb)
    : defaultMemoryMb;
  const cpuLimit = Number(app.cpu_limit);
  const nanoCpus = Number.isFinite(cpuLimit) && cpuLimit >= 0.1 ? Math.round(cpuLimit * 1e9) : 0;
  return {
    effectiveMemoryMb,
    memoryBytes: effectiveMemoryMb * 1024 * 1024,
    cpuLimit,
    nanoCpus,
  };
}

async function createAndStartContainerUnit({
  app,
  safeName,
  imageName,
  containerName,
  hostPort = null,
  hostIp = '0.0.0.0',
  envVarsObj,
  platformSettings,
  roleLabel = 'live',
  replicaIndex = 1,
}) {
  const { memoryBytes, nanoCpus } = computeResourceLimits(app, platformSettings);
  const binds = buildAppVolumeBinds(safeName, app.volumes);
  const networkReady = await ensureDockerNetwork();
  const isWorker = app.app_type === 'worker';

  const runtimeEnv = { ...(envVarsObj || {}) };
  const containerPort = runtimeEnv.PORT ? String(runtimeEnv.PORT) : String(app.port || 3000);
  if (!runtimeEnv.PORT && app.port) {
    runtimeEnv.PORT = containerPort;
  }
  runtimeEnv.PAASBYDEEP_REPLICA_INDEX = String(replicaIndex);

  const hostConfig = {
    Privileged: false,
    SecurityOpt: ['no-new-privileges:true'],
    PidsLimit: 256,
    RestartPolicy: { Name: 'unless-stopped' },
    Memory: memoryBytes,
  };
  if (nanoCpus > 0) hostConfig.NanoCpus = nanoCpus;
  if (binds.length > 0) hostConfig.Binds = binds;

  const createConfig = {
    name: containerName,
    Image: imageName,
    Env: envObjectToArray(runtimeEnv),
    Labels: {
      'paasbydeeep.app_id': String(app.id || ''),
      'paasbydeeep.app_name': safeName,
      'paasbydeeep.role': roleLabel,
      'paasbydeeep.replica': String(replicaIndex),
    },
    HostConfig: hostConfig,
  };

  if (app.start_command && String(app.start_command).trim()) {
    createConfig.Cmd = ['/bin/sh', '-c', String(app.start_command).trim()];
  }

  if (!isWorker && hostPort) {
    const portKey = `${containerPort}/tcp`;
    createConfig.ExposedPorts = { [portKey]: {} };
    hostConfig.PortBindings = { [portKey]: [{ HostIp: hostIp, HostPort: String(hostPort) }] };
  }

  if (networkReady) {
    createConfig.NetworkingConfig = { EndpointsConfig: { [SHARED_DOCKER_NETWORK]: {} } };
  }

  try {
    const stale = docker.getContainer(containerName);
    await stale.remove({ force: true });
  } catch {
  }

  const container = await docker.createContainer(createConfig);
  await container.start();
  const info = await container.inspect();
  return { container, containerId: info.Id, containerName, port: hostPort ? Number(hostPort) : null };
}

async function verifyStartedContainer(unit, app, logsRef, logCtx) {
  await new Promise((r) => setTimeout(r, 1200));
  const info = await unit.container.inspect();
  if (!info.State?.Running) {
    const raw = await unit.container.logs({ stdout: true, stderr: true, tail: 30, follow: false }).catch(() => Buffer.alloc(0));
    const tail = redactSecrets(demuxDockerLogBuffer(raw, Boolean(info.Config?.Tty)).trim());
    throw new Error(
      `Container '${unit.containerName}' exited immediately (code ${info.State?.ExitCode}): ${tail.slice(0, 300) || 'no output'}`
    );
  }

  if (app.app_type === 'web' && app.health_check_path && String(app.health_check_path).startsWith('/') && unit.port) {
    appendLog(logsRef, `Probing HTTP health http://127.0.0.1:${unit.port}${app.health_check_path}...`, logCtx);
    const health = await probeHttpHealth(unit.port, app.health_check_path, 15000);
    if (health.status !== 'healthy') {
      throw new Error(`Health check ${app.health_check_path} on port ${unit.port} did not pass.`);
    }
    appendLog(logsRef, `Health check passed (HTTP ${health.httpStatus}).`, logCtx);
    return 'healthy';
  }

  return app.health_check_path ? 'healthy' : 'unknown';
}

async function runPreStartCommand(app, safeName, imageName, envVarsObj, platformSettings, { logsRef, logCtx, signal }) {
  const hook = String(app.pre_start_command || '').trim();
  if (!hook) return;
  assertNotCancelled(signal);

  appendLog(logsRef, `Running pre-start hook: ${hook}`, logCtx);
  const { memoryBytes, nanoCpus } = computeResourceLimits(app, platformSettings);
  const binds = buildAppVolumeBinds(safeName, app.volumes);
  const networkReady = await ensureDockerNetwork();

  const runtimeEnv = { ...(envVarsObj || {}) };
  if (!runtimeEnv.PORT && app.port) runtimeEnv.PORT = String(app.port);

  const preName = `paasbydeeep-${safeName}-pre-${Date.now()}`;
  const hostConfig = {
    Privileged: false,
    SecurityOpt: ['no-new-privileges:true'],
    Memory: memoryBytes,
  };
  if (nanoCpus > 0) hostConfig.NanoCpus = nanoCpus;
  if (binds.length > 0) hostConfig.Binds = binds;

  const container = await docker.createContainer({
    name: preName,
    Image: imageName,
    Cmd: ['/bin/sh', '-c', hook],
    Env: envObjectToArray(runtimeEnv),
    HostConfig: hostConfig,
    ...(networkReady ? { NetworkingConfig: { EndpointsConfig: { [SHARED_DOCKER_NETWORK]: {} } } } : {}),
  });

  try {
    await container.start();
    const waitResult = await container.wait();
    const raw = await container.logs({ stdout: true, stderr: true, follow: false }).catch(() => Buffer.alloc(0));
    const output = demuxDockerLogBuffer(raw, false).trim();
    if (output) {
      appendLog(logsRef, `--- Pre-Start Output ---\n${output}\n--- End Pre-Start Output ---`, logCtx);
    }
    if (waitResult.StatusCode !== 0) {
      throw new Error(`Pre-start command exited with code ${waitResult.StatusCode}. Live containers left untouched.`);
    }
    appendLog(logsRef, 'Pre-start hook completed cleanly.', logCtx);
  } finally {
    await container.remove({ force: true }).catch(() => {});
  }
}

export async function syncAppProxyRoutes(sql, app, safeName, upstreamTargets) {
  const appDomains = await sql`SELECT id, domain FROM domains WHERE app_id = ${app.id}`;
  for (const d of appDomains) {
    await syncDomainNginxConfig({
      domain: d.domain,
      upstreamTargets,
      appName: app.name,
    }).catch((err) => {
      console.warn(`[Nginx] Sync warning for ${d.domain}: ${err.message}`);
    });
  }

  const replicas = Math.max(1, Number(app.replicas) || 1);
  if (app.app_type === 'web' && replicas > 1 && app.port) {
    await syncAppLoadBalancerNginx({
      safeName,
      publicPort: app.port,
      upstreamTargets,
    }).catch((err) => {
      console.warn(`[Nginx] LB sync warning for ${app.name}: ${err.message}`);
    });
  } else if (safeName) {
    await removeAppLoadBalancerNginx(safeName).catch(() => {});
  }
}

async function swapLiveContainers({
  sql,
  app,
  safeName,
  imageName,
  deploymentId,
  envVarsObj,
  platformSettings,
  logsRef,
  logCtx,
  signal,
}) {
  assertNotCancelled(signal);
  const appType = app.app_type || 'web';

  if (appType === 'cron') {
    appendLog(logsRef, `Cron image ready (${imageName}). Waiting on schedule '${app.cron_schedule || 'manual'}'.`, logCtx);
    return { containerId: null, replicaContainers: [], healthStatus: 'unknown' };
  }

  const replicas = Math.max(1, Math.min(10, Number(app.replicas) || 1));
  const oldContainers = await findAllAppContainers(app);
  const appDomains = appType === 'web'
    ? await sql`SELECT id, domain FROM domains WHERE app_id = ${app.id}`
    : [];

  const { effectiveMemoryMb, cpuLimit } = computeResourceLimits(app, platformSettings);
  appendLog(
    logsRef,
    `Deploying ${replicas} replica(s) (${appType}) · RAM ${effectiveMemoryMb} MB${cpuLimit ? ` · ${cpuLimit} CPU` : ''}...`,
    logCtx
  );

  // Strategy A: Zero-downtime blue-green swap behind Nginx upstreams (multi-replica or custom domain web apps)
  if (appType === 'web' && (replicas > 1 || appDomains.length > 0)) {
    const newUnits = [];
    const exclude = new Set();
    try {
      for (let i = 1; i <= replicas; i++) {
        assertNotCancelled(signal);
        const slotPort = await allocateHostPort(sql, { exclude });
        exclude.add(slotPort);
        const cName = `paasbydeeep-${safeName}-d${deploymentId}-r${i}`;
        appendLog(logsRef, `Starting green replica ${i}/${replicas} ('${cName}') on loopback port ${slotPort}...`, logCtx);
        const unit = await createAndStartContainerUnit({
          app,
          safeName,
          imageName,
          containerName: cName,
          hostPort: slotPort,
          hostIp: '127.0.0.1',
          envVarsObj,
          platformSettings,
          roleLabel: 'live',
          replicaIndex: i,
        });
        newUnits.push(unit);
      }

      let finalHealth = 'unknown';
      for (const unit of newUnits) {
        finalHealth = await verifyStartedContainer(unit, app, logsRef, logCtx);
      }

      const upstreamTargets = newUnits.map((u) => `127.0.0.1:${u.port}`);
      appendLog(logsRef, `Switching Nginx upstream traffic to green slots: ${upstreamTargets.join(', ')}...`, logCtx);
      await syncAppProxyRoutes(sql, app, safeName, upstreamTargets);
      await new Promise((r) => setTimeout(r, 350));

      if (oldContainers.length > 0) {
        appendLog(logsRef, `Draining and removing ${oldContainers.length} old container(s)...`, logCtx);
        await removeContainerList(oldContainers);
      }

      const replicaMeta = newUnits.map((u, idx) => ({
        index: idx + 1,
        containerId: u.containerId,
        containerName: u.containerName,
        port: u.port,
      }));
      return {
        containerId: newUnits[0].containerId,
        replicaContainers: replicaMeta,
        healthStatus: finalHealth,
      };
    } catch (err) {
      appendLog(logsRef, `Green deployment failed health verification — preserving old live container(s).`, logCtx);
      await removeContainerList(newUnits);
      throw err;
    }
  }

  // Strategy B: Worker replicas (portless blue-green swap)
  if (appType === 'worker') {
    const newUnits = [];
    try {
      for (let i = 1; i <= replicas; i++) {
        assertNotCancelled(signal);
        const cName = `paasbydeeep-${safeName}-d${deploymentId}-w${i}`;
        appendLog(logsRef, `Starting worker replica ${i}/${replicas} ('${cName}')...`, logCtx);
        const unit = await createAndStartContainerUnit({
          app,
          safeName,
          imageName,
          containerName: cName,
          hostPort: null,
          envVarsObj,
          platformSettings,
          roleLabel: 'live',
          replicaIndex: i,
        });
        await verifyStartedContainer(unit, app, logsRef, logCtx);
        newUnits.push(unit);
      }
      if (oldContainers.length > 0) {
        appendLog(logsRef, `Stopping ${oldContainers.length} previous worker container(s)...`, logCtx);
        await removeContainerList(oldContainers);
      }
      const replicaMeta = newUnits.map((u, idx) => ({
        index: idx + 1,
        containerId: u.containerId,
        containerName: u.containerName,
        port: null,
      }));
      return { containerId: newUnits[0].containerId, replicaContainers: replicaMeta, healthStatus: 'unknown' };
    } catch (err) {
      await removeContainerList(newUnits);
      throw err;
    }
  }

  // Strategy C: Single-replica direct-IP web app (`app.port` bound on 0.0.0.0)
  // Run candidate staging verification BEFORE stopping old container so bad builds keep old container live!
  if (oldContainers.some((o) => o.info.State?.Running)) {
    const stagePort = await allocateHostPort(sql);
    const stageName = `paasbydeeep-${safeName}-stage-${deploymentId}`;
    let stageUnit = null;
    try {
      appendLog(logsRef, `Verifying new image on staging slot 127.0.0.1:${stagePort} before swapping live port ${app.port}...`, logCtx);
      stageUnit = await createAndStartContainerUnit({
        app,
        safeName,
        imageName,
        containerName: stageName,
        hostPort: stagePort,
        hostIp: '127.0.0.1',
        envVarsObj,
        platformSettings,
        roleLabel: 'staging',
        replicaIndex: 1,
      });
      await verifyStartedContainer(stageUnit, app, logsRef, logCtx);
      appendLog(logsRef, 'Staging verification passed. Promoting to live container...', logCtx);
    } finally {
      if (stageUnit) await removeContainerList([stageUnit]);
    }
  }

  assertNotCancelled(signal);
  await removeAppLoadBalancerNginx(safeName).catch(() => {});
  if (oldContainers.length > 0) {
    appendLog(logsRef, `Replacing old container(s) on port ${app.port}...`, logCtx);
    await removeContainerList(oldContainers);
  }

  const liveName = `paasbydeeep-${safeName}`;
  const liveUnit = await createAndStartContainerUnit({
    app,
    safeName,
    imageName,
    containerName: liveName,
    hostPort: app.port,
    hostIp: '0.0.0.0',
    envVarsObj,
    platformSettings,
    roleLabel: 'live',
    replicaIndex: 1,
  });
  const finalHealth = await verifyStartedContainer(liveUnit, app, logsRef, logCtx);
  return {
    containerId: liveUnit.containerId,
    replicaContainers: [{ index: 1, containerId: liveUnit.containerId, containerName: liveUnit.containerName, port: Number(app.port) }],
    healthStatus: finalHealth,
  };
}

async function pruneUnusedDeploymentTags(sql, appId, maxDeploymentsRetain) {
  try {
    const expired = await sql`
      SELECT id, image_tag FROM deployments
      WHERE app_id = ${appId}
        AND id NOT IN (
          SELECT id FROM deployments WHERE app_id = ${appId} ORDER BY id DESC LIMIT ${maxDeploymentsRetain}
        )
    `;
    for (const row of expired) {
      if (row.image_tag) {
        try {
          await docker.getImage(row.image_tag).remove({ noprune: true });
        } catch {
        }
      }
    }
    await sql`
      DELETE FROM deployments
      WHERE app_id = ${appId}
        AND id NOT IN (
          SELECT id FROM deployments WHERE app_id = ${appId} ORDER BY id DESC LIMIT ${maxDeploymentsRetain}
        )
    `;
  } catch (pruneErr) {
    console.warn('[Deploy] Log pruning warning:', pruneErr.message);
  }
}

export function buildAuthenticatedRepoUrl(repoUrl, token) {
  if (!token) return repoUrl;
  if (repoUrl.startsWith('https://github.com/')) {
    return repoUrl.replace('https://github.com/', `https://x-access-token:${token}@github.com/`);
  }
  if (repoUrl.startsWith('https://gitlab.com/')) {
    return repoUrl.replace('https://gitlab.com/', `https://oauth2:${token}@gitlab.com/`);
  }
  if (repoUrl.startsWith('https://bitbucket.org/')) {
    return repoUrl.replace('https://bitbucket.org/', `https://x-token-auth:${token}@bitbucket.org/`);
  }
  return repoUrl;
}

export async function deployApp(appId, deploymentId, triggeredBy, commitSha, { signal = null } = {}) {
  const logsRef = { value: '' };
  const sql = getDb();

  const appRows = await sql`SELECT * FROM applications WHERE id = ${appId}`;
  if (!appRows[0]) throw new Error(`App ${appId} not found in database.`);
  const app = appRows[0];
  const logCtx = { appId, appName: app.name, deploymentId };

  // Delegate remote node deployments to cluster client
  if (app.target_node_id) {
    const { deployRemoteApp } = await import('./nodeClient.js');
    return deployRemoteApp({ sql, app, deploymentId, triggeredBy, commitSha, logsRef, logCtx, signal });
  }

  const safeName = sanitizeName(app.name);
  if (!safeName) throw new Error(`Invalid app name: ${app.name}`);

  const platformSettings = await getPlatformSettings().catch(() => ({}));
  const maxDeploymentsRetain = Math.max(5, Number(platformSettings.max_deployments_retain) || MAX_DEPLOYMENTS_PER_APP);
  const previousAppStatus = app.status;

  await sql`UPDATE deployments SET status = 'running' WHERE id = ${deploymentId}`;
  await sql`UPDATE applications SET status = 'deploying', updated_at = NOW() WHERE id = ${appId}`;

  broadcast({ type: 'deploy:status', appId, appName: app.name, deploymentId, status: 'running', resetLogs: true });
  broadcast({ type: 'app:status', appId, appName: app.name, status: 'deploying' });

  appendLog(logsRef, `=== Deployment #${deploymentId} started (triggered by: ${triggeredBy}) ===`, logCtx);
  if (commitSha) appendLog(logsRef, `Commit: ${commitSha}`, logCtx);

  const reposPath = process.env.REPOS_PATH || './data/repos';
  const repoPath = join(reposPath, safeName);
  const imageName = `paasbydeeep-${safeName}:latest`;
  const versionedTag = `paasbydeeep-${safeName}:dep-${deploymentId}`;

  try {
    assertNotCancelled(signal);
    const envVarsObj =
      typeof app.env_vars === 'object' && app.env_vars !== null ? { ...app.env_vars } : {};

    const storedToken = decryptSecret(app.github_token);
    let githubToken = storedToken || envVarsObj['GITHUB_TOKEN'] || envVarsObj['GH_TOKEN'] || null;

    if (!githubToken && app.repo_url.startsWith('https://github.com/')) {
      const connRows = await sql`
        SELECT access_token FROM github_connections ORDER BY updated_at DESC LIMIT 1
      `;
      if (connRows[0]?.access_token) {
        githubToken = decryptSecret(connRows[0].access_token);
      }
    }

    const authRepoUrl = buildAuthenticatedRepoUrl(app.repo_url, githubToken);

    if (!existsSync(repoPath)) {
      appendLog(logsRef, `Cloning repository from ${app.repo_url} (branch: ${app.branch})...`, logCtx);
      await simpleGit().clone(authRepoUrl, repoPath, ['--branch', app.branch, '--depth', '1']);
      await simpleGit(repoPath).remote(['set-url', 'origin', app.repo_url]);
      appendLog(logsRef, 'Repository cloned successfully.', logCtx);
    } else {
      appendLog(logsRef, `Pulling latest changes from ${app.repo_url} (branch: ${app.branch})...`, logCtx);
      const git = simpleGit(repoPath);
      await git.remote(['set-url', 'origin', authRepoUrl]);
      try {
        await git.fetch('origin', app.branch);
        await git.checkout(app.branch).catch(() => {});
        await git.pull('origin', app.branch);
      } finally {
        await git.remote(['set-url', 'origin', app.repo_url]).catch(() => {});
      }
      appendLog(logsRef, 'Repository updated successfully.', logCtx);
    }

    assertNotCancelled(signal);

    let resolvedCommitSha = commitSha || null;
    try {
      const headOut = (await simpleGit(repoPath).revparse(['HEAD'])).trim();
      if (headOut) resolvedCommitSha = headOut;
    } catch {
    }
    if (resolvedCommitSha) {
      appendLog(logsRef, `Commit SHA: ${resolvedCommitSha}`, logCtx);
      await sql`UPDATE deployments SET commit_sha = ${resolvedCommitSha} WHERE id = ${deploymentId}`;
    }

    const detected = detectProjectFromDir(repoPath, app.dockerfile_path, app.root_directory || '', app.compose_path || '');
    const buildContextPath = detected.buildContextPath || repoPath;
    if (app.root_directory) {
      appendLog(logsRef, `Using monorepo root directory: ${app.root_directory}`, logCtx);
    }

    // Handle Docker Compose multi-container deployments
    if (app.app_type === 'compose' || detected.projectType === 'compose') {
      const { deployComposeProject } = await import('./composeManager.js');
      const cmpRes = await deployComposeProject(app, buildContextPath, envVarsObj, {
        appendRawLog,
        appendLog,
        logsRef,
        logCtx,
        signal,
      });
      await sql`
        UPDATE applications
        SET status = 'running',
            project_type = 'compose',
            container_id = ${cmpRes.containerId},
            replica_containers = '[]'::jsonb,
            health_status = 'unknown',
            updated_at = NOW()
        WHERE id = ${appId}
      `;
      await sql`
        UPDATE deployments
        SET status = 'success',
            commit_sha = COALESCE(${resolvedCommitSha}, commit_sha),
            finished_at = NOW(),
            logs = ${logsRef.value}
        WHERE id = ${deploymentId}
      `;
      broadcast({ type: 'deploy:status', appId, appName: app.name, deploymentId, status: 'success', commitSha: resolvedCommitSha });
      broadcast({ type: 'app:status', appId, appName: app.name, status: 'running', containerId: cmpRes.containerId, lastDeployedAt: new Date().toISOString() });
      appendLog(logsRef, `=== Deployment #${deploymentId} completed successfully ===`, logCtx);
      return;
    }

    let buildDockerfile = app.dockerfile_path;
    let tempDockerfilePath = null;

    if (detected.hasDockerfile) {
      appendLog(logsRef, `Using repository Dockerfile: ${app.dockerfile_path}`, logCtx);
    } else if (detected.dockerfileContent) {
      appendLog(
        logsRef,
        `No '${app.dockerfile_path}' found — detected ${detected.label} (${detected.projectType}). Generating temporary Dockerfile...`,
        logCtx
      );
      buildDockerfile = '.paasbydeeep.Dockerfile';
      tempDockerfilePath = join(buildContextPath, buildDockerfile);
      writeFileSync(tempDockerfilePath, detected.dockerfileContent, 'utf8');
    } else {
      throw new Error(
        `No Dockerfile found at '${app.dockerfile_path}' and could not auto-detect project type.`
      );
    }

    if (detected.projectType && detected.projectType !== 'unknown') {
      await sql`UPDATE applications SET project_type = ${detected.projectType} WHERE id = ${appId}`;
      broadcast({ type: 'apps:changed', action: 'updated', appId, appName: app.name });
    }

    assertNotCancelled(signal);
    appendLog(logsRef, `Building Docker image: ${versionedTag}...`, logCtx);
    const tarStream = tar.pack(buildContextPath);
    try {
      const buildStream = await docker.buildImage(tarStream, {
        t: imageName,
        dockerfile: buildDockerfile,
      });
      appendLog(logsRef, '--- Build Output ---', logCtx);
      await streamToString(buildStream, (chunk) => appendRawLog(logsRef, chunk, logCtx), signal);
      appendLog(logsRef, '--- End Build Output ---', logCtx);
    } finally {
      if (tempDockerfilePath) {
        rmSync(tempDockerfilePath, { force: true });
      }
    }

    assertNotCancelled(signal);

    // Run optional pre-start release/migration hook on the new image BEFORE swapping live containers
    await runPreStartCommand(app, safeName, imageName, envVarsObj, platformSettings, {
      logsRef,
      logCtx,
      signal,
    });

    try {
      await docker.getImage(imageName).tag({ repo: `paasbydeeep-${safeName}`, tag: `dep-${deploymentId}` });
      appendLog(logsRef, `Tagged rollback image: ${versionedTag}`, logCtx);
    } catch (tagErr) {
      appendLog(logsRef, `Warning tagging rollback image: ${tagErr.message}`, logCtx);
    }

    const swapResult = await swapLiveContainers({
      sql,
      app,
      safeName,
      imageName,
      deploymentId,
      envVarsObj,
      platformSettings,
      logsRef,
      logCtx,
      signal,
    });

    appendLog(logsRef, `=== Deployment #${deploymentId} completed successfully ===`, logCtx);

    await sql`
      UPDATE applications
      SET status = 'running',
          container_id = ${swapResult.containerId},
          replica_containers = ${JSON.stringify(swapResult.replicaContainers)}::jsonb,
          image_name = ${imageName},
          health_status = ${swapResult.healthStatus},
          last_health_check = NOW(),
          updated_at = NOW()
      WHERE id = ${appId}
    `;
    await sql`
      UPDATE deployments
      SET status = 'success',
          commit_sha = COALESCE(${resolvedCommitSha}, commit_sha),
          image_tag = ${versionedTag},
          finished_at = NOW(),
          logs = ${logsRef.value}
      WHERE id = ${deploymentId}
    `;

    broadcast({
      type: 'deploy:status',
      appId,
      appName: app.name,
      deploymentId,
      status: 'success',
      commitSha: resolvedCommitSha,
    });
    broadcast({
      type: 'app:status',
      appId,
      appName: app.name,
      status: 'running',
      containerId: swapResult.containerId,
      healthStatus: swapResult.healthStatus,
      lastDeployedAt: new Date().toISOString(),
    });

    void sendNotification({
      event: 'deploy_success',
      status: 'success',
      title: `Deployment Succeeded: ${app.name}`,
      message: `Deployment #${deploymentId} is live (${app.app_type || 'web'}${app.port ? ` port ${app.port}` : ''}).`,
      fields: [
        { name: 'Application', value: app.name },
        { name: 'Trigger', value: triggeredBy || 'manual' },
        { name: 'Branch', value: app.branch || 'main' },
        ...(resolvedCommitSha ? [{ name: 'Commit', value: resolvedCommitSha.slice(0, 8) }] : []),
      ],
    });
  } catch (err) {
    if (err?.isCancelled || err instanceof DeploymentCancelledError) {
      appendLog(logsRef, `=== Deployment #${deploymentId} CANCELLED ===`, logCtx);
      const restoreStatus = previousAppStatus === 'running' ? 'running' : 'stopped';
      await sql`UPDATE applications SET status = ${restoreStatus}, updated_at = NOW() WHERE id = ${appId}`;
      await sql`
        UPDATE deployments
        SET status = 'cancelled', finished_at = NOW(), logs = ${logsRef.value}
        WHERE id = ${deploymentId}
      `;
      broadcast({ type: 'deploy:status', appId, appName: app.name, deploymentId, status: 'cancelled' });
      broadcast({ type: 'app:status', appId, appName: app.name, status: restoreStatus });
      return;
    }

    const safeErrorMsg = redactSecrets(err.message);
    appendLog(logsRef, `=== Deployment #${deploymentId} FAILED ===`, logCtx);
    appendLog(logsRef, `Error: ${safeErrorMsg}`, logCtx);

    const existingContainers = await findAllAppContainers(app).catch(() => []);
    const stillHealthyRunning = existingContainers.some((c) => c.info.State?.Running);
    const nextStatus = stillHealthyRunning ? 'running' : 'error';

    await sql`UPDATE applications SET status = ${nextStatus}, updated_at = NOW() WHERE id = ${appId}`;
    await sql`
      UPDATE deployments
      SET status = 'failed', finished_at = NOW(), logs = ${logsRef.value}
      WHERE id = ${deploymentId}
    `;

    broadcast({ type: 'deploy:status', appId, appName: app.name, deploymentId, status: 'failed' });
    broadcast({ type: 'app:status', appId, appName: app.name, status: nextStatus });

    void sendNotification({
      event: 'deploy_failed',
      status: 'failed',
      title: `Deployment Failed: ${app.name}`,
      message: safeErrorMsg,
      fields: [
        { name: 'Application', value: app.name },
        { name: 'Deployment', value: `#${deploymentId}` },
        { name: 'Trigger', value: triggeredBy || 'manual' },
      ],
    });

    throw new Error(safeErrorMsg);
  } finally {
    activeDeploymentLogs.delete(Number(deploymentId));
    await pruneUnusedDeploymentTags(sql, appId, maxDeploymentsRetain);
  }
}

export async function scaleAppReplicas(app, targetReplicas, user = null) {
  const sql = getDb();
  const safeName = sanitizeName(app.name);
  if (!safeName) throw new Error('Invalid application name.');
  if (app.target_node_id) {
    const { scaleRemoteApp } = await import('./nodeClient.js');
    return scaleRemoteApp(app, targetReplicas, user);
  }
  if (app.app_type === 'cron' || app.app_type === 'compose') {
    throw new Error(`Replica scaling applies to web or worker apps, not ${app.app_type} apps.`);
  }
  const count = Math.max(1, Math.min(10, Number(targetReplicas) || 1));
  const imageName = app.image_name || `paasbydeeep-${safeName}:latest`;
  try {
    await docker.getImage(imageName).inspect();
  } catch {
    throw new Error('Build/deploy this application at least once before scaling replicas.');
  }

  const nextApp = { ...app, replicas: count };
  await sql`UPDATE applications SET replicas = ${count}, updated_at = NOW() WHERE id = ${app.id}`;
  if (app.status !== 'running') {
    broadcast({ type: 'apps:changed', action: 'updated', appId: app.id, appName: app.name });
    return { replicas: count, appliedImmediately: false };
  }

  const platformSettings = await getPlatformSettings().catch(() => ({}));
  const envVarsObj = typeof app.env_vars === 'object' && app.env_vars !== null ? { ...app.env_vars } : {};
  const logsRef = { value: '' };
  const swapRes = await swapLiveContainers({
    sql,
    app: nextApp,
    safeName,
    imageName,
    deploymentId: Date.now(),
    envVarsObj,
    platformSettings,
    logsRef,
    logCtx: null,
    signal: null,
  });

  await sql`
    UPDATE applications
    SET container_id = ${swapRes.containerId},
        replica_containers = ${JSON.stringify(swapRes.replicaContainers)}::jsonb,
        health_status = ${swapRes.healthStatus},
        updated_at = NOW()
    WHERE id = ${app.id}
  `;
  broadcast({ type: 'apps:changed', action: 'scaled', appId: app.id, appName: app.name });
  void recordAudit({
    user,
    action: 'app.scale',
    targetType: 'application',
    targetId: app.id,
    targetName: app.name,
    details: { replicas: count },
  });
  return { replicas: count, appliedImmediately: true, replicaCount: swapRes.replicaContainers.length };
}

export async function runCronJobOnce(app, { triggeredBy = 'cron', user = null } = {}) {
  const sql = getDb();
  const safeName = sanitizeName(app.name);
  if (!safeName) throw new Error('Invalid application name.');
  const imageName = app.image_name || `paasbydeeep-${safeName}:latest`;
  try {
    await docker.getImage(imageName).inspect();
  } catch {
    throw new Error('Deploy the cron application first to build its Docker image.');
  }

  const insRows = await sql`
    INSERT INTO deployments (app_id, status, triggered_by)
    VALUES (${app.id}, 'running', ${triggeredBy})
    RETURNING id
  `;
  const depId = insRows[0].id;
  const logsRef = { value: '' };
  const logCtx = { appId: app.id, appName: app.name, deploymentId: depId };
  const platformSettings = await getPlatformSettings().catch(() => ({}));
  const { memoryBytes, nanoCpus } = computeResourceLimits(app, platformSettings);
  const envVarsObj = typeof app.env_vars === 'object' && app.env_vars !== null ? { ...app.env_vars } : {};
  const binds = buildAppVolumeBinds(safeName, app.volumes);
  const networkReady = await ensureDockerNetwork();
  const jobName = `paasbydeeep-${safeName}-cron-${depId}`;

  broadcast({ type: 'deploy:status', appId: app.id, appName: app.name, deploymentId: depId, status: 'running', resetLogs: true });

  let container = null;
  try {
    appendLog(logsRef, `=== Cron execution #${depId} started (${triggeredBy}) ===`, logCtx);
    const hostConfig = { Privileged: false, SecurityOpt: ['no-new-privileges:true'], Memory: memoryBytes };
    if (nanoCpus > 0) hostConfig.NanoCpus = nanoCpus;
    if (binds.length > 0) hostConfig.Binds = binds;

    const createConfig = {
      name: jobName,
      Image: imageName,
      Env: envObjectToArray(envVarsObj),
      HostConfig: hostConfig,
      ...(networkReady ? { NetworkingConfig: { EndpointsConfig: { [SHARED_DOCKER_NETWORK]: {} } } } : {}),
    };
    if (app.start_command && String(app.start_command).trim()) {
      createConfig.Cmd = ['/bin/sh', '-c', String(app.start_command).trim()];
    }

    container = await docker.createContainer(createConfig);
    await container.start();
    const waitRes = await container.wait();
    const raw = await container.logs({ stdout: true, stderr: true, follow: false }).catch(() => Buffer.alloc(0));
    const output = demuxDockerLogBuffer(raw, false).trim();
    if (output) appendLog(logsRef, output, logCtx);

    const exitCode = Number(waitRes?.StatusCode ?? 0);
    await sql`
      UPDATE applications SET last_cron_run_at = NOW(), last_cron_exit_code = ${exitCode}, updated_at = NOW()
      WHERE id = ${app.id}
    `;
    const depStatus = exitCode === 0 ? 'success' : 'failed';
    appendLog(logsRef, `=== Cron execution #${depId} finished (exit code ${exitCode}) ===`, logCtx);
    await sql`
      UPDATE deployments SET status = ${depStatus}, finished_at = NOW(), logs = ${logsRef.value}
      WHERE id = ${depId}
    `;
    broadcast({ type: 'deploy:status', appId: app.id, appName: app.name, deploymentId: depId, status: depStatus });
    void recordAudit({
      user,
      action: 'app.cron_run',
      targetType: 'application',
      targetId: app.id,
      targetName: app.name,
      details: { deploymentId: depId, exitCode },
    });
    return { deploymentId: depId, exitCode };
  } catch (err) {
    const safeMsg = redactSecrets(err.message);
    appendLog(logsRef, `Cron error: ${safeMsg}`, logCtx);
    await sql`UPDATE deployments SET status = 'failed', finished_at = NOW(), logs = ${logsRef.value} WHERE id = ${depId}`;
    broadcast({ type: 'deploy:status', appId: app.id, appName: app.name, deploymentId: depId, status: 'failed' });
    throw new Error(safeMsg);
  } finally {
    if (container) await container.remove({ force: true }).catch(() => {});
    activeDeploymentLogs.delete(Number(depId));
  }
}

export async function controlAppContainers(app, action) {
  if (app.target_node_id) {
    const { controlRemoteApp } = await import('./nodeClient.js');
    return controlRemoteApp(app, action);
  }
  if (app.app_type === 'compose') {
    const { controlComposeProject } = await import('./composeManager.js');
    await controlComposeProject(app, action);
    return;
  }

  const all = await findAllAppContainers(app);
  if (all.length === 0) {
    throw new Error('No container associated with this application. Deploy it first.');
  }
  for (const item of all) {
    if (action === 'stop') {
      if (item.info.State?.Running) await item.container.stop({ t: 10 }).catch(() => {});
    } else if (action === 'restart') {
      await item.container.restart();
      await ensureContainerOnSharedNetwork(item.info.Id);
    } else if (action === 'start') {
      if (!item.info.State?.Running) await item.container.start();
      await ensureContainerOnSharedNetwork(item.info.Id);
    }
  }
}

/**
 * Roll back an application immediately to a previously succeeded deployment image tag.
 */
export async function rollbackAppToDeployment(app, targetDeployment, user = null, triggeredBy = 'rollback') {
  const sql = getDb();
  const safeName = sanitizeName(app.name);
  if (!safeName) throw new Error('Invalid application name.');

  if (app.target_node_id) {
    const { rollbackRemoteApp } = await import('./nodeClient.js');
    return rollbackRemoteApp({ sql, app, targetDeployment, user, triggeredBy });
  }

  const targetTag = targetDeployment.image_tag;
  if (!targetTag) {
    throw new Error(`Deployment #${targetDeployment.id} does not have a tagged rollback image.`);
  }

  try {
    await docker.getImage(targetTag).inspect();
  } catch {
    throw new Error(`Rollback image '${targetTag}' was pruned or no longer exists on this host.`);
  }

  const insRows = await sql`
    INSERT INTO deployments (app_id, status, triggered_by, commit_sha, rollback_from_id)
    VALUES (${app.id}, 'running', ${triggeredBy}, ${targetDeployment.commit_sha || null}, ${targetDeployment.id})
    RETURNING id
  `;
  const rollbackDepId = insRows[0].id;
  const logsRef = { value: '' };
  const logCtx = { appId: app.id, appName: app.name, deploymentId: rollbackDepId };
  const latestImage = `paasbydeeep-${safeName}:latest`;

  await sql`UPDATE applications SET status = 'deploying', updated_at = NOW() WHERE id = ${app.id}`;
  broadcast({ type: 'deploy:status', appId: app.id, appName: app.name, deploymentId: rollbackDepId, status: 'running', resetLogs: true });
  broadcast({ type: 'app:status', appId: app.id, appName: app.name, status: 'deploying' });

  try {
    appendLog(logsRef, `=== Rollback #${rollbackDepId} (${triggeredBy}) to Deployment #${targetDeployment.id} (${targetTag}) ===`, logCtx);
    await docker.getImage(targetTag).tag({ repo: `paasbydeeep-${safeName}`, tag: 'latest' });

    const platformSettings = await getPlatformSettings().catch(() => ({}));
    const envVarsObj =
      typeof app.env_vars === 'object' && app.env_vars !== null ? { ...app.env_vars } : {};

    const swapRes = await swapLiveContainers({
      sql,
      app,
      safeName,
      imageName: targetTag,
      deploymentId: rollbackDepId,
      envVarsObj,
      platformSettings,
      logsRef,
      logCtx,
      signal: null,
    });

    appendLog(logsRef, `=== Rollback #${rollbackDepId} completed successfully ===`, logCtx);

    await sql`
      UPDATE applications
      SET status = 'running',
          container_id = ${swapRes.containerId},
          replica_containers = ${JSON.stringify(swapRes.replicaContainers)}::jsonb,
          image_name = ${latestImage},
          health_status = ${swapRes.healthStatus},
          last_health_check = NOW(),
          updated_at = NOW()
      WHERE id = ${app.id}
    `;
    await sql`
      UPDATE deployments
      SET status = 'success',
          image_tag = ${targetTag},
          finished_at = NOW(),
          logs = ${logsRef.value}
      WHERE id = ${rollbackDepId}
    `;

    broadcast({ type: 'deploy:status', appId: app.id, appName: app.name, deploymentId: rollbackDepId, status: 'success' });
    broadcast({
      type: 'app:status',
      appId: app.id,
      appName: app.name,
      status: 'running',
      containerId: swapRes.containerId,
      healthStatus: swapRes.healthStatus,
      lastDeployedAt: new Date().toISOString(),
    });

    void sendNotification({
      event: 'deploy_success',
      status: 'success',
      title: `Rollback Succeeded: ${app.name}`,
      message: `Rolled back to Deployment #${targetDeployment.id} (${rollbackDepId}).`,
      fields: [
        { name: 'Application', value: app.name },
        { name: 'Target Deployment', value: `#${targetDeployment.id}` },
      ],
    });
    void recordAudit({
      user,
      action: 'app.rollback',
      targetType: 'application',
      targetId: app.id,
      targetName: app.name,
      details: { rollbackDeploymentId: rollbackDepId, fromDeploymentId: targetDeployment.id, imageTag: targetTag, triggeredBy },
    });

    return rollbackDepId;
  } catch (err) {
    const safeErrorMsg = redactSecrets(err.message);
    appendLog(logsRef, `=== Rollback #${rollbackDepId} FAILED: ${safeErrorMsg} ===`, logCtx);
    await sql`UPDATE applications SET status = 'error', updated_at = NOW() WHERE id = ${app.id}`;
    await sql`
      UPDATE deployments SET status = 'failed', finished_at = NOW(), logs = ${logsRef.value}
      WHERE id = ${rollbackDepId}
    `;
    broadcast({ type: 'deploy:status', appId: app.id, appName: app.name, deploymentId: rollbackDepId, status: 'failed' });
    broadcast({ type: 'app:status', appId: app.id, appName: app.name, status: 'error' });
    throw new Error(safeErrorMsg);
  } finally {
    activeDeploymentLogs.delete(Number(rollbackDepId));
  }
}
