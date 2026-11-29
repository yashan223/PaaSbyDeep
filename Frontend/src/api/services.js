import client from './client';

export const getServiceTemplates = () => client.get('/services/templates').then((r) => r.data);

export const getServices = () => client.get('/services').then((r) => r.data);

export const createService = (data) => client.post('/services', data).then((r) => r.data);

export const controlService = (id, action) =>
  client.post(`/services/${id}/${action}`).then((r) => r.data);

export const setServiceAccess = (id, publicAccess) =>
  client.post(`/services/${id}/access`, { publicAccess }).then((r) => r.data);

export const changeServicePassword = (id, payload) =>
  client.post(`/services/${id}/password`, payload).then((r) => r.data);

export const getServiceLogs = (id, tail = 200) =>
  client.get(`/services/${id}/logs`, { params: { tail } }).then((r) => r.data);

export const attachServiceToApp = (id, appId, envKey, bucketName = '') =>
  client.post(`/services/${id}/attach`, {
    appId,
    envKey,
    bucketName: bucketName || undefined,
  }).then((r) => r.data);

export const listServiceBuckets = (id) =>
  client.get(`/services/${id}/buckets`).then((r) => r.data);

export const createServiceBucket = (id, payload) =>
  client.post(`/services/${id}/buckets`, payload).then((r) => r.data);

export const deleteServiceBucket = (id, bucketName) =>
  client.delete(`/services/${id}/buckets/${encodeURIComponent(bucketName)}`).then((r) => r.data);

export const listBucketObjects = (id, bucketName, prefix = '') =>
  client
    .get(`/services/${id}/buckets/${encodeURIComponent(bucketName)}/objects`, { params: prefix ? { prefix } : undefined })
    .then((r) => r.data);

export const uploadBucketObject = (id, bucketName, key, file) =>
  client
    .post(`/services/${id}/buckets/${encodeURIComponent(bucketName)}/objects/upload`, file, {
      headers: {
        'Content-Type': file.type || 'application/octet-stream',
        'X-Object-Key': encodeURIComponent(key),
      },
    })
    .then((r) => r.data);

export const downloadBucketObject = (id, bucketName, key) =>
  client.get(`/services/${id}/buckets/${encodeURIComponent(bucketName)}/objects/download`, {
    params: { key },
    responseType: 'blob',
  });

export const presignBucketObject = (id, bucketName, key, expiresInSeconds = 3600) =>
  client
    .post(`/services/${id}/buckets/${encodeURIComponent(bucketName)}/objects/presign`, { key, expiresInSeconds })
    .then((r) => r.data);

export const deleteBucketObject = (id, bucketName, key) =>
  client
    .delete(`/services/${id}/buckets/${encodeURIComponent(bucketName)}/objects`, { params: { key } })
    .then((r) => r.data);

export const getServiceBackups = (id) =>
  client.get(`/services/${id}/backups`).then((r) => r.data);

export const createServiceBackup = (id, payload) =>
  client.post(`/services/${id}/backups`, payload).then((r) => r.data);

export const restoreServiceBackup = (id, backupId) =>
  client.post(`/services/${id}/backups/${backupId}/restore`).then((r) => r.data);

export const deleteServiceBackup = (backupId) =>
  client.delete(`/services/backups/${backupId}`).then((r) => r.data);

export const downloadServiceBackup = (backupId) =>
  client.get(`/services/backups/${backupId}/download`, { responseType: 'blob' });

export const saveBackupSchedule = (id, payload) =>
  client.put(`/services/${id}/backup-schedule`, payload).then((r) => r.data);

export const deleteService = (id, removeVolume = false) =>
  client.delete(`/services/${id}`, { params: { removeVolume: String(removeVolume) } }).then((r) => r.data);
