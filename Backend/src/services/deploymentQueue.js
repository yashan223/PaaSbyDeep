import { getDb } from '../db/database.js';
import { deployApp, DeploymentCancelledError } from './docker.js';
import { getPlatformSettings } from './settingsService.js';
import { broadcast } from './ws.js';

const pendingQueue = [];
const activeJobs = new Map(); // deploymentId -> { appId, appName, deploymentId, triggeredBy, commitSha, controller }
const runningAppIds = new Set();
let draining = false;

/**
 * Add a deployment job to the database-backed persistent queue.
 */
export async function enqueue(appId, triggeredBy = 'manual', commitSha = null, appName = null) {
  const sql = getDb();

  const rows = await sql`
    INSERT INTO deployments (app_id, status, triggered_by, commit_sha, cancel_requested)
    VALUES (${appId}, 'pending', ${triggeredBy}, ${commitSha}, FALSE)
    RETURNING id, started_at
  `;
  const deploymentId = rows[0].id;

  pendingQueue.push({ appId, appName, deploymentId, triggeredBy, commitSha });
  console.log(`[Queue] Enqueued deployment ${deploymentId} for app ${appId} (${triggeredBy}). Queue length: ${pendingQueue.length}`);

  broadcast({
    type: 'deploy:status',
    appId,
    appName,
    deploymentId,
    status: 'pending',
    triggeredBy,
    commitSha,
    startedAt: rows[0].started_at,
  });

  void drainQueue();
  return deploymentId;
}

/**
 * Recover unfinished deployments after backend restart/crash.
 * Marks interrupted 'running' deployments as failed and re-queues 'pending' ones in FIFO order.
 */
export async function recoverQueueOnStartup() {
  const sql = getDb();

  const interrupted = await sql`
    UPDATE deployments
    SET status = 'failed',
        finished_at = NOW(),
        logs = CASE
          WHEN COALESCE(logs, '') = '' THEN 'Build interrupted by backend server restart.'
          ELSE logs || E'\n[Queue] Build interrupted by backend server restart.'
        END
    WHERE status = 'running'
    RETURNING id, app_id
  `;

  for (const row of interrupted) {
    await sql`
      UPDATE applications
      SET status = CASE WHEN container_id IS NOT NULL THEN 'running' ELSE 'error' END,
          updated_at = NOW()
      WHERE id = ${row.app_id} AND status = 'deploying'
    `;
  }

  const pendingRows = await sql`
    SELECT d.id, d.app_id, d.triggered_by, d.commit_sha, a.name AS app_name
    FROM deployments d
    JOIN applications a ON a.id = d.app_id
    WHERE d.status = 'pending' AND COALESCE(d.cancel_requested, FALSE) = FALSE
    ORDER BY d.id ASC
  `;

  for (const row of pendingRows) {
    const alreadyQueued = pendingQueue.some((j) => Number(j.deploymentId) === Number(row.id));
    if (!alreadyQueued) {
      pendingQueue.push({
        appId: row.app_id,
        appName: row.app_name,
        deploymentId: row.id,
        triggeredBy: row.triggered_by,
        commitSha: row.commit_sha,
      });
    }
  }

  if (interrupted.length > 0 || pendingRows.length > 0) {
    console.log(`[Queue] Recovery complete: ${interrupted.length} interrupted, ${pendingRows.length} pending re-queued.`);
  }
  void drainQueue();
}

/**
 * Cancel a pending or currently running deployment cleanly.
 */
export async function cancelDeployment(deploymentId) {
  const id = Number(deploymentId);
  const sql = getDb();

  // Check if still waiting in pending queue
  const pendingIdx = pendingQueue.findIndex((j) => Number(j.deploymentId) === id);
  if (pendingIdx !== -1) {
    const [removed] = pendingQueue.splice(pendingIdx, 1);
    await sql`
      UPDATE deployments
      SET status = 'cancelled', cancel_requested = TRUE, finished_at = NOW(),
          logs = CASE WHEN COALESCE(logs, '') = '' THEN 'Deployment cancelled before start.' ELSE logs || E'\nDeployment cancelled before start.' END
      WHERE id = ${id}
    `;
    broadcast({ type: 'deploy:status', appId: removed.appId, appName: removed.appName, deploymentId: id, status: 'cancelled' });
    return { cancelled: true, phase: 'pending', deploymentId: id };
  }

  // Check if actively running
  const active = activeJobs.get(id);
  if (active) {
    await sql`UPDATE deployments SET cancel_requested = TRUE WHERE id = ${id}`;
    active.controller.abort();
    return { cancelled: true, phase: 'running', deploymentId: id };
  }

  const rows = await sql`SELECT id, app_id, status FROM deployments WHERE id = ${id}`;
  if (!rows[0]) throw new Error('Deployment not found.');
  if (rows[0].status === 'pending') {
    await sql`UPDATE deployments SET status = 'cancelled', cancel_requested = TRUE, finished_at = NOW() WHERE id = ${id}`;
    return { cancelled: true, phase: 'pending', deploymentId: id };
  }
  throw new Error(`Deployment #${id} is already '${rows[0].status}' and cannot be cancelled.`);
}

async function runJob(job) {
  const controller = new AbortController();
  activeJobs.set(job.deploymentId, { ...job, controller });
  console.log(`[Queue] Processing deployment ${job.deploymentId} for app ${job.appId}...`);

  try {
    await deployApp(job.appId, job.deploymentId, job.triggeredBy, job.commitSha, { signal: controller.signal });
  } catch (err) {
    if (err instanceof DeploymentCancelledError || err?.isCancelled) {
      return;
    }
    console.error(`[Queue] Error in deployment ${job.deploymentId}:`, err.message);
    try {
      const sql = getDb();
      await sql`
        UPDATE deployments
        SET status = CASE WHEN status = 'running' THEN 'failed' ELSE status END,
            finished_at = COALESCE(finished_at, NOW()),
            logs = COALESCE(NULLIF(logs, ''), ${`Unhandled error: ${err.message}`})
        WHERE id = ${job.deploymentId}
      `;
    } catch (dbErr) {
      console.error('[Queue] Failed to update DB after error:', dbErr.message);
    }
  } finally {
    activeJobs.delete(job.deploymentId);
    runningAppIds.delete(job.appId);
    void drainQueue();
  }
}

async function drainQueue() {
  if (draining) return;
  draining = true;
  try {
    const settings = await getPlatformSettings().catch(() => ({}));
    const maxConcurrency = Math.max(1, Math.min(6, Number(settings.queue_concurrency) || 2));

    while (activeJobs.size < maxConcurrency) {
      const nextIdx = pendingQueue.findIndex((j) => !runningAppIds.has(j.appId));
      if (nextIdx === -1) break;
      const [job] = pendingQueue.splice(nextIdx, 1);
      runningAppIds.add(job.appId);
      void runJob(job);
    }
  } finally {
    draining = false;
  }
}

export function getQueueStatus() {
  const active = [...activeJobs.values()].map((j) => ({
    appId: j.appId,
    appName: j.appName,
    deploymentId: j.deploymentId,
    triggeredBy: j.triggeredBy,
  }));
  return {
    isProcessing: active.length > 0,
    activeCount: active.length,
    queueLength: pendingQueue.length,
    active,
    pending: pendingQueue.map((j) => ({
      appId: j.appId,
      appName: j.appName,
      deploymentId: j.deploymentId,
      triggeredBy: j.triggeredBy,
    })),
  };
}
