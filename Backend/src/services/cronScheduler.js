import { getDb } from '../db/database.js';
import { matchesCronDate } from '../utils/cron.js';
import { runCronJobOnce } from './docker.js';

let cronTimer = null;
const lastMinuteRunKey = new Map(); // appId -> 'YYYY-MM-DDTHH:MM'

async function checkScheduledCronApps() {
  try {
    const now = new Date();
    const minuteKey = now.toISOString().slice(0, 16);
    const sql = getDb();

    const apps = await sql`
      SELECT * FROM applications
      WHERE app_type = 'cron'
        AND status = 'running'
        AND target_node_id IS NULL
        AND COALESCE(cron_schedule, '') <> ''
    `;

    for (const app of apps) {
      if (lastMinuteRunKey.get(app.id) === minuteKey) continue;
      if (!matchesCronDate(app.cron_schedule, now)) continue;
      lastMinuteRunKey.set(app.id, minuteKey);
      console.log(`[CronScheduler] Executing scheduled job '${app.name}' (${app.cron_schedule})...`);
      void runCronJobOnce(app, { triggeredBy: 'cron' }).catch((err) => {
        console.warn(`[CronScheduler] Cron app '${app.name}' execution warning:`, err.message);
      });
    }
  } catch (err) {
    console.warn('[CronScheduler] Tick warning:', err.message);
  }
}

export function startCronScheduler() {
  if (cronTimer) return;
  cronTimer = setInterval(checkScheduledCronApps, 30000);
}

export function stopCronScheduler() {
  if (cronTimer) {
    clearInterval(cronTimer);
    cronTimer = null;
  }
}
