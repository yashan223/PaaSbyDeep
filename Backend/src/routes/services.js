import express, { Router } from 'express';
import { basename } from 'path';
import { getDb } from '../db/database.js';
import { authenticate, requireRole } from '../middleware/auth.js';
import { broadcast } from '../services/ws.js';
import { recordAudit } from '../services/auditService.js';
import {
  SERVICE_TEMPLATES,
  listManagedServices,
  createManagedService,
  controlManagedService,
  setManagedServiceAccess,
  changeManagedServicePassword,
  getManagedServiceLogs,
  deleteManagedService,
  listServiceBuckets,
  createServiceBucket,
  deleteServiceBucket,
  listBucketObjects,
  uploadBucketObject,
  downloadBucketObject,
  deleteBucketObject,
  presignBucketObject,
  serializeService,
} from '../services/serviceManager.js';
import {
  runServiceBackup,
  getBackupArchiveBuffer,
  restoreServiceBackup,
  deleteBackupRecord,
  saveBackupSchedule,
} from '../services/backupManager.js';
import { ensureContainerOnSharedNetwork } from '../services/docker.js';
import { getServerPublicIps } from '../services/domainManager.js';

const router = Router();
router.use(authenticate);

function parseId(raw) {
  const id = Number.parseInt(raw, 10);
  if (!Number.isInteger(id) || id <= 0 || String(id) !== String(raw)) {
    return null;
  }
  return id;
}

router.get('/templates', (_req, res) => {
  return res.json(SERVICE_TEMPLATES);
});

router.get('/', async (req, res) => {
  try {
    const services = await listManagedServices(req.user?.role);
    return res.json(services);
  } catch (err) {
    console.error('[Services] List error:', err.message);
    return res.status(500).json({ error: 'Failed to load managed services.' });
  }
});

router.post('/', requireRole('admin', 'operator'), async (req, res) => {
  const { name, serviceType, service_type, port, databaseName, database_name, password, memoryLimitMb, memory_limit_mb, publicAccess, public_access, autoStart } = req.body || {};
  try {
    const result = await createManagedService(
      {
        name,
        serviceType: serviceType ?? service_type,
        port,
        databaseName: databaseName ?? database_name,
        password,
        memoryLimitMb: memoryLimitMb ?? memory_limit_mb ?? 512,
        publicAccess: Boolean(publicAccess ?? public_access),
        autoStart: autoStart !== false,
      },
      req.user?.role
    );

    void recordAudit({
      req,
      action: 'service.create',
      targetType: 'service',
      targetId: result.service.id,
      targetName: result.service.name,
      details: { type: result.service.service_type, port: result.service.port },
    });

    return res.status(201).json(result);
  } catch (err) {
    if (err.code === '23505' || err.message?.includes('unique')) {
      return res.status(409).json({ error: `A service named '${name}' already exists.` });
    }
    return res.status(400).json({ error: err.message || 'Failed to create managed service.' });
  }
});

router.get('/:id/logs', async (req, res) => {
  const serviceId = parseId(req.params.id);
  if (!serviceId) return res.status(400).json({ error: 'Invalid service ID.' });

  try {
    const tail = Number.parseInt(req.query.tail ?? '200', 10);
    const result = await getManagedServiceLogs(serviceId, tail);
    return res.json(result);
  } catch (err) {
    return res.status(404).json({ error: err.message || 'Failed to read service logs.' });
  }
});

router.post('/:id/attach', requireRole('admin', 'operator'), async (req, res) => {
  const serviceId = parseId(req.params.id);
  if (!serviceId) return res.status(400).json({ error: 'Invalid service ID.' });

  const appId = parseId(req.body?.appId ?? req.body?.app_id);
  if (!appId) return res.status(400).json({ error: 'Valid application ID is required.' });

  const rawEnvKey = String(req.body?.envKey || '').trim();
  if (rawEnvKey && !/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(rawEnvKey)) {
    return res.status(400).json({ error: 'Invalid environment variable key name.' });
  }

  try {
    const sql = getDb();
    const [svcRows, appRows, ips] = await Promise.all([
      sql`SELECT * FROM managed_services WHERE id = ${serviceId}`,
      sql`SELECT id, name, container_id, env_vars FROM applications WHERE id = ${appId}`,
      getServerPublicIps().catch(() => ({ publicIpv4: null, localIpv4: 'localhost' })),
    ]);

    if (!svcRows[0]) return res.status(404).json({ error: 'Managed service not found.' });
    if (!appRows[0]) return res.status(404).json({ error: 'Target application not found.' });

    if (appRows[0].container_id) {
      await ensureContainerOnSharedNetwork(appRows[0].container_id);
    }

    const publicHost = ips.publicIpv4 || ips.localIpv4 || 'localhost';
    const serialized = serializeService(svcRows[0], publicHost, 'admin');
    const envKey = rawEnvKey || serialized.suggested_env_key || 'DATABASE_URL';
    const currentEnv = typeof appRows[0].env_vars === 'object' && appRows[0].env_vars !== null
      ? { ...appRows[0].env_vars }
      : {};

    const addedKeys = [];
    if (svcRows[0].service_type === 'minio') {
      currentEnv[envKey] = serialized.internal_url;
      currentEnv.S3_ACCESS_KEY = serialized.access_key || 'paasadmin';
      currentEnv.S3_SECRET_KEY = serialized.secret_key || '';
      currentEnv.S3_REGION = 'us-east-1';
      currentEnv.S3_FORCE_PATH_STYLE = 'true';
      addedKeys.push(envKey, 'S3_ACCESS_KEY', 'S3_SECRET_KEY', 'S3_REGION', 'S3_FORCE_PATH_STYLE');
      const bucketName = String(req.body?.bucketName || '').trim().toLowerCase();
      if (bucketName) {
        currentEnv.S3_BUCKET = bucketName;
        addedKeys.push('S3_BUCKET');
      }
    } else {
      currentEnv[envKey] = serialized.internal_url;
      addedKeys.push(envKey);
    }

    await sql`
      UPDATE applications SET env_vars = ${JSON.stringify(currentEnv)}::jsonb, updated_at = NOW()
      WHERE id = ${appId}
    `;
    broadcast({ type: 'apps:changed', action: 'updated', appId, appName: appRows[0].name });

    void recordAudit({
      req,
      action: 'service.attach',
      targetType: 'application',
      targetId: appId,
      targetName: appRows[0].name,
      details: { serviceName: svcRows[0].name, keys: addedKeys },
    });

    return res.json({
      message: `Injected ${addedKeys.join(', ')} from '${svcRows[0].name}' into '${appRows[0].name}'. Redeploy the app to apply changes.`,
      envKey,
      addedKeys,
    });
  } catch (err) {
    console.error('[Services] Attach error:', err.message);
    return res.status(500).json({ error: 'Failed to attach service to application.' });
  }
});

router.get('/:id/buckets', async (req, res) => {
  const serviceId = parseId(req.params.id);
  if (!serviceId) return res.status(400).json({ error: 'Invalid service ID.' });

  try {
    const result = await listServiceBuckets(serviceId);
    return res.json(result);
  } catch (err) {
    return res.status(400).json({ error: err.message || 'Failed to load storage buckets.' });
  }
});

router.post('/:id/buckets', requireRole('admin', 'operator'), async (req, res) => {
  const serviceId = parseId(req.params.id);
  if (!serviceId) return res.status(400).json({ error: 'Invalid service ID.' });

  try {
    const { bucket, service } = await createServiceBucket(serviceId, {
      name: req.body?.name,
      publicRead: Boolean(req.body?.publicRead),
    });
    void recordAudit({
      req,
      action: 'storage.bucket_create',
      targetType: 'service',
      targetId: service.id,
      targetName: `${service.name}/${bucket.name}`,
      details: { publicRead: bucket.public_read },
    });
    return res.status(201).json(bucket);
  } catch (err) {
    return res.status(400).json({ error: err.message || 'Failed to create storage bucket.' });
  }
});

router.delete('/:id/buckets/:bucketName', requireRole('admin', 'operator'), async (req, res) => {
  const serviceId = parseId(req.params.id);
  if (!serviceId) return res.status(400).json({ error: 'Invalid service ID.' });

  try {
    const { bucketName, service } = await deleteServiceBucket(serviceId, req.params.bucketName);
    void recordAudit({
      req,
      action: 'storage.bucket_delete',
      targetType: 'service',
      targetId: service.id,
      targetName: `${service.name}/${bucketName}`,
    });
    return res.json({ message: `Bucket '${bucketName}' deleted.` });
  } catch (err) {
    return res.status(400).json({ error: err.message || 'Failed to delete storage bucket.' });
  }
});

router.post('/:id/access', requireRole('admin', 'operator'), async (req, res) => {
  const serviceId = parseId(req.params.id);
  if (!serviceId) return res.status(400).json({ error: 'Invalid service ID.' });

  const publicAccess = Boolean(req.body?.publicAccess ?? req.body?.public_access);
  try {
    const updated = await setManagedServiceAccess(serviceId, publicAccess, req.user?.role);
    void recordAudit({
      req,
      action: publicAccess ? 'service.expose_public' : 'service.restrict_private',
      targetType: 'service',
      targetId: updated.id,
      targetName: updated.name,
      details: { publicAccess },
    });
    return res.json(updated);
  } catch (err) {
    return res.status(400).json({ error: err.message || 'Failed to update service network access.' });
  }
});

router.post('/:id/password', requireRole('admin', 'operator'), async (req, res) => {
  const serviceId = parseId(req.params.id);
  if (!serviceId) return res.status(400).json({ error: 'Invalid service ID.' });

  try {
    const result = await changeManagedServicePassword(
      serviceId,
      {
        password: req.body?.password,
        generateRandom: Boolean(req.body?.generateRandom),
        syncApps: req.body?.syncApps !== false,
      },
      req.user?.role
    );
    void recordAudit({
      req,
      action: 'service.password_change',
      targetType: 'service',
      targetId: result.service.id,
      targetName: result.service.name,
      details: { syncedApps: result.syncedApps },
    });
    const appMsg = result.syncedApps.length > 0
      ? ` Updated env vars in: ${result.syncedApps.join(', ')} (redeploy apps to apply).`
      : '';
    return res.json({
      ...result,
      message: `Password updated for '${result.service.name}'.${appMsg}`,
    });
  } catch (err) {
    return res.status(400).json({ error: err.message || 'Failed to change service password.' });
  }
});

// ---- MinIO S3 Object Browser & Presigned URLs ----
router.get('/:id/buckets/:bucketName/objects', async (req, res) => {
  const serviceId = parseId(req.params.id);
  if (!serviceId) return res.status(400).json({ error: 'Invalid service ID.' });

  try {
    const listing = await listBucketObjects(serviceId, req.params.bucketName, String(req.query?.prefix || ''));
    return res.json(listing);
  } catch (err) {
    return res.status(400).json({ error: err.message || 'Failed to list bucket objects.' });
  }
});

router.post(
  '/:id/buckets/:bucketName/objects/upload',
  requireRole('admin', 'operator'),
  express.raw({ type: '*/*', limit: '50mb' }),
  async (req, res) => {
    const serviceId = parseId(req.params.id);
    if (!serviceId) return res.status(400).json({ error: 'Invalid service ID.' });

    try {
      let key = '';
      let buffer = null;
      let contentType = 'application/octet-stream';

      if (Buffer.isBuffer(req.body) && req.headers['x-object-key']) {
        key = decodeURIComponent(String(req.headers['x-object-key']));
        buffer = req.body;
        contentType = String(req.headers['content-type'] || 'application/octet-stream');
      } else if (Buffer.isBuffer(req.body)) {
        const parsed = JSON.parse(req.body.toString('utf8'));
        key = parsed.key || '';
        buffer = Buffer.from(String(parsed.contentBase64 || ''), 'base64');
        contentType = parsed.contentType || 'application/octet-stream';
      } else if (req.body && typeof req.body === 'object') {
        key = req.body.key || '';
        buffer = Buffer.from(String(req.body.contentBase64 || ''), 'base64');
        contentType = req.body.contentType || 'application/octet-stream';
      }

      if (!key || !buffer) {
        return res.status(400).json({ error: 'Object key and binary payload are required.' });
      }

      const uploaded = await uploadBucketObject(serviceId, req.params.bucketName, { key, buffer, contentType });
      void recordAudit({
        req,
        action: 'storage.object_upload',
        targetType: 'service',
        targetId: serviceId,
        targetName: `${req.params.bucketName}/${uploaded.key}`,
        details: { sizeBytes: buffer.length },
      });
      return res.status(201).json({ ...uploaded, sizeBytes: buffer.length });
    } catch (err) {
      return res.status(400).json({ error: err.message || 'Failed to upload object.' });
    }
  }
);

router.get('/:id/buckets/:bucketName/objects/download', async (req, res) => {
  const serviceId = parseId(req.params.id);
  if (!serviceId) return res.status(400).json({ error: 'Invalid service ID.' });
  const key = String(req.query?.key || '');
  if (!key) return res.status(400).json({ error: 'Object key is required.' });

  try {
    const obj = await downloadBucketObject(serviceId, req.params.bucketName, key);
    const filename = basename(key).replace(/["\r\n]/g, '') || 'download';
    res.setHeader('Content-Type', obj.contentType || 'application/octet-stream');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    return res.send(obj.buffer);
  } catch (err) {
    return res.status(400).json({ error: err.message || 'Failed to download object.' });
  }
});

router.post('/:id/buckets/:bucketName/objects/presign', async (req, res) => {
  const serviceId = parseId(req.params.id);
  if (!serviceId) return res.status(400).json({ error: 'Invalid service ID.' });
  const key = String(req.body?.key || '');
  if (!key) return res.status(400).json({ error: 'Object key is required.' });

  try {
    const result = await presignBucketObject(serviceId, req.params.bucketName, {
      key,
      expiresInSeconds: req.body?.expiresInSeconds || 3600,
      method: req.body?.method === 'PUT' ? 'PUT' : 'GET',
    });
    return res.json(result);
  } catch (err) {
    return res.status(400).json({ error: err.message || 'Failed to generate presigned URL.' });
  }
});

router.delete('/:id/buckets/:bucketName/objects', requireRole('admin', 'operator'), async (req, res) => {
  const serviceId = parseId(req.params.id);
  if (!serviceId) return res.status(400).json({ error: 'Invalid service ID.' });
  const key = String(req.query?.key || req.body?.key || '');
  if (!key) return res.status(400).json({ error: 'Object key is required.' });

  try {
    await deleteBucketObject(serviceId, req.params.bucketName, key);
    void recordAudit({
      req,
      action: 'storage.object_delete',
      targetType: 'service',
      targetId: serviceId,
      targetName: `${req.params.bucketName}/${key}`,
    });
    return res.json({ message: `Deleted object '${key}'.` });
  } catch (err) {
    return res.status(400).json({ error: err.message || 'Failed to delete object.' });
  }
});

// ---- Managed Database Automated Backups & Schedules ----
router.get('/backups/:backupId/download', async (req, res) => {
  const backupId = parseId(req.params.backupId);
  if (!backupId) return res.status(400).json({ error: 'Invalid backup ID.' });

  try {
    const sql = getDb();
    const rows = await sql`SELECT * FROM service_backups WHERE id = ${backupId}`;
    if (!rows[0]) return res.status(404).json({ error: 'Backup not found.' });
    const buf = await getBackupArchiveBuffer(rows[0]);
    const fileLabel = basename(rows[0].object_key || rows[0].file_path || `backup-${backupId}.gz`);
    res.setHeader('Content-Type', 'application/gzip');
    res.setHeader('Content-Disposition', `attachment; filename="${fileLabel}"`);
    return res.send(buf);
  } catch (err) {
    return res.status(400).json({ error: err.message || 'Failed to download backup archive.' });
  }
});

router.delete('/backups/:backupId', requireRole('admin', 'operator'), async (req, res) => {
  const backupId = parseId(req.params.backupId);
  if (!backupId) return res.status(400).json({ error: 'Invalid backup ID.' });

  try {
    await deleteBackupRecord(backupId);
    return res.json({ message: 'Backup deleted.' });
  } catch (err) {
    return res.status(404).json({ error: err.message || 'Backup not found.' });
  }
});

router.get('/:id/backups', async (req, res) => {
  const serviceId = parseId(req.params.id);
  if (!serviceId) return res.status(400).json({ error: 'Invalid service ID.' });

  try {
    const sql = getDb();
    const [backups, scheduleRows] = await Promise.all([
      sql`SELECT * FROM service_backups WHERE service_id = ${serviceId} ORDER BY id DESC LIMIT 50`,
      sql`SELECT * FROM backup_schedules WHERE service_id = ${serviceId} LIMIT 1`,
    ]);
    return res.json({ backups, schedule: scheduleRows[0] || null });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to load service backups.' });
  }
});

router.post('/:id/backups', requireRole('admin', 'operator'), async (req, res) => {
  const serviceId = parseId(req.params.id);
  if (!serviceId) return res.status(400).json({ error: 'Invalid service ID.' });

  try {
    const backup = await runServiceBackup(serviceId, {
      storageTarget: req.body?.storageTarget ?? req.body?.storage_target ?? 'local',
      minioServiceId: req.body?.minioServiceId ?? req.body?.minio_service_id,
      bucketName: req.body?.bucketName ?? req.body?.bucket_name,
      triggeredBy: 'manual',
    });
    void recordAudit({
      req,
      action: 'service.backup_create',
      targetType: 'service',
      targetId: serviceId,
      targetName: backup.service_name,
      details: { storageTarget: backup.storage_target, sizeBytes: Number(backup.size_bytes || 0) },
    });
    return res.status(201).json(backup);
  } catch (err) {
    return res.status(400).json({ error: err.message || 'Database backup failed.' });
  }
});

router.post('/:id/backups/:backupId/restore', requireRole('admin', 'operator'), async (req, res) => {
  const serviceId = parseId(req.params.id);
  const backupId = parseId(req.params.backupId);
  if (!serviceId || !backupId) return res.status(400).json({ error: 'Invalid service or backup ID.' });

  try {
    const result = await restoreServiceBackup(serviceId, backupId);
    void recordAudit({
      req,
      action: 'service.backup_restore',
      targetType: 'service',
      targetId: serviceId,
      targetName: result.serviceName,
      details: { backupId },
    });
    return res.json({ message: `Database '${result.serviceName}' restored from backup #${backupId}.`, ...result });
  } catch (err) {
    return res.status(400).json({ error: err.message || 'Failed to restore backup.' });
  }
});

router.put('/:id/backup-schedule', requireRole('admin', 'operator'), async (req, res) => {
  const serviceId = parseId(req.params.id);
  if (!serviceId) return res.status(400).json({ error: 'Invalid service ID.' });

  try {
    const schedule = await saveBackupSchedule(serviceId, req.body || {});
    void recordAudit({
      req,
      action: 'service.backup_schedule',
      targetType: 'service',
      targetId: serviceId,
      targetName: String(serviceId),
      details: { enabled: schedule.enabled, cron: schedule.cron_expr, storageTarget: schedule.storage_target },
    });
    return res.json(schedule);
  } catch (err) {
    return res.status(400).json({ error: err.message || 'Failed to save backup schedule.' });
  }
});

router.post('/:id/:action', requireRole('admin', 'operator'), async (req, res) => {
  const serviceId = parseId(req.params.id);
  if (!serviceId) return res.status(400).json({ error: 'Invalid service ID.' });

  const action = String(req.params.action || '').toLowerCase();
  if (!['start', 'stop', 'restart'].includes(action)) {
    return res.status(400).json({ error: 'Unsupported action.' });
  }

  try {
    const updated = await controlManagedService(serviceId, action, req.user?.role);
    void recordAudit({
      req,
      action: `service.${action}`,
      targetType: 'service',
      targetId: updated.id,
      targetName: updated.name,
    });
    return res.json(updated);
  } catch (err) {
    return res.status(400).json({ error: err.message || `Failed to ${action} service.` });
  }
});

router.delete('/:id', requireRole('admin', 'operator'), async (req, res) => {
  const serviceId = parseId(req.params.id);
  if (!serviceId) return res.status(400).json({ error: 'Invalid service ID.' });

  try {
    const removeVolume = req.query.removeVolume === 'true' || req.body?.removeVolume === true;
    const deleted = await deleteManagedService(serviceId, removeVolume);
    void recordAudit({
      req,
      action: 'service.delete',
      targetType: 'service',
      targetId: deleted.id,
      targetName: deleted.name,
      details: { removeVolume },
    });
    return res.json({ message: `Service '${deleted.name}' deleted.` });
  } catch (err) {
    return res.status(404).json({ error: err.message || 'Failed to delete service.' });
  }
});

export default router;
