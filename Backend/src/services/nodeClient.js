import { getDb } from '../db/database.js';
import { decryptSecret } from '../utils/crypto.js';
import { getPlatformSettings } from './settingsService.js';
import { broadcast } from './ws.js';
import { appendLog, appendRawLog, buildAuthenticatedRepoUrl, redactSecrets } from './docker.js';

async function getNodeRecord(nodeId) {
  const sql = getDb();
  const rows = await sql`SELECT * FROM cluster_nodes WHERE id = ${nodeId}`;
  if (!rows[0]) throw new Error(`Worker node #${nodeId} not found.`);
  const node = rows[0];
  return {
    ...node,
    authToken: decryptSecret(node.auth_token_enc) || '',
  };
}

export async function probeWorkerNode(nodeRow) {
  const token = nodeRow.authToken || decryptSecret(nodeRow.auth_token_enc) || '';
  const url = `${String(nodeRow.agent_url).replace(/\/+$/, '')}/agent/health`;
  const sql = getDb();

  try {
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(5000),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);

    const updated = await sql`
      UPDATE cluster_nodes
      SET status = CASE WHEN status = 'draining' THEN 'draining' ELSE 'online' END,
          last_error = '',
          last_heartbeat_at = NOW(),
          metrics = ${JSON.stringify(data.metrics || {})}::jsonb,
          docker_version = ${String(data.dockerVersion || '')},
          updated_at = NOW()
      WHERE id = ${nodeRow.id}
      RETURNING id, name, agent_url, public_ip, role, status, last_error, last_heartbeat_at, metrics, docker_version, created_at
    `;
    return { reachable: true, node: updated[0] };
  } catch (err) {
    const updated = await sql`
      UPDATE cluster_nodes
      SET status = CASE WHEN status = 'draining' THEN 'draining' ELSE 'offline' END,
          last_error = ${String(err.message || 'Unreachable').slice(0, 300)},
          updated_at = NOW()
      WHERE id = ${nodeRow.id}
      RETURNING id, name, agent_url, public_ip, role, status, last_error, last_heartbeat_at, metrics, docker_version, created_at
    `;
    return { reachable: false, error: err.message, node: updated[0] };
  }
}

export async function probeAllWorkerNodes() {
  try {
    const sql = getDb();
    const nodes = await sql`SELECT * FROM cluster_nodes`;
    await Promise.all(nodes.map((n) => probeWorkerNode(n)));
  } catch {
  }
}

async function callNodeJson(nodeId, path, body = {}) {
  const node = await getNodeRecord(nodeId);
  const res = await fetch(`${node.agent_url.replace(/\/+$/, '')}${path}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${node.authToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Worker node returned HTTP ${res.status}`);
  return data;
}

export async function deployRemoteApp({ sql, app, deploymentId, triggeredBy, commitSha, logsRef, logCtx, signal }) {
  const node = await getNodeRecord(app.target_node_id);
  const platformSettings = await getPlatformSettings().catch(() => ({}));
  const envVarsObj = typeof app.env_vars === 'object' && app.env_vars !== null ? { ...app.env_vars } : {};

  await sql`UPDATE deployments SET status = 'running' WHERE id = ${deploymentId}`;
  await sql`UPDATE applications SET status = 'deploying', updated_at = NOW() WHERE id = ${app.id}`;
  broadcast({ type: 'deploy:status', appId: app.id, appName: app.name, deploymentId, status: 'running', resetLogs: true });
  broadcast({ type: 'app:status', appId: app.id, appName: app.name, status: 'deploying' });

  appendLog(logsRef, `=== Remote Deployment #${deploymentId} on node '${node.name}' (${node.agent_url}) ===`, logCtx);

  const storedToken = decryptSecret(app.github_token);
  let githubToken = storedToken || envVarsObj.GITHUB_TOKEN || envVarsObj.GH_TOKEN || null;
  if (!githubToken && app.repo_url.startsWith('https://github.com/')) {
    const connRows = await sql`SELECT access_token FROM github_connections ORDER BY updated_at DESC LIMIT 1`;
    if (connRows[0]?.access_token) githubToken = decryptSecret(connRows[0].access_token);
  }
  const authRepoUrl = buildAuthenticatedRepoUrl(app.repo_url, githubToken);

  try {
    const res = await fetch(`${node.agent_url.replace(/\/+$/, '')}/agent/deploy`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${node.authToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ app, deploymentId, triggeredBy, commitSha, authRepoUrl, envVarsObj, platformSettings }),
      signal: signal || AbortSignal.timeout(10 * 60 * 1000),
    });

    if (!res.ok) {
      const errData = await res.json().catch(() => ({}));
      throw new Error(errData.error || `Worker agent failed (${res.status})`);
    }

    const text = await res.text();
    let finalResult = null;
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      const ev = JSON.parse(line);
      if (ev.type === 'log' && ev.chunk) appendRawLog(logsRef, ev.chunk, logCtx);
      else if (ev.type === 'error') throw new Error(ev.error || 'Worker agent build failed');
      else if (ev.type === 'done') finalResult = ev.result;
    }

    const containerId = finalResult?.containerId || null;
    await sql`
      UPDATE applications
      SET status = 'running',
          container_id = ${containerId},
          project_type = COALESCE(${finalResult?.projectType || null}, project_type),
          updated_at = NOW()
      WHERE id = ${app.id}
    `;
    await sql`
      UPDATE deployments
      SET status = 'success',
          commit_sha = COALESCE(${finalResult?.commitSha || commitSha}, commit_sha),
          image_tag = ${finalResult?.imageTag || null},
          finished_at = NOW(),
          logs = ${logsRef.value}
      WHERE id = ${deploymentId}
    `;
    broadcast({ type: 'deploy:status', appId: app.id, appName: app.name, deploymentId, status: 'success' });
    broadcast({ type: 'app:status', appId: app.id, appName: app.name, status: 'running', containerId, lastDeployedAt: new Date().toISOString() });
  } catch (err) {
    const msg = redactSecrets(err.message);
    appendLog(logsRef, `Remote deployment failed: ${msg}`, logCtx);
    await sql`UPDATE applications SET status = 'error', updated_at = NOW() WHERE id = ${app.id}`;
    await sql`UPDATE deployments SET status = 'failed', finished_at = NOW(), logs = ${logsRef.value} WHERE id = ${deploymentId}`;
    broadcast({ type: 'deploy:status', appId: app.id, appName: app.name, deploymentId, status: 'failed' });
    broadcast({ type: 'app:status', appId: app.id, appName: app.name, status: 'error' });
    throw new Error(msg);
  }
}

export async function controlRemoteApp(app, action) {
  return callNodeJson(app.target_node_id, '/agent/control', { app, action });
}

export async function getRemoteAppLogs(app, tail = 250) {
  return callNodeJson(app.target_node_id, '/agent/logs', { app, tail });
}

export async function getRemoteAppStats(app) {
  return callNodeJson(app.target_node_id, '/agent/stats', { app });
}

export async function rollbackRemoteApp({ app }) {
  throw new Error(`Remote worker node '${app.target_node_id}' rollback: trigger Deploy Now after reverting branch.`);
}

export async function scaleRemoteApp(app) {
  throw new Error(`Replica scaling for worker node #${app.target_node_id} should be configured with Nginx upstreams on host.`);
}
