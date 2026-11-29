import { simpleGit } from 'simple-git';
import tar from 'tar-fs';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { getDb } from '../db/database.js';
import { decryptSecret } from '../utils/crypto.js';
import { sanitizeDomain, sanitizeName } from '../utils/sanitize.js';
import { broadcast } from './ws.js';
import { detectProjectFromDir } from './projectDetector.js';
import { getPlatformSettings } from './settingsService.js';
import {
  docker,
  SHARED_DOCKER_NETWORK,
  allocateHostPort,
  buildAuthenticatedRepoUrl,
  ensureDockerNetwork,
  probeHttpHealth,
} from './docker.js';
import { syncDomainNginxConfig, removeDomainNginxConfig, getServerPublicIps } from './domainManager.js';

function streamBuildQuiet(buildStream) {
  return new Promise((resolve, reject) => {
    docker.modem.followProgress(buildStream, (err) => {
      if (err) return reject(err);
      resolve();
    });
  });
}

function buildPreviewSlug(prNumber, branch) {
  if (prNumber) return `pr-${prNumber}`;
  const cleaned = String(branch || 'preview').toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24);
  return cleaned || 'branch';
}

export async function listAppPreviews(appId) {
  const sql = getDb();
  const [rows, ips] = await Promise.all([
    sql`SELECT * FROM preview_environments WHERE app_id = ${appId} ORDER BY updated_at DESC, id DESC`,
    getServerPublicIps().catch(() => ({ publicIpv4: null, localIpv4: 'localhost' })),
  ]);
  const publicHost = ips.publicIpv4 || ips.localIpv4 || 'localhost';
  return rows.map((p) => ({
    ...p,
    access_url: p.domain
      ? `http://${p.domain}`
      : (p.host_port ? `http://${publicHost}:${p.host_port}` : null),
  }));
}

export async function deployPreviewEnvironment({
  app,
  prNumber = null,
  branch,
  sourceRepoUrl = '',
  commitSha = null,
}) {
  const sql = getDb();
  const safeName = sanitizeName(app.name);
  if (!safeName) throw new Error('Invalid parent application name.');
  const cleanBranch = String(branch || '').replace(/[^a-zA-Z0-9._\-\/]/g, '').slice(0, 120);
  if (!cleanBranch) throw new Error('Preview branch name is required.');

  const slug = buildPreviewSlug(prNumber, cleanBranch);
  const existing = prNumber
    ? await sql`SELECT * FROM preview_environments WHERE app_id = ${app.id} AND pr_number = ${prNumber} LIMIT 1`
    : await sql`SELECT * FROM preview_environments WHERE app_id = ${app.id} AND branch = ${cleanBranch} AND pr_number IS NULL LIMIT 1`;

  let previewRow = existing[0];
  let hostPort = previewRow?.host_port ? Number(previewRow.host_port) : null;
  if (!hostPort) {
    hostPort = await allocateHostPort(sql, { start: 32000, end: 39999, host: '0.0.0.0' });
  }

  const platformSettings = await getPlatformSettings().catch(() => ({}));
  const baseDomain = app.preview_domain_base || platformSettings.preview_domain_base || '';
  const candidateDomain = baseDomain ? sanitizeDomain(`${slug}-${safeName}.${baseDomain}`) : null;
  const domain = previewRow?.domain || candidateDomain || null;

  if (!previewRow) {
    const ins = await sql`
      INSERT INTO preview_environments (
        app_id, target_node_id, pr_number, branch, source_repo_url, commit_sha, host_port, domain, status
      )
      VALUES (
        ${app.id}, ${app.target_node_id || null}, ${prNumber || null}, ${cleanBranch},
        ${sourceRepoUrl || app.repo_url}, ${commitSha}, ${hostPort}, ${domain}, 'deploying'
      )
      RETURNING *
    `;
    previewRow = ins[0];
  } else {
    const upd = await sql`
      UPDATE preview_environments
      SET branch = ${cleanBranch},
          source_repo_url = ${sourceRepoUrl || previewRow.source_repo_url || app.repo_url},
          commit_sha = ${commitSha || previewRow.commit_sha},
          host_port = ${hostPort},
          domain = ${domain},
          status = 'deploying',
          last_error = '',
          updated_at = NOW()
      WHERE id = ${previewRow.id}
      RETURNING *
    `;
    previewRow = upd[0];
  }

  broadcast({ type: 'previews:changed', appId: app.id, previewId: previewRow.id, status: 'deploying' });

  const reposPath = process.env.REPOS_PATH || './data/repos';
  const previewDir = join(reposPath, '.previews', safeName, slug);
  const imageTag = `paasbydeeep-prev-${safeName}-${slug}:latest`;
  const containerName = `paasbydeeep-prev-${safeName}-${slug}`;

  try {
    const envVarsObj = typeof app.env_vars === 'object' && app.env_vars !== null ? { ...app.env_vars } : {};
    const storedToken = decryptSecret(app.github_token);
    let githubToken = storedToken || envVarsObj.GITHUB_TOKEN || envVarsObj.GH_TOKEN || null;
    if (!githubToken && (sourceRepoUrl || app.repo_url).startsWith('https://github.com/')) {
      const connRows = await sql`SELECT access_token FROM github_connections ORDER BY updated_at DESC LIMIT 1`;
      if (connRows[0]?.access_token) githubToken = decryptSecret(connRows[0].access_token);
    }

    const repoTarget = sourceRepoUrl || app.repo_url;
    const authUrl = buildAuthenticatedRepoUrl(repoTarget, githubToken);

    if (existsSync(previewDir)) {
      rmSync(previewDir, { recursive: true, force: true });
    }
    mkdirSync(previewDir, { recursive: true });
    await simpleGit().clone(authUrl, previewDir, ['--branch', cleanBranch, '--depth', '1']);

    let resolvedSha = commitSha;
    try {
      const sha = (await simpleGit(previewDir).revparse(['HEAD'])).trim();
      if (sha) resolvedSha = sha;
    } catch {
    }

    const detected = detectProjectFromDir(previewDir, app.dockerfile_path, app.root_directory || '', app.compose_path || '');
    const buildContext = detected.buildContextPath || previewDir;
    let buildDf = app.dockerfile_path || 'Dockerfile';
    let tempDf = null;

    if (!detected.hasDockerfile) {
      if (!detected.dockerfileContent) {
        throw new Error('Could not detect project type or find Dockerfile for preview environment.');
      }
      buildDf = '.paasbydeeep.Dockerfile';
      tempDf = join(buildContext, buildDf);
      writeFileSync(tempDf, detected.dockerfileContent, 'utf8');
    }

    const tarStream = tar.pack(buildContext);
    try {
      const buildStream = await docker.buildImage(tarStream, { t: imageTag, dockerfile: buildDf });
      await streamBuildQuiet(buildStream);
    } finally {
      if (tempDf) rmSync(tempDf, { force: true });
    }

    try {
      const stale = docker.getContainer(containerName);
      const staleInfo = await stale.inspect();
      if (staleInfo.State?.Running) await stale.stop({ t: 5 }).catch(() => {});
      await stale.remove({ force: true }).catch(() => {});
    } catch {
    }

    const networkReady = await ensureDockerNetwork();
    const runtimeEnv = { ...envVarsObj, PAASBYDEEP_PREVIEW: 'true' };
    const containerPort = String(runtimeEnv.PORT || app.port || 3000);
    runtimeEnv.PORT = containerPort;
    const memMb = Math.max(128, Math.min(Number(app.memory_limit_mb) || Number(platformSettings.default_memory_mb) || 512, 2048));
    const portKey = `${containerPort}/tcp`;

    const createCfg = {
      name: containerName,
      Image: imageTag,
      Env: Object.entries(runtimeEnv).map(([k, v]) => `${k}=${v}`),
      ExposedPorts: { [portKey]: {} },
      Labels: {
        'paasbydeeep.app_id': String(app.id),
        'paasbydeeep.role': 'preview',
        'paasbydeeep.preview_id': String(previewRow.id),
      },
      HostConfig: {
        Privileged: false,
        SecurityOpt: ['no-new-privileges:true'],
        Memory: memMb * 1024 * 1024,
        RestartPolicy: { Name: 'unless-stopped' },
        PortBindings: { [portKey]: [{ HostIp: '0.0.0.0', HostPort: String(hostPort) }] },
      },
      ...(networkReady ? { NetworkingConfig: { EndpointsConfig: { [SHARED_DOCKER_NETWORK]: {} } } } : {}),
    };
    if (app.start_command && String(app.start_command).trim()) {
      createCfg.Cmd = ['/bin/sh', '-c', String(app.start_command).trim()];
    }

    const container = await docker.createContainer(createCfg);
    await container.start();
    const info = await container.inspect();

    let healthStatus = 'unknown';
    if (app.health_check_path && app.health_check_path.startsWith('/')) {
      const resHealth = await probeHttpHealth(hostPort, app.health_check_path, 12000);
      healthStatus = resHealth.status;
    }

    let nginxConfigured = false;
    if (domain) {
      try {
        const syncRes = await syncDomainNginxConfig({ domain, port: hostPort, appName: `${app.name} (${slug})` });
        nginxConfigured = Boolean(syncRes.configured);
      } catch {
      }
    }

    const done = await sql`
      UPDATE preview_environments
      SET container_id = ${info.Id},
          commit_sha = ${resolvedSha},
          image_tag = ${imageTag},
          host_port = ${hostPort},
          domain = ${domain},
          nginx_configured = ${nginxConfigured},
          status = 'running',
          health_status = ${healthStatus},
          last_error = '',
          updated_at = NOW()
      WHERE id = ${previewRow.id}
      RETURNING *
    `;

    broadcast({ type: 'previews:changed', appId: app.id, previewId: previewRow.id, status: 'running' });
    return done[0];
  } catch (err) {
    await sql`
      UPDATE preview_environments
      SET status = 'failed',
          last_error = ${String(err.message || 'Preview deploy failed').slice(0, 500)},
          updated_at = NOW()
      WHERE id = ${previewRow.id}
    `;
    broadcast({ type: 'previews:changed', appId: app.id, previewId: previewRow.id, status: 'failed' });
    throw err;
  }
}

export async function destroyPreviewEnvironment(previewId) {
  const sql = getDb();
  const rows = await sql`
    SELECT p.*, a.name AS app_name
    FROM preview_environments p
    JOIN applications a ON a.id = p.app_id
    WHERE p.id = ${previewId}
  `;
  if (!rows[0]) throw new Error('Preview environment not found.');
  const prev = rows[0];
  const safeName = sanitizeName(prev.app_name);
  const slug = buildPreviewSlug(prev.pr_number, prev.branch);

  if (prev.container_id) {
    try {
      const c = docker.getContainer(prev.container_id);
      await c.stop({ t: 5 }).catch(() => {});
      await c.remove({ force: true }).catch(() => {});
    } catch {
    }
  }
  if (safeName) {
    try {
      await docker.getContainer(`paasbydeeep-prev-${safeName}-${slug}`).remove({ force: true }).catch(() => {});
    } catch {
    }
    try {
      const previewDir = join(process.env.REPOS_PATH || './data/repos', '.previews', safeName, slug);
      rmSync(previewDir, { recursive: true, force: true });
    } catch {
    }
  }
  if (prev.image_tag) {
    await docker.getImage(prev.image_tag).remove({ force: true }).catch(() => {});
  }
  if (prev.domain) {
    await removeDomainNginxConfig(prev.domain).catch(() => {});
  }

  await sql`DELETE FROM preview_environments WHERE id = ${previewId}`;
  broadcast({ type: 'previews:changed', appId: prev.app_id, previewId, status: 'deleted' });
  return prev;
}

export async function destroyPreviewByPrNumber(appId, prNumber) {
  const sql = getDb();
  const rows = await sql`
    SELECT id FROM preview_environments WHERE app_id = ${appId} AND pr_number = ${prNumber}
  `;
  for (const row of rows) {
    await destroyPreviewEnvironment(row.id).catch(() => {});
  }
}
