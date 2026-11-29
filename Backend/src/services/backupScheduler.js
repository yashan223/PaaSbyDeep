import { getDb } from '../db/database.js';
import { getNextCronRun } from '../utils/cron.js';
import { runServiceBackup, enforceBackupRetention } from './backupManager.js';

let backupTimer = null;
let ticking = false;

async function processDueBackups() {
  if (ticking) return;
  ticking = true;
  try {
    const sql = getDb();
    const due = await sql`
      SELECT bs.*, ms.status AS service_status, ms.name AS service_name
      FROM backup_schedules bs
      JOIN managed_services ms ON ms.id = bs.service_id
      WHERE bs.enabled = TRUE
        AND bs.next_run_at IS NOT NULL
        AND bs.next_run_at <= NOW()
    `;

    for (const sched of due) {
      const nextRun = getNextCronRun(sched.cron_expr, new Date());
      await sql`
        UPDATE backup_schedules
        SET last_run_at = NOW(),
            next_run_at = ${nextRun ? nextRun.toISOString() : null},
            updated_at = NOW()
        WHERE id = ${sched.id}
      `;

      if (sched.service_status !== 'running') {
        console.warn(`[BackupScheduler] Skipping '${sched.service_name}' (service is ${sched.service_status}).`);
        continue;
      }

      try {
        console.log(`[BackupScheduler] Running scheduled backup for '${sched.service_name}' (${sched.storage_target})...`);
        await runServiceBackup(sched.service_id, {
          storageTarget: sched.storage_target,
          minioServiceId: sched.minio_service_id,
          bucketName: sched.bucket_name,
          triggeredBy: 'schedule',
        });
        await enforceBackupRetention(sched.service_id, sched.retention_count);
      } catch (err) {
        console.warn(`[BackupScheduler] Scheduled backup failed for '${sched.service_name}':`, err.message);
      }
    }
  } catch (err) {
    console.warn('[BackupScheduler] Tick warning:', err.message);
  } finally {
    ticking = false;
  }
}

export function startBackupScheduler() {
  if (backupTimer) return;
  backupTimer = setInterval(processDueBackups, 60000);
}

export function stopBackupScheduler() {
  if (backupTimer) {
    clearInterval(backupTimer);
    backupTimer = null;
  }
}
