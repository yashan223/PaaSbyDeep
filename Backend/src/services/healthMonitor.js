import { getDb } from '../db/database.js';
import {
  probeHttpHealth,
  controlAppContainers,
  rollbackAppToDeployment,
} from './docker.js';
import { broadcast } from './ws.js';
import { sendNotification } from './notificationService.js';

let timer = null;
let ticking = false;
const failureStreaks = new Map();
const rollingBackApps = new Set();

function resolveHealthTargetPort(app) {
  const replicas = Array.isArray(app.replica_containers) ? app.replica_containers : [];
  if (replicas.length > 0 && replicas[0]?.port) {
    return Number(replicas[0].port);
  }
  return app.port ? Number(app.port) : null;
}

async function checkRunningAppsHealth() {
  if (ticking) return;
  ticking = true;
  try {
    const sql = getDb();
    const apps = await sql`
      SELECT *
      FROM applications
      WHERE status = 'running'
        AND COALESCE(app_type, 'web') = 'web'
        AND target_node_id IS NULL
        AND COALESCE(health_check_path, '') <> ''
    `;

    for (const app of apps) {
      const targetPort = resolveHealthTargetPort(app);
      if (!targetPort) continue;

      const res = await probeHttpHealth(targetPort, app.health_check_path, 4500);
      const nextStatus = res.status;

      if (nextStatus === 'healthy') {
        failureStreaks.set(app.id, 0);
      } else if (nextStatus === 'unhealthy') {
        failureStreaks.set(app.id, (failureStreaks.get(app.id) || 0) + 1);
      }

      if (nextStatus !== app.health_status) {
        await sql`
          UPDATE applications
          SET health_status = ${nextStatus}, last_health_check = NOW()
          WHERE id = ${app.id}
        `;
        broadcast({
          type: 'app:health',
          appId: app.id,
          appName: app.name,
          healthStatus: nextStatus,
          checkedAt: new Date().toISOString(),
        });

        if (nextStatus === 'unhealthy') {
          void sendNotification({
            event: 'app_unhealthy',
            status: 'unhealthy',
            title: `Health Check Alert: ${app.name}`,
            message: `Health endpoint ${app.health_check_path} on port ${targetPort} is failing.`,
            fields: [
              { name: 'Application', value: app.name },
              { name: 'Endpoint', value: app.health_check_path },
              { name: 'Port', value: String(targetPort) },
            ],
          });
        }
      } else {
        await sql`UPDATE applications SET last_health_check = NOW() WHERE id = ${app.id}`;
      }

      // Self-healing: restart once at streak 2; auto-rollback at streak 3 if enabled
      const streak = failureStreaks.get(app.id) || 0;
      if (streak === 2) {
        console.warn(`[HealthMonitor] Restarting unhealthy container for '${app.name}'...`);
        await controlAppContainers(app, 'restart').catch(() => {});
      } else if (streak >= 3 && app.auto_rollback !== false && !rollingBackApps.has(app.id)) {
        rollingBackApps.add(app.id);
        try {
          const candidates = await sql`
            SELECT id, commit_sha, image_tag
            FROM deployments
            WHERE app_id = ${app.id} AND status = 'success' AND COALESCE(image_tag, '') <> ''
            ORDER BY id DESC
            LIMIT 2
          `;
          const rollbackTarget = candidates[1] || candidates[0];
          if (rollbackTarget) {
            console.warn(`[HealthMonitor] Triggering auto-rollback for '${app.name}' to deployment #${rollbackTarget.id}...`);
            failureStreaks.set(app.id, 0);
            await rollbackAppToDeployment(app, rollbackTarget, null, 'auto-rollback');
          }
        } catch (rbErr) {
          console.error(`[HealthMonitor] Auto-rollback failed for '${app.name}':`, rbErr.message);
        } finally {
          rollingBackApps.delete(app.id);
        }
      }
    }
  } catch (err) {
    console.warn('[HealthMonitor] Check warning:', err.message);
  } finally {
    ticking = false;
  }
}

export function startHealthMonitor(intervalMs = 30000) {
  if (timer) return;
  timer = setInterval(checkRunningAppsHealth, intervalMs);
}

export function stopHealthMonitor() {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
}
