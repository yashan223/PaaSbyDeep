import { existsSync, mkdirSync, readFileSync, rmSync, statSync, createWriteStream } from 'fs';
import { dirname, join, resolve } from 'path';
import zlib from 'node:zlib';
import { getDb } from '../db/database.js';
import { decryptSecret } from '../utils/crypto.js';
import { sanitizeName } from '../utils/sanitize.js';
import { isValidCronExpression, getNextCronRun, normalizeCronExpression } from '../utils/cron.js';
import { broadcast } from './ws.js';
import { docker } from './docker.js';
import { findServiceContainer } from './serviceManager.js';
import {
  isValidBucketName,
  putMinioObject,
  getMinioObject,
  deleteMinioObject,
  createMinioBucket,
} from './minioS3.js';

export function getBackupsBaseDir() {
  const dir = resolve(process.env.BACKUPS_PATH || './data/backups');
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * Demux Docker's 8-byte multiplexed non-TTY exec stream and collect clean stdout Buffer + stderr string.
 */
async function execContainerBuffer(container, cmd, { env = [], stdinBuffer = null } = {}) {
  const exec = await container.exec({
    AttachStdin: Boolean(stdinBuffer),
    AttachStdout: true,
    AttachStderr: true,
    Tty: false,
    Env: env,
    Cmd: cmd,
  });

  const stream = await exec.start({ hijack: true, stdin: Boolean(stdinBuffer) });

  const stdoutChunks = [];
  const stderrChunks = [];
  let frameBuf = Buffer.alloc(0);

  await new Promise((resolveDone, rejectDone) => {
    stream.on('data', (chunk) => {
      frameBuf = Buffer.concat([frameBuf, chunk]);
      while (frameBuf.length >= 8) {
        const streamType = frameBuf[0];
        const size = frameBuf.readUInt32BE(4);
        if (frameBuf.length < 8 + size) break;
        const payload = frameBuf.subarray(8, 8 + size);
        if (streamType === 1) stdoutChunks.push(payload);
        else if (streamType === 2) stderrChunks.push(payload);
        frameBuf = frameBuf.subarray(8 + size);
      }
    });
    stream.on('end', resolveDone);
    stream.on('error', rejectDone);

    if (stdinBuffer) {
      stream.end(stdinBuffer);
    }
  });

  const inspect = await exec.inspect();
  const stdoutBuf = Buffer.concat(stdoutChunks);
  const stderrStr = Buffer.concat(stderrChunks).toString('utf8').trim();
  if (inspect.ExitCode !== 0) {
    throw new Error(stderrStr || `Command exited with code ${inspect.ExitCode}`);
  }
  return { stdout: stdoutBuf, stderr: stderrStr };
}

function getBackupExtension(serviceType) {
  if (serviceType === 'postgres' || serviceType === 'mysql') return '.sql.gz';
  if (serviceType === 'mongodb') return '.archive.gz';
  if (serviceType === 'redis') return '.rdb.gz';
  throw new Error(`Backups are not supported for '${serviceType}'.`);
}

async function createDumpBuffer(service, container, plainPassword) {
  const type = service.service_type;
  const user = service.username || 'paas';
  const db = service.database_name || 'appdb';

  if (type === 'postgres') {
    const { stdout } = await execContainerBuffer(
      container,
      ['pg_dump', '-U', user, '-d', db, '--clean', '--if-exists', '--no-owner'],
      { env: [`PGPASSWORD=${plainPassword}`] }
    );
    return zlib.gzipSync(stdout);
  }

  if (type === 'mysql') {
    const { stdout } = await execContainerBuffer(
      container,
      ['mysqldump', '-u', 'root', '--single-transaction', '--routines', '--triggers', db],
      { env: [`MYSQL_PWD=${plainPassword}`] }
    );
    return zlib.gzipSync(stdout);
  }

  if (type === 'mongodb') {
    const { stdout } = await execContainerBuffer(
      container,
      [
        'mongodump',
        '--username', user,
        '--password', plainPassword,
        '--authenticationDatabase', 'admin',
        '--db', db,
        '--archive',
        '--gzip',
      ]
    );
    return stdout;
  }

  if (type === 'redis') {
    await execContainerBuffer(container, ['redis-cli', ...(plainPassword ? ['-a', plainPassword] : []), 'SAVE']);
    const archiveStream = await container.getArchive({ path: '/data/dump.rdb' });
    const chunks = [];
    for await (const chunk of archiveStream) chunks.push(chunk);
    return zlib.gzipSync(Buffer.concat(chunks));
  }

  throw new Error(`Backups are not supported for service type '${type}'.`);
}

async function resolveMinioContext(sql, minioServiceId, bucketName) {
  const minioRows = await sql`SELECT * FROM managed_services WHERE id = ${minioServiceId}`;
  if (!minioRows[0]) throw new Error('Target MinIO service not found.');
  const minioSvc = minioRows[0];
  if (minioSvc.service_type !== 'minio') throw new Error('Backup storage service must be a MinIO service.');
  const found = await findServiceContainer(minioSvc);
  if (!found?.info?.State?.Running) {
    throw new Error(`Target MinIO service '${minioSvc.name}' must be running to upload/download backups.`);
  }
  const safeBucket = String(bucketName || '').trim().toLowerCase();
  if (!isValidBucketName(safeBucket)) {
    throw new Error('Select a valid MinIO bucket name.');
  }
  return {
    minioSvc,
    endpoint: `http://127.0.0.1:${minioSvc.port}`,
    accessKey: minioSvc.username || 'paasadmin',
    secretKey: decryptSecret(minioSvc.password) || '',
    bucketName: safeBucket,
  };
}

export async function runServiceBackup(
  serviceId,
  { storageTarget = 'local', minioServiceId = null, bucketName = '', triggeredBy = 'manual' } = {}
) {
  const sql = getDb();
  const rows = await sql`SELECT * FROM managed_services WHERE id = ${serviceId}`;
  if (!rows[0]) throw new Error('Managed service not found.');
  const service = rows[0];

  if (!['postgres', 'mysql', 'mongodb', 'redis'].includes(service.service_type)) {
    throw new Error(`Database backups apply to PostgreSQL, MySQL, MongoDB, and Redis (not '${service.service_type}').`);
  }

  const found = await findServiceContainer(service);
  if (!found?.info?.State?.Running) {
    throw new Error(`Start '${service.name}' first before creating a backup.`);
  }

  const targetMode = storageTarget === 'minio' ? 'minio' : 'local';
  const ext = getBackupExtension(service.service_type);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const safeName = sanitizeName(service.name) || `svc-${service.id}`;
  const fileName = `${safeName}-${stamp}${ext}`;

  const inserted = await sql`
    INSERT INTO service_backups (
      service_id, service_name, service_type, storage_target, minio_service_id, bucket_name, status, triggered_by
    )
    VALUES (
      ${service.id}, ${service.name}, ${service.service_type}, ${targetMode},
      ${targetMode === 'minio' ? Number(minioServiceId) || null : null},
      ${targetMode === 'minio' ? String(bucketName || '').trim().toLowerCase() : ''},
      'running', ${triggeredBy}
    )
    RETURNING *
  `;
  const backupRow = inserted[0];

  try {
    const plainPass = decryptSecret(service.password) || '';
    const dumpBuf = await createDumpBuffer(service, found.container, plainPass);
    const sizeBytes = dumpBuf.length;

    let filePath = '';
    let objectKey = '';

    if (targetMode === 'minio') {
      const ctx = await resolveMinioContext(sql, Number(minioServiceId), bucketName);
      await createMinioBucket({ ...ctx, publicRead: false }).catch(() => {});
      objectKey = `backups/${safeName}/${fileName}`;
      await putMinioObject({
        ...ctx,
        key: objectKey,
        body: dumpBuf,
        contentType: 'application/gzip',
      });
    } else {
      const svcDir = join(getBackupsBaseDir(), safeName);
      if (!existsSync(svcDir)) mkdirSync(svcDir, { recursive: true });
      filePath = join(svcDir, fileName);
      await new Promise((resWrite, rejWrite) => {
        const ws = createWriteStream(filePath);
        ws.on('finish', resWrite);
        ws.on('error', rejWrite);
        ws.end(dumpBuf);
      });
    }

    const updated = await sql`
      UPDATE service_backups
      SET status = 'success',
          size_bytes = ${sizeBytes},
          file_path = ${filePath},
          object_key = ${objectKey},
          finished_at = NOW()
      WHERE id = ${backupRow.id}
      RETURNING *
    `;

    broadcast({ type: 'services:backups:changed', serviceId: service.id });
    return updated[0];
  } catch (err) {
    await sql`
      UPDATE service_backups
      SET status = 'failed',
          error_message = ${String(err.message || 'Backup failed').slice(0, 500)},
          finished_at = NOW()
      WHERE id = ${backupRow.id}
    `;
    broadcast({ type: 'services:backups:changed', serviceId: service.id });
    throw err;
  }
}

export async function getBackupArchiveBuffer(backupRow) {
  const sql = getDb();
  if (backupRow.storage_target === 'minio' && backupRow.minio_service_id && backupRow.bucket_name && backupRow.object_key) {
    const ctx = await resolveMinioContext(sql, backupRow.minio_service_id, backupRow.bucket_name);
    const obj = await getMinioObject({ ...ctx, key: backupRow.object_key });
    return obj.buffer;
  }
  if (!backupRow.file_path || !existsSync(backupRow.file_path)) {
    throw new Error('Backup archive file no longer exists on disk.');
  }
  return readFileSync(backupRow.file_path);
}

export async function restoreServiceBackup(serviceId, backupId) {
  const sql = getDb();
  const [svcRows, bkpRows] = await Promise.all([
    sql`SELECT * FROM managed_services WHERE id = ${serviceId}`,
    sql`SELECT * FROM service_backups WHERE id = ${backupId} AND service_id = ${serviceId}`,
  ]);
  if (!svcRows[0]) throw new Error('Managed service not found.');
  if (!bkpRows[0]) throw new Error('Backup record not found for this service.');
  const service = svcRows[0];
  const backup = bkpRows[0];
  if (backup.status !== 'success') {
    throw new Error('Only succeeded backups can be restored.');
  }

  const found = await findServiceContainer(service);
  if (!found?.info?.State?.Running) {
    throw new Error(`Start '${service.name}' first before restoring a backup.`);
  }

  const archiveBuf = await getBackupArchiveBuffer(backup);
  const plainPass = decryptSecret(service.password) || '';
  const user = service.username || 'paas';
  const db = service.database_name || 'appdb';

  if (service.service_type === 'postgres') {
    const rawSql = zlib.gunzipSync(archiveBuf);
    await execContainerBuffer(
      found.container,
      ['psql', '-U', user, '-d', db, '-v', 'ON_ERROR_STOP=1'],
      { env: [`PGPASSWORD=${plainPass}`], stdinBuffer: rawSql }
    );
  } else if (service.service_type === 'mysql') {
    const rawSql = zlib.gunzipSync(archiveBuf);
    await execContainerBuffer(
      found.container,
      ['mysql', '-u', 'root', db],
      { env: [`MYSQL_PWD=${plainPass}`], stdinBuffer: rawSql }
    );
  } else if (service.service_type === 'mongodb') {
    await execContainerBuffer(
      found.container,
      [
        'mongorestore',
        '--username', user,
        '--password', plainPass,
        '--authenticationDatabase', 'admin',
        '--nsInclude', `${db}.*`,
        '--archive',
        '--gzip',
        '--drop',
      ],
      { stdinBuffer: archiveBuf }
    );
  } else if (service.service_type === 'redis') {
    const tarBuf = zlib.gunzipSync(archiveBuf);
    await found.container.putArchive(tarBuf, { path: '/data' });
    await found.container.restart();
  }

  return { restored: true, backupId: backup.id, serviceName: service.name };
}

export async function deleteBackupRecord(backupId) {
  const sql = getDb();
  const rows = await sql`SELECT * FROM service_backups WHERE id = ${backupId}`;
  if (!rows[0]) throw new Error('Backup not found.');
  const bkp = rows[0];

  if (bkp.storage_target === 'minio' && bkp.minio_service_id && bkp.bucket_name && bkp.object_key) {
    try {
      const ctx = await resolveMinioContext(sql, bkp.minio_service_id, bkp.bucket_name);
      await deleteMinioObject({ ...ctx, key: bkp.object_key });
    } catch {
    }
  } else if (bkp.file_path && existsSync(bkp.file_path)) {
    rmSync(bkp.file_path, { force: true });
  }

  await sql`DELETE FROM service_backups WHERE id = ${backupId}`;
  broadcast({ type: 'services:backups:changed', serviceId: bkp.service_id });
}

export async function enforceBackupRetention(serviceId, retentionCount) {
  const keep = Math.max(1, Math.min(100, Number(retentionCount) || 7));
  const sql = getDb();
  const rows = await sql`
    SELECT id FROM service_backups
    WHERE service_id = ${serviceId} AND status = 'success'
    ORDER BY id DESC
    OFFSET ${keep}
  `;
  for (const r of rows) {
    await deleteBackupRecord(r.id).catch(() => {});
  }
}

export async function saveBackupSchedule(serviceId, input = {}) {
  const sql = getDb();
  const svcRows = await sql`SELECT * FROM managed_services WHERE id = ${serviceId}`;
  if (!svcRows[0]) throw new Error('Managed service not found.');

  const enabled = Boolean(input.enabled);
  const rawCron = normalizeCronExpression(input.cronExpr ?? input.cron_expr ?? '0 2 * * *');
  if (!isValidCronExpression(rawCron)) {
    throw new Error('Invalid cron schedule expression (expected 5 fields or preset such as @daily, @hourly).');
  }

  const storageTarget = (input.storageTarget ?? input.storage_target) === 'minio' ? 'minio' : 'local';
  const minioServiceId = storageTarget === 'minio' ? Number(input.minioServiceId ?? input.minio_service_id) : null;
  const bucketName = storageTarget === 'minio' ? String(input.bucketName ?? input.bucket_name ?? '').trim().toLowerCase() : '';
  if (storageTarget === 'minio') {
    if (!minioServiceId) throw new Error('Select a MinIO storage service for S3 scheduled backups.');
    if (!isValidBucketName(bucketName)) throw new Error('Provide a valid MinIO bucket name for scheduled backups.');
  }

  const retentionCount = Math.max(1, Math.min(90, Number.parseInt(input.retentionCount ?? input.retention_count ?? 7, 10) || 7));
  const nextRun = enabled ? getNextCronRun(rawCron) : null;

  const rows = await sql`
    INSERT INTO backup_schedules (
      service_id, enabled, cron_expr, storage_target, minio_service_id, bucket_name, retention_count, next_run_at, updated_at
    )
    VALUES (
      ${serviceId}, ${enabled}, ${rawCron}, ${storageTarget}, ${minioServiceId}, ${bucketName}, ${retentionCount}, ${nextRun ? nextRun.toISOString() : null}, NOW()
    )
    ON CONFLICT (service_id) DO UPDATE SET
      enabled          = EXCLUDED.enabled,
      cron_expr        = EXCLUDED.cron_expr,
      storage_target   = EXCLUDED.storage_target,
      minio_service_id = EXCLUDED.minio_service_id,
      bucket_name      = EXCLUDED.bucket_name,
      retention_count  = EXCLUDED.retention_count,
      next_run_at      = EXCLUDED.next_run_at,
      updated_at       = NOW()
    RETURNING *
  `;
  return rows[0];
}
