import { Router } from 'express';
import { join } from 'path';
import { rmSync } from 'fs';
import { getDb } from '../db/database.js';
import { authenticate, requireRole } from '../middleware/auth.js';
import { encryptSecret } from '../utils/crypto.js';
import { broadcast } from '../services/ws.js';
import { removeDomainNginxConfig, syncDomainNginxConfig } from '../services/domainManager.js';
import { cleanupContainer, getContainerStats, scaleAppReplicas } from '../services/docker.js';
import { getRemoteAppStats } from '../services/nodeClient.js';
import { deployPreviewEnvironment, destroyPreviewEnvironment, listAppPreviews } from '../services/previewManager.js';
import { recordAudit } from '../services/auditService.js';
import { isValidCronExpression, normalizeCronExpression } from '../utils/cron.js';
import {
  sanitizeName,
  sanitizePort,
  sanitizeRepoUrl,
  sanitizeDockerfilePath,
  sanitizeSubdirPath,
  sanitizeShellHook,
  sanitizeDomain,
} from '../utils/sanitize.js';

const router = Router();
router.use(authenticate);

const ALLOWED_APP_TYPES = new Set(['web', 'worker', 'cron', 'compose']);
const SENSITIVE_ENV_KEY = /TOKEN|SECRET|KEY|PASSWORD|PASSWD|PASS|CREDENTIAL|AUTH|DATABASE_URL/i;

function parseId(raw) {
  const id = Number.parseInt(raw, 10);
  if (!Number.isInteger(id) || id <= 0 || String(id) !== String(raw)) {
    return null;
  }
  return id;
}

function parseJsonArrayField(val) {
  if (Array.isArray(val)) return val;
  if (typeof val === 'string') {
    try {
      const parsed = JSON.parse(val);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
}

function serializeApp(app, role = 'admin') {
  const { github_token, ...rest } = app;
  const rawEnv = typeof rest.env_vars === 'object' && rest.env_vars !== null ? rest.env_vars : {};
  const envVars = role === 'viewer'
    ? Object.fromEntries(
        Object.entries(rawEnv).map(([k, v]) => [k, SENSITIVE_ENV_KEY.test(k) ? '[REDACTED]' : v])
      )
    : rawEnv;

  return {
    ...rest,
    app_type: rest.app_type || 'web',
    root_directory: rest.root_directory || '',
    pre_start_command: rest.pre_start_command || '',
    start_command: rest.start_command || '',
    cron_schedule: rest.cron_schedule || '',
    compose_path: rest.compose_path || '',
    replicas: Number(rest.replicas || 1),
    auto_rollback: rest.auto_rollback !== false,
    preview_enabled: Boolean(rest.preview_enabled),
    preview_domain_base: rest.preview_domain_base || '',
    target_node_id: rest.target_node_id ? Number(rest.target_node_id) : null,
    domains: parseJsonArrayField(rest.domains),
    volumes: parseJsonArrayField(rest.volumes),
    replica_containers: parseJsonArrayField(rest.replica_containers),
    cpu_limit: rest.cpu_limit !== null && rest.cpu_limit !== undefined ? Number(rest.cpu_limit) : null,
    env_vars: envVars,
    has_github_token: Boolean(github_token),
  };
}

function parseVolumesInput(rawVolumes) {
  if (rawVolumes === undefined || rawVolumes === null || rawVolumes === '') return [];
  const parsed = typeof rawVolumes === 'string' ? JSON.parse(rawVolumes) : rawVolumes;
  if (!Array.isArray(parsed)) throw new Error('volumes must be an array.');
  const seenPaths = new Set();
  const normalized = [];
  for (const entry of parsed.slice(0, 20)) {
    if (!entry || typeof entry !== 'object') continue;
    const name = String(entry.name || '').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '-').slice(0, 40);
    const containerPath = String(entry.containerPath || entry.container_path || '').trim();
    if (!name && !containerPath) continue;
    if (!name || !/^[a-z0-9][a-z0-9_-]*$/.test(name)) {
      throw new Error('Volume names must use lowercase letters, numbers, dashes, or underscores.');
    }
    if (!containerPath.startsWith('/') || containerPath === '/' || containerPath.includes('..') || containerPath.includes(':')) {
      throw new Error(`Invalid container mount path '${containerPath}'. Must be an absolute path such as /app/data.`);
    }
    if (seenPaths.has(containerPath)) {
      throw new Error(`Duplicate container mount path '${containerPath}'.`);
    }
    seenPaths.add(containerPath);
    normalized.push({ name, containerPath });
  }
  return normalized;
}

function parseResourceOverrides(body) {
  const rawMem = body?.memory_limit_mb ?? body?.memoryLimitMb;
  let memoryLimitMb = null;
  if (rawMem !== undefined && rawMem !== null && rawMem !== '') {
    const parsedMem = Number.parseInt(rawMem, 10);
    if (!Number.isInteger(parsedMem) || parsedMem < 128 || parsedMem > 16384) {
      throw new Error('Memory limit override must be between 128 and 16384 MB.');
    }
    memoryLimitMb = parsedMem;
  }

  const rawCpu = body?.cpu_limit ?? body?.cpuLimit;
  let cpuLimit = null;
  if (rawCpu !== undefined && rawCpu !== null && rawCpu !== '') {
    const parsedCpu = Number.parseFloat(rawCpu);
    if (!Number.isFinite(parsedCpu) || parsedCpu < 0.1 || parsedCpu > 16) {
      throw new Error('CPU limit must be between 0.1 and 16 cores.');
    }
    cpuLimit = Math.round(parsedCpu * 100) / 100;
  }

  const rawHealth = body?.health_check_path ?? body?.healthCheckPath;
  let healthCheckPath = '';
  if (typeof rawHealth === 'string' && rawHealth.trim()) {
    const trimmed = rawHealth.trim();
    if (!trimmed.startsWith('/') || /\s/.test(trimmed) || trimmed.length > 120) {
      throw new Error('Health check path must start with / (e.g. /health) and contain no spaces.');
    }
    healthCheckPath = trimmed;
  }

  return { memoryLimitMb, cpuLimit, healthCheckPath };
}

function parseEnvVarsInput(rawEnv) {
  if (rawEnv === undefined || rawEnv === null || rawEnv === '') return {};
  const parsed = typeof rawEnv === 'string' ? JSON.parse(rawEnv) : rawEnv;
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('env_vars must be a valid JSON object.');
  }

  const sanitized = {};
  for (const [key, val] of Object.entries(parsed)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
    if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(key)) {
      throw new Error(`Invalid environment variable key '${key}'. Use letters, numbers, and underscores only.`);
    }
    const strVal = String(val ?? '');
    if (/[\r\n\0]/.test(strVal)) {
      throw new Error(`Environment variable '${key}' contains invalid newline or null characters.`);
    }
    sanitized[key] = strVal;
  }
  return sanitized;
}

async function parseAppPayload(sql, body, existingApp = null) {
  const nameRaw = body.name ?? existingApp?.name;
  const repoRaw = body.repo_url ?? body.repoUrl ?? existingApp?.repo_url;
  const appTypeRaw = String(body.app_type ?? body.appType ?? existingApp?.app_type ?? 'web').trim().toLowerCase();
  if (!ALLOWED_APP_TYPES.has(appTypeRaw)) {
    throw new Error(`Invalid app_type '${appTypeRaw}'. Allowed: web, worker, cron, compose.`);
  }

  const safeName = sanitizeName(String(nameRaw || ''));
  if (!safeName) throw new Error('Invalid app name. Use only lowercase letters, numbers, and hyphens (max 50 chars).');

  const safeRepoUrl = sanitizeRepoUrl(String(repoRaw || ''));
  if (!safeRepoUrl) throw new Error('Invalid repo URL. Only https://github.com/, https://gitlab.com/, and https://bitbucket.org/ URLs are allowed.');

  const portInput = body.port !== undefined ? body.port : existingApp?.port;
  let safePort = null;
  if (appTypeRaw === 'web') {
    if (portInput === undefined || portInput === null || portInput === '') {
      throw new Error('Port (1024-65535) is required for web applications.');
    }
    safePort = sanitizePort(portInput);
    if (!safePort) throw new Error('Invalid port. Must be an integer between 1024 and 65535.');
  } else if (portInput !== undefined && portInput !== null && portInput !== '') {
    safePort = sanitizePort(portInput);
    if (!safePort) throw new Error('Optional port must be an integer between 1024 and 65535.');
  }

  const rawBranch = body.branch !== undefined ? body.branch : existingApp?.branch;
  const safeBranch = rawBranch
    ? String(rawBranch).replace(/[^a-zA-Z0-9._\-\/]/g, '').slice(0, 100) || 'main'
    : 'main';

  const dfInput = body.dockerfile_path ?? body.dockerfilePath ?? existingApp?.dockerfile_path ?? 'Dockerfile';
  const safeDockerfilePath = sanitizeDockerfilePath(String(dfInput || 'Dockerfile'));
  if (!safeDockerfilePath) throw new Error('Invalid dockerfile_path. Path traversal is not allowed.');

  const rootDirInput = body.root_directory !== undefined || body.rootDirectory !== undefined
    ? (body.root_directory ?? body.rootDirectory)
    : (existingApp?.root_directory ?? '');
  const rootDirectory = sanitizeSubdirPath(String(rootDirInput || ''));
  if (rootDirectory === null) throw new Error('Invalid monorepo root_directory path.');

  const composeRaw = body.compose_path !== undefined || body.composePath !== undefined
    ? (body.compose_path ?? body.composePath)
    : (existingApp?.compose_path ?? '');
  const composePath = String(composeRaw || '').trim()
    ? sanitizeDockerfilePath(String(composeRaw).trim())
    : '';
  if (composePath === null) throw new Error('Invalid compose_path.');

  const preStartRaw = body.pre_start_command !== undefined || body.preStartCommand !== undefined
    ? (body.pre_start_command ?? body.preStartCommand)
    : (existingApp?.pre_start_command ?? '');
  const preStartCommand = sanitizeShellHook(preStartRaw);
  if (preStartCommand === null) throw new Error('Invalid pre_start_command.');

  const startCmdRaw = body.start_command !== undefined || body.startCommand !== undefined
    ? (body.start_command ?? body.startCommand)
    : (existingApp?.start_command ?? '');
  const startCommand = sanitizeShellHook(startCmdRaw);
  if (startCommand === null) throw new Error('Invalid start_command.');

  const cronRaw = body.cron_schedule !== undefined || body.cronSchedule !== undefined
    ? (body.cron_schedule ?? body.cronSchedule)
    : (existingApp?.cron_schedule ?? '');
  const cronTrimmed = String(cronRaw || '').trim();
  let cronSchedule = '';
  if (cronTrimmed) {
    if (!isValidCronExpression(cronTrimmed)) {
      throw new Error('Invalid cron_schedule (use 5-field cron like "0 * * * *" or @hourly/@daily).');
    }
    cronSchedule = normalizeCronExpression(cronTrimmed);
  }

  let replicas = Number(existingApp?.replicas || 1);
  if (body.replicas !== undefined) {
    const r = Number.parseInt(body.replicas, 10);
    if (!Number.isInteger(r) || r < 1 || r > 10) throw new Error('Replicas must be an integer between 1 and 10.');
    replicas = r;
  }
  if (appTypeRaw === 'cron' || appTypeRaw === 'compose') replicas = 1;

  const autoRollback = body.auto_rollback !== undefined || body.autoRollback !== undefined
    ? Boolean(body.auto_rollback ?? body.autoRollback)
    : (existingApp ? existingApp.auto_rollback !== false : true);

  const previewEnabled = body.preview_enabled !== undefined || body.previewEnabled !== undefined
    ? Boolean(body.preview_enabled ?? body.previewEnabled)
    : Boolean(existingApp?.preview_enabled);

  const rawPrevDomain = body.preview_domain_base !== undefined || body.previewDomainBase !== undefined
    ? String(body.preview_domain_base ?? body.previewDomainBase ?? '').trim()
    : (existingApp?.preview_domain_base || '');
  let previewDomainBase = '';
  if (rawPrevDomain) {
    previewDomainBase = sanitizeDomain(rawPrevDomain);
    if (!previewDomainBase) throw new Error('Invalid preview_domain_base domain.');
  }

  const rawNodeId = body.target_node_id !== undefined || body.targetNodeId !== undefined
    ? (body.target_node_id ?? body.targetNodeId)
    : existingApp?.target_node_id;
  let targetNodeId = null;
  if (rawNodeId !== undefined && rawNodeId !== null && rawNodeId !== '') {
    const nid = parseId(String(rawNodeId));
    if (!nid) throw new Error('Invalid target_node_id.');
    const nodeRows = await sql`SELECT id FROM cluster_nodes WHERE id = ${nid}`;
    if (!nodeRows[0]) throw new Error('Selected worker node does not exist.');
    targetNodeId = nid;
  }

  let envVarsObj = existingApp && typeof existingApp.env_vars === 'object' && existingApp.env_vars !== null
    ? { ...existingApp.env_vars }
    : {};
  const envVarsInput = body.env_vars ?? body.envVars;
  if (envVarsInput !== undefined) {
    const parsedNext = parseEnvVarsInput(envVarsInput);
    const merged = {};
    for (const [k, v] of Object.entries(parsedNext)) {
      merged[k] = v === '[REDACTED]' && envVarsObj[k] !== undefined ? envVarsObj[k] : v;
    }
    envVarsObj = merged;
  }

  const volumesArr = body.volumes !== undefined
    ? parseVolumesInput(body.volumes)
    : (existingApp ? parseJsonArrayField(existingApp.volumes) : []);

  const overrides = parseResourceOverrides({
    memory_limit_mb: body.memory_limit_mb !== undefined || body.memoryLimitMb !== undefined
      ? (body.memory_limit_mb ?? body.memoryLimitMb)
      : existingApp?.memory_limit_mb,
    cpu_limit: body.cpu_limit !== undefined || body.cpuLimit !== undefined
      ? (body.cpu_limit ?? body.cpuLimit)
      : existingApp?.cpu_limit,
    health_check_path: body.health_check_path !== undefined || body.healthCheckPath !== undefined
      ? (body.health_check_path ?? body.healthCheckPath)
      : existingApp?.health_check_path,
  });

  const githubTokenInput = body.github_token ?? body.githubToken;
  let encryptedToken = existingApp?.github_token || null;
  if (typeof githubTokenInput === 'string' && githubTokenInput.trim()) {
    encryptedToken = encryptSecret(githubTokenInput.trim());
  }

  const projectTypeInput = body.project_type ?? body.projectType ?? existingApp?.project_type ?? 'auto';
  const safeProjectType = typeof projectTypeInput === 'string'
    ? projectTypeInput.toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 30) || 'auto'
    : 'auto';

  return {
    safeName,
    safeRepoUrl,
    safeBranch,
    safeDockerfilePath,
    safePort,
    envVarsObj,
    encryptedToken,
    safeProjectType,
    volumesArr,
    overrides,
    appType: appTypeRaw,
    rootDirectory,
    composePath,
    preStartCommand,
    startCommand,
    cronSchedule,
    replicas,
    autoRollback,
    previewEnabled,
    previewDomainBase,
    targetNodeId,
  };
}

router.get('/', async (req, res) => {
  try {
    const sql = getDb();
    const apps = await sql`
      SELECT a.*,
        cn.name AS target_node_name,
        cn.public_ip AS target_node_ip,
        (SELECT status     FROM deployments WHERE app_id = a.id ORDER BY id DESC LIMIT 1) AS last_deployment_status,
        (SELECT started_at FROM deployments WHERE app_id = a.id ORDER BY id DESC LIMIT 1) AS last_deployed_at,
        (SELECT commit_sha FROM deployments WHERE app_id = a.id ORDER BY id DESC LIMIT 1) AS last_commit_sha,
        COALESCE(
          (SELECT json_agg(json_build_object('id', d.id, 'domain', d.domain, 'ssl_enabled', d.ssl_enabled) ORDER BY d.created_at ASC)
           FROM domains d WHERE d.app_id = a.id),
          '[]'::json
        ) AS domains
      FROM applications a
      LEFT JOIN cluster_nodes cn ON cn.id = a.target_node_id
      ORDER BY a.created_at DESC
    `;
    return res.json(apps.map((a) => serializeApp(a, req.user?.role)));
  } catch (err) {
    console.error('[Apps] List error:', err.message);
    return res.status(500).json({ error: 'Failed to fetch applications.' });
  }
});

router.get('/stats/summary', async (_req, res) => {
  try {
    const sql = getDb();
    const apps = await sql`
      SELECT id, name, container_id, status, app_type, replica_containers, target_node_id
      FROM applications
      WHERE status = 'running'
    `;
    const entries = await Promise.all(
      apps.map(async (app) => {
        const stats = app.target_node_id
          ? await getRemoteAppStats(app).catch(() => ({ available: false, running: false }))
          : await getContainerStats(app).catch(() => ({ available: false, running: false }));
        return [app.id, stats];
      })
    );
    return res.json(Object.fromEntries(entries));
  } catch (err) {
    console.error('[Apps] Stats summary error:', err.message);
    return res.status(500).json({ error: 'Failed to fetch container metrics summary.' });
  }
});

router.post('/', requireRole('admin', 'operator'), async (req, res) => {
  try {
    const sql = getDb();
    const cfg = await parseAppPayload(sql, req.body || {});
    const rows = await sql`
      INSERT INTO applications (
        name, repo_url, branch, dockerfile_path, port, env_vars, github_token, project_type,
        memory_limit_mb, cpu_limit, health_check_path, volumes,
        app_type, root_directory, pre_start_command, start_command, cron_schedule,
        compose_path, replicas, auto_rollback, preview_enabled, preview_domain_base, target_node_id
      )
      VALUES (
        ${cfg.safeName}, ${cfg.safeRepoUrl}, ${cfg.safeBranch}, ${cfg.safeDockerfilePath}, ${cfg.safePort},
        ${JSON.stringify(cfg.envVarsObj)}::jsonb, ${cfg.encryptedToken}, ${cfg.safeProjectType},
        ${cfg.overrides.memoryLimitMb}, ${cfg.overrides.cpuLimit}, ${cfg.overrides.healthCheckPath},
        ${JSON.stringify(cfg.volumesArr)}::jsonb,
        ${cfg.appType}, ${cfg.rootDirectory}, ${cfg.preStartCommand}, ${cfg.startCommand}, ${cfg.cronSchedule},
        ${cfg.composePath}, ${cfg.replicas}, ${cfg.autoRollback}, ${cfg.previewEnabled},
        ${cfg.previewDomainBase}, ${cfg.targetNodeId}
      )
      RETURNING *
    `;
    const created = serializeApp(rows[0]);
    broadcast({ type: 'apps:changed', action: 'created', appId: created.id, appName: created.name });
    void recordAudit({
      req,
      action: 'app.create',
      targetType: 'application',
      targetId: created.id,
      targetName: created.name,
      details: { appType: cfg.appType, branch: created.branch, port: created.port },
    });
    return res.status(201).json(created);
  } catch (err) {
    if (err.code === '23505' || err.message?.includes('unique') || err.message?.includes('duplicate')) {
      return res.status(409).json({ error: 'An application with that name already exists.' });
    }
    return res.status(400).json({ error: err.message || 'Failed to create application.' });
  }
});

router.get('/:id', async (req, res) => {
  const appId = parseId(req.params.id);
  if (!appId) return res.status(400).json({ error: 'Invalid application ID.' });

  try {
    const sql = getDb();
    const rows = await sql`
      SELECT a.*,
        cn.name AS target_node_name,
        cn.public_ip AS target_node_ip,
        (SELECT status     FROM deployments WHERE app_id = a.id ORDER BY id DESC LIMIT 1) AS last_deployment_status,
        (SELECT started_at FROM deployments WHERE app_id = a.id ORDER BY id DESC LIMIT 1) AS last_deployed_at,
        (SELECT commit_sha FROM deployments WHERE app_id = a.id ORDER BY id DESC LIMIT 1) AS last_commit_sha,
        COALESCE(
          (SELECT json_agg(json_build_object('id', d.id, 'domain', d.domain, 'ssl_enabled', d.ssl_enabled) ORDER BY d.created_at ASC)
           FROM domains d WHERE d.app_id = a.id),
          '[]'::json
        ) AS domains
      FROM applications a
      LEFT JOIN cluster_nodes cn ON cn.id = a.target_node_id
      WHERE a.id = ${appId}
    `;
    if (!rows[0]) return res.status(404).json({ error: 'Application not found.' });

    const deployments = await sql`
      SELECT * FROM deployments WHERE app_id = ${appId} ORDER BY id DESC LIMIT 15
    `;
    return res.json({ ...serializeApp(rows[0], req.user?.role), deployments });
  } catch (err) {
    console.error('[Apps] Get error:', err.message);
    return res.status(500).json({ error: 'Failed to fetch application.' });
  }
});

router.put('/:id', requireRole('admin', 'operator'), async (req, res) => {
  const appId = parseId(req.params.id);
  if (!appId) return res.status(400).json({ error: 'Invalid application ID.' });

  try {
    const sql = getDb();
    const rows = await sql`SELECT * FROM applications WHERE id = ${appId}`;
    if (!rows[0]) return res.status(404).json({ error: 'Application not found.' });
    const app = rows[0];

    const cfg = await parseAppPayload(sql, req.body || {}, app);
    const updated = await sql`
      UPDATE applications
      SET name = ${cfg.safeName}, repo_url = ${cfg.safeRepoUrl}, branch = ${cfg.safeBranch},
          dockerfile_path = ${cfg.safeDockerfilePath}, port = ${cfg.safePort},
          env_vars = ${JSON.stringify(cfg.envVarsObj)}::jsonb,
          github_token = ${cfg.encryptedToken},
          project_type = ${cfg.safeProjectType},
          memory_limit_mb = ${cfg.overrides.memoryLimitMb},
          cpu_limit = ${cfg.overrides.cpuLimit},
          health_check_path = ${cfg.overrides.healthCheckPath},
          volumes = ${JSON.stringify(cfg.volumesArr)}::jsonb,
          app_type = ${cfg.appType},
          root_directory = ${cfg.rootDirectory},
          pre_start_command = ${cfg.preStartCommand},
          start_command = ${cfg.startCommand},
          cron_schedule = ${cfg.cronSchedule},
          compose_path = ${cfg.composePath},
          replicas = ${cfg.replicas},
          auto_rollback = ${cfg.autoRollback},
          preview_enabled = ${cfg.previewEnabled},
          preview_domain_base = ${cfg.previewDomainBase},
          target_node_id = ${cfg.targetNodeId},
          updated_at = NOW()
      WHERE id = ${app.id}
      RETURNING *
    `;
    const result = serializeApp(updated[0]);
    if (cfg.safePort && cfg.safePort !== app.port) {
      const appDomains = await sql`SELECT id, domain FROM domains WHERE app_id = ${app.id}`;
      for (const d of appDomains) {
        syncDomainNginxConfig({ domain: d.domain, port: cfg.safePort, appName: result.name }).catch(() => {});
      }
    }
    broadcast({ type: 'apps:changed', action: 'updated', appId: result.id, appName: result.name });
    void recordAudit({
      req,
      action: 'app.update',
      targetType: 'application',
      targetId: result.id,
      targetName: result.name,
      details: { appType: cfg.appType, branch: result.branch, port: result.port, replicas: cfg.replicas },
    });
    return res.json(result);
  } catch (err) {
    if (err.code === '23505' || err.message?.includes('unique') || err.message?.includes('duplicate')) {
      return res.status(409).json({ error: 'An application with that name already exists.' });
    }
    return res.status(400).json({ error: err.message || 'Failed to update application.' });
  }
});

router.post('/:id/scale', requireRole('admin', 'operator'), async (req, res) => {
  const appId = parseId(req.params.id);
  if (!appId) return res.status(400).json({ error: 'Invalid application ID.' });

  try {
    const sql = getDb();
    const rows = await sql`SELECT * FROM applications WHERE id = ${appId}`;
    if (!rows[0]) return res.status(404).json({ error: 'Application not found.' });
    const targetReplicas = Number.parseInt(req.body?.replicas, 10);
    if (!Number.isInteger(targetReplicas) || targetReplicas < 1 || targetReplicas > 10) {
      return res.status(400).json({ error: 'Replicas must be an integer between 1 and 10.' });
    }

    const out = await scaleAppReplicas(rows[0], targetReplicas, req.user);
    return res.json({
      message: out.appliedImmediately
        ? `Scaled '${rows[0].name}' live to ${out.replicas} replica(s).`
        : `Updated replica target to ${out.replicas}; will apply on next deploy.`,
      ...out,
    });
  } catch (err) {
    return res.status(400).json({ error: err.message || 'Failed to scale replicas.' });
  }
});

router.get('/:id/previews', async (req, res) => {
  const appId = parseId(req.params.id);
  if (!appId) return res.status(400).json({ error: 'Invalid application ID.' });
  try {
    const list = await listAppPreviews(appId);
    return res.json(list);
  } catch (err) {
    return res.status(500).json({ error: 'Failed to load preview environments.' });
  }
});

router.post('/:id/previews', requireRole('admin', 'operator'), async (req, res) => {
  const appId = parseId(req.params.id);
  if (!appId) return res.status(400).json({ error: 'Invalid application ID.' });

  const branch = String(req.body?.branch || '').trim();
  const prNumber = req.body?.prNumber ? parseId(req.body.prNumber) : null;
  if (!branch) return res.status(400).json({ error: 'Branch name is required to create a preview environment.' });

  try {
    const sql = getDb();
    const rows = await sql`SELECT * FROM applications WHERE id = ${appId}`;
    if (!rows[0]) return res.status(404).json({ error: 'Application not found.' });

    const preview = await deployPreviewEnvironment({
      app: rows[0],
      prNumber,
      branch,
      sourceRepoUrl: rows[0].repo_url,
    });
    void recordAudit({
      req,
      action: 'app.preview_deploy',
      targetType: 'application',
      targetId: appId,
      targetName: rows[0].name,
      details: { branch, prNumber, previewId: preview.id },
    });
    return res.status(201).json(preview);
  } catch (err) {
    return res.status(400).json({ error: err.message || 'Failed to deploy preview environment.' });
  }
});

router.delete('/:id/previews/:previewId', requireRole('admin', 'operator'), async (req, res) => {
  const previewId = parseId(req.params.previewId);
  if (!previewId) return res.status(400).json({ error: 'Invalid preview ID.' });

  try {
    await destroyPreviewEnvironment(previewId);
    return res.json({ message: 'Preview environment destroyed.' });
  } catch (err) {
    return res.status(404).json({ error: err.message || 'Preview environment not found.' });
  }
});

router.delete('/:id', requireRole('admin', 'operator'), async (req, res) => {
  const appId = parseId(req.params.id);
  if (!appId) return res.status(400).json({ error: 'Invalid application ID.' });

  try {
    const sql = getDb();
    const rows = await sql`SELECT * FROM applications WHERE id = ${appId}`;
    if (!rows[0]) return res.status(404).json({ error: 'Application not found.' });
    const app = rows[0];

    const previews = await sql`SELECT id FROM preview_environments WHERE app_id = ${app.id}`.catch(() => []);
    for (const p of previews) {
      await destroyPreviewEnvironment(p.id).catch(() => {});
    }

    if (app.target_node_id) {
      const { controlRemoteApp } = await import('../services/nodeClient.js');
      await controlRemoteApp(app, 'cleanup').catch(() => {});
    } else if (app.container_id || app.app_type === 'compose' || (app.status && app.status !== 'stopped')) {
      await cleanupContainer(app).catch((err) => {
        console.warn('[Apps] Container cleanup warning:', err.message);
      });
    }

    try {
      const reposPath = process.env.REPOS_PATH || './data/repos';
      const safeName = sanitizeName(app.name);
      if (safeName) {
        rmSync(join(reposPath, safeName), { recursive: true, force: true });
      }
    } catch (err) {
      console.warn('[Apps] Repo dir cleanup warning:', err.message);
    }

    const appDomains = await sql`SELECT domain FROM domains WHERE app_id = ${app.id}`;
    for (const d of appDomains) {
      await removeDomainNginxConfig(d.domain).catch(() => {});
    }

    await sql`DELETE FROM applications WHERE id = ${app.id}`;
    broadcast({ type: 'apps:changed', action: 'deleted', appId: app.id, appName: app.name });
    void recordAudit({
      req,
      action: 'app.delete',
      targetType: 'application',
      targetId: app.id,
      targetName: app.name,
    });
    return res.json({ message: `Application '${app.name}' deleted.` });
  } catch (err) {
    console.error('[Apps] Delete error:', err.message);
    return res.status(500).json({ error: 'Failed to delete application.' });
  }
});

export default router;
