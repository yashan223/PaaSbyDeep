import { Router } from 'express';
import crypto from 'node:crypto';
import os from 'node:os';
import { getDb } from '../db/database.js';
import { authenticate, requireRole } from '../middleware/auth.js';
import { encryptSecret } from '../utils/crypto.js';
import { sanitizeAgentUrl, sanitizeName } from '../utils/sanitize.js';
import { probeWorkerNode } from '../services/nodeClient.js';
import { getSystemMetrics } from '../services/systemMetrics.js';
import { getServerPublicIps } from '../services/domainManager.js';
import { recordAudit } from '../services/auditService.js';
import { broadcast } from '../services/ws.js';

const router = Router();
router.use(authenticate);

function parseId(raw) {
  const id = Number.parseInt(raw, 10);
  if (!Number.isInteger(id) || id <= 0 || String(id) !== String(raw)) return null;
  return id;
}

function parsePortFromAgentUrl(agentUrl) {
  try {
    const u = new URL(agentUrl);
    return u.port || (u.protocol === 'https:' ? '443' : '80');
  } catch {
    return '4001';
  }
}

router.get('/', async (_req, res) => {
  try {
    const sql = getDb();
    const [nodes, appCounts, localMetrics, ips] = await Promise.all([
      sql`
        SELECT id, name, agent_url, public_ip, role, status, last_error,
               last_heartbeat_at, metrics, docker_version, created_at, updated_at
        FROM cluster_nodes
        ORDER BY id ASC
      `,
      sql`SELECT target_node_id, COUNT(*)::int AS cnt FROM applications GROUP BY target_node_id`,
      getSystemMetrics().catch(() => ({})),
      getServerPublicIps().catch(() => ({ publicIpv4: null, localIpv4: 'localhost' })),
    ]);

    const countsMap = new Map();
    for (const row of appCounts) {
      countsMap.set(row.target_node_id ? Number(row.target_node_id) : 'local', row.cnt);
    }

    return res.json({
      localNode: {
        id: null,
        isLocal: true,
        name: `${os.hostname()} (Control Plane)`,
        public_ip: ips.publicIpv4 || ips.localIpv4 || '127.0.0.1',
        role: 'control-plane',
        status: 'online',
        app_count: countsMap.get('local') || 0,
        metrics: localMetrics,
      },
      nodes: nodes.map((n) => ({
        ...n,
        isLocal: false,
        app_count: countsMap.get(Number(n.id)) || 0,
      })),
    });
  } catch (err) {
    console.error('[Nodes] List error:', err.message);
    return res.status(500).json({ error: 'Failed to load cluster nodes.' });
  }
});

router.post('/', requireRole('admin'), async (req, res) => {
  const safeName = sanitizeName(req.body?.name);
  const safeUrl = sanitizeAgentUrl(req.body?.agentUrl ?? req.body?.agent_url);
  if (!safeName) return res.status(400).json({ error: 'Valid node name is required (lowercase letters, digits, hyphens).' });
  if (!safeUrl) return res.status(400).json({ error: 'Valid worker agent URL is required (e.g. http://10.0.0.5:4001).' });

  const rawToken = typeof req.body?.authToken === 'string' && req.body.authToken.trim().length >= 16
    ? req.body.authToken.trim()
    : crypto.randomBytes(24).toString('hex');
  const encryptedToken = encryptSecret(rawToken);
  const publicIp = String(req.body?.publicIp ?? req.body?.public_ip ?? '').trim().slice(0, 64);

  try {
    const sql = getDb();
    const inserted = await sql`
      INSERT INTO cluster_nodes (name, agent_url, auth_token_enc, public_ip, role, status)
      VALUES (${safeName}, ${safeUrl}, ${encryptedToken}, ${publicIp}, 'worker', 'offline')
      RETURNING *
    `;

    const probe = await probeWorkerNode(inserted[0]).catch((err) => ({ reachable: false, error: err.message, node: inserted[0] }));
    const port = parsePortFromAgentUrl(safeUrl);
    const enrollCommand = `WORKER_PORT=${port} WORKER_TOKEN="${rawToken}" node Backend/src/worker/agentServer.js`;
    const cliCommand = `sudo paasbydeeep worker --port ${port} --token "${rawToken}"`;

    broadcast({ type: 'nodes:changed', action: 'created', nodeId: inserted[0].id });
    void recordAudit({
      req,
      action: 'node.create',
      targetType: 'cluster_node',
      targetId: inserted[0].id,
      targetName: safeName,
      details: { agentUrl: safeUrl, reachable: probe.reachable },
    });

    return res.status(201).json({
      node: probe.node || inserted[0],
      probe,
      authToken: rawToken,
      enrollCommand,
      cliCommand,
    });
  } catch (err) {
    if (err.code === '23505' || err.message?.includes('unique')) {
      return res.status(409).json({ error: `A worker node named '${safeName}' already exists.` });
    }
    return res.status(400).json({ error: err.message || 'Failed to add worker node.' });
  }
});

router.post('/:id/probe', requireRole('admin', 'operator'), async (req, res) => {
  const nodeId = parseId(req.params.id);
  if (!nodeId) return res.status(400).json({ error: 'Invalid node ID.' });

  try {
    const sql = getDb();
    const rows = await sql`SELECT * FROM cluster_nodes WHERE id = ${nodeId}`;
    if (!rows[0]) return res.status(404).json({ error: 'Worker node not found.' });
    const probe = await probeWorkerNode(rows[0]);
    broadcast({ type: 'nodes:changed', action: 'probed', nodeId });
    return res.json(probe);
  } catch (err) {
    return res.status(500).json({ error: err.message || 'Failed to probe worker node.' });
  }
});

router.put('/:id', requireRole('admin'), async (req, res) => {
  const nodeId = parseId(req.params.id);
  if (!nodeId) return res.status(400).json({ error: 'Invalid node ID.' });

  try {
    const sql = getDb();
    const rows = await sql`SELECT * FROM cluster_nodes WHERE id = ${nodeId}`;
    if (!rows[0]) return res.status(404).json({ error: 'Worker node not found.' });
    const current = rows[0];

    const nextUrl = req.body?.agentUrl || req.body?.agent_url
      ? sanitizeAgentUrl(req.body.agentUrl ?? req.body.agent_url)
      : current.agent_url;
    if (!nextUrl) return res.status(400).json({ error: 'Invalid agent URL.' });

    const nextIp = req.body?.publicIp !== undefined || req.body?.public_ip !== undefined
      ? String(req.body.publicIp ?? req.body.public_ip ?? '').trim().slice(0, 64)
      : current.public_ip;

    const rawStatus = req.body?.status;
    const nextStatus = rawStatus && ['online', 'offline', 'draining'].includes(rawStatus)
      ? rawStatus
      : current.status;

    const updated = await sql`
      UPDATE cluster_nodes
      SET agent_url = ${nextUrl}, public_ip = ${nextIp}, status = ${nextStatus}, updated_at = NOW()
      WHERE id = ${nodeId}
      RETURNING id, name, agent_url, public_ip, role, status, last_error, last_heartbeat_at, metrics, docker_version, created_at, updated_at
    `;
    broadcast({ type: 'nodes:changed', action: 'updated', nodeId });
    return res.json(updated[0]);
  } catch (err) {
    return res.status(400).json({ error: err.message || 'Failed to update worker node.' });
  }
});

router.delete('/:id', requireRole('admin'), async (req, res) => {
  const nodeId = parseId(req.params.id);
  if (!nodeId) return res.status(400).json({ error: 'Invalid node ID.' });

  try {
    const sql = getDb();
    const rows = await sql`SELECT id, name FROM cluster_nodes WHERE id = ${nodeId}`;
    if (!rows[0]) return res.status(404).json({ error: 'Worker node not found.' });

    await sql`UPDATE applications SET target_node_id = NULL WHERE target_node_id = ${nodeId}`;
    await sql`DELETE FROM cluster_nodes WHERE id = ${nodeId}`;

    broadcast({ type: 'nodes:changed', action: 'deleted', nodeId });
    void recordAudit({
      req,
      action: 'node.delete',
      targetType: 'cluster_node',
      targetId: nodeId,
      targetName: rows[0].name,
    });
    return res.json({ message: `Worker node '${rows[0].name}' removed (assigned apps reverted to Local node).` });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to remove worker node.' });
  }
});

export default router;
