import { useState, useEffect, useCallback } from 'react';
import {
  Archive, Download, RotateCcw, Trash2, Clock, Plus, RefreshCw, X,
} from 'lucide-react';
import StatusBadge from './StatusBadge';
import { formatBytes } from '../utils/format';
import {
  getServiceBackups,
  createServiceBackup,
  restoreServiceBackup,
  deleteServiceBackup,
  downloadServiceBackup,
  saveBackupSchedule,
  listServiceBuckets,
} from '../api/services';

/**
 * Modal for creating, downloading, restoring, and scheduling database backups (local or MinIO S3).
 */
function ServiceBackupsModal({ isOpen, service, allServices = [], canManage, onClose }) {
  const [backups, setBackups] = useState([]);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const minioServices = allServices.filter((s) => s.service_type === 'minio');
  const [storageTarget, setStorageTarget] = useState('local');
  const [minioServiceId, setMinioServiceId] = useState('');
  const [bucketName, setBucketName] = useState('');
  const [buckets, setBuckets] = useState([]);
  const effectiveMinioId = minioServiceId || (minioServices[0]?.id ? String(minioServices[0].id) : '');

  const [schedEnabled, setSchedEnabled] = useState(false);
  const [schedCron, setSchedCron] = useState('0 2 * * *');
  const [schedRetention, setSchedRetention] = useState('7');

  const loadData = useCallback(async (svcId) => {
    setLoading(true);
    setError('');
    try {
      const res = await getServiceBackups(svcId);
      setBackups(Array.isArray(res?.backups) ? res.backups : []);
      if (res?.schedule) {
        setSchedEnabled(Boolean(res.schedule.enabled));
        setSchedCron(res.schedule.cron_expr || '0 2 * * *');
        setStorageTarget(res.schedule.storage_target || 'local');
        setMinioServiceId(res.schedule.minio_service_id ? String(res.schedule.minio_service_id) : '');
        setBucketName(res.schedule.bucket_name || '');
        setSchedRetention(String(res.schedule.retention_count || 7));
      }
    } catch (err) {
      setError(err?.response?.data?.error || 'Failed to load database backups.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!isOpen || !service?.id) return undefined;
    let active = true;
    getServiceBackups(service.id)
      .then((res) => {
        if (!active) return;
        setBackups(Array.isArray(res?.backups) ? res.backups : []);
        if (res?.schedule) {
          setSchedEnabled(Boolean(res.schedule.enabled));
          setSchedCron(res.schedule.cron_expr || '0 2 * * *');
          setStorageTarget(res.schedule.storage_target || 'local');
          setMinioServiceId(res.schedule.minio_service_id ? String(res.schedule.minio_service_id) : '');
          setBucketName(res.schedule.bucket_name || '');
          setSchedRetention(String(res.schedule.retention_count || 7));
        }
      })
      .catch((err) => {
        if (active) setError(err?.response?.data?.error || 'Failed to load database backups.');
      });
    return () => { active = false; };
  }, [isOpen, service?.id]);

  useEffect(() => {
    if (!isOpen || storageTarget !== 'minio' || !effectiveMinioId) return undefined;
    let active = true;
    listServiceBuckets(effectiveMinioId)
      .then((res) => {
        if (!active) return;
        const list = Array.isArray(res?.buckets) ? res.buckets : [];
        setBuckets(list);
        setBucketName((prev) => prev || list[0]?.name || '');
      })
      .catch(() => {
        if (active) setBuckets([]);
      });
    return () => { active = false; };
  }, [isOpen, storageTarget, effectiveMinioId]);

  if (!isOpen || !service) return null;

  const visibleBuckets = storageTarget === 'minio' && effectiveMinioId ? buckets : [];

  const handleRunBackup = async () => {
    setBusy('create');
    setError('');
    setNotice('');
    try {
      await createServiceBackup(service.id, {
        storageTarget,
        minioServiceId: storageTarget === 'minio' ? Number(effectiveMinioId) : undefined,
        bucketName: storageTarget === 'minio' ? bucketName.trim().toLowerCase() : undefined,
      });
      setNotice(`Backup created cleanly for '${service.name}'.`);
      await loadData(service.id);
    } catch (err) {
      setError(err?.response?.data?.error || 'Failed to create backup.');
    } finally {
      setBusy('');
    }
  };

  const handleSaveSchedule = async (e) => {
    e.preventDefault();
    setBusy('schedule');
    setError('');
    setNotice('');
    try {
      await saveBackupSchedule(service.id, {
        enabled: schedEnabled,
        cronExpr: schedCron.trim(),
        storageTarget,
        minioServiceId: storageTarget === 'minio' ? Number(effectiveMinioId) : undefined,
        bucketName: storageTarget === 'minio' ? bucketName.trim().toLowerCase() : undefined,
        retentionCount: Number(schedRetention) || 7,
      });
      setNotice('Automated backup schedule updated.');
      await loadData(service.id);
    } catch (err) {
      setError(err?.response?.data?.error || 'Failed to save backup schedule.');
    } finally {
      setBusy('');
    }
  };

  const handleRestore = async (bkp) => {
    setBusy(`restore-${bkp.id}`);
    setError('');
    setNotice('');
    try {
      const res = await restoreServiceBackup(service.id, bkp.id);
      setNotice(res.message || `Restored backup #${bkp.id}.`);
    } catch (err) {
      setError(err?.response?.data?.error || 'Restore failed.');
    } finally {
      setBusy('');
    }
  };

  const handleDownload = async (bkp) => {
    setBusy(`dl-${bkp.id}`);
    setError('');
    try {
      const res = await downloadServiceBackup(bkp.id);
      const blob = new Blob([res.data], { type: 'application/gzip' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${service.name}-backup-${bkp.id}.gz`;
      a.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      setError(err?.response?.data?.error || 'Download failed.');
    } finally {
      setBusy('');
    }
  };

  const handleDelete = async (backupId) => {
    setBusy(`del-${backupId}`);
    setError('');
    try {
      await deleteServiceBackup(backupId);
      setNotice(`Backup #${backupId} deleted.`);
      await loadData(service.id);
    } catch (err) {
      setError(err?.response?.data?.error || 'Failed to delete backup.');
    } finally {
      setBusy('');
    }
  };

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal modal--wide" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <h3 className="modal-title" style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            <Archive size={17} /> Database Backups — {service.name}
          </h3>
          <div style={{ display: 'flex', gap: '6px' }}>
            <button type="button" className="btn btn-xs btn-secondary" onClick={() => loadData(service.id)} disabled={loading}>
              <RefreshCw size={12} /> Refresh
            </button>
            <button type="button" className="modal-close" onClick={onClose}><X size={16} /></button>
          </div>
        </div>

        <div className="modal-body">
          {error && <div className="alert alert-error" style={{ marginBottom: '12px' }}>{error}</div>}
          {notice && <div className="alert alert-success" style={{ marginBottom: '12px' }}>{notice}</div>}

          {canManage && (
            <form onSubmit={handleSaveSchedule} className="bucket-create-form">
              <div className="form-row">
                <div className="form-group">
                  <label className="form-label" htmlFor="bkp-target">Storage Target</label>
                  <select
                    id="bkp-target"
                    className="form-input"
                    value={storageTarget}
                    onChange={(e) => setStorageTarget(e.target.value)}
                  >
                    <option value="local">Local Server Disk</option>
                    {minioServices.length > 0 && <option value="minio">MinIO S3 Bucket</option>}
                  </select>
                </div>

                {storageTarget === 'minio' && (
                  <>
                    <div className="form-group">
                      <label className="form-label" htmlFor="bkp-minio">MinIO Service</label>
                      <select
                        id="bkp-minio"
                        className="form-input"
                        value={effectiveMinioId}
                        onChange={(e) => setMinioServiceId(e.target.value)}
                      >
                        {minioServices.map((m) => (
                          <option key={m.id} value={String(m.id)}>{m.name}</option>
                        ))}
                      </select>
                    </div>
                    <div className="form-group">
                      <label className="form-label" htmlFor="bkp-bucket">Bucket Name</label>
                      {visibleBuckets.length > 0 ? (
                        <select
                          id="bkp-bucket"
                          className="form-input"
                          value={bucketName}
                          onChange={(e) => setBucketName(e.target.value)}
                        >
                          {visibleBuckets.map((b) => (
                            <option key={b.name} value={b.name}>{b.name}</option>
                          ))}
                        </select>
                      ) : (
                        <input
                          id="bkp-bucket"
                          type="text"
                          className="form-input"
                          value={bucketName}
                          onChange={(e) => setBucketName(e.target.value)}
                          placeholder="db-backups"
                        />
                      )}
                    </div>
                  </>
                )}
              </div>

              <div className="form-row" style={{ alignItems: 'flex-end' }}>
                <div className="form-group" style={{ marginBottom: 0 }}>
                  <label className="form-label" htmlFor="bkp-cron">Schedule Cron (UTC)</label>
                  <input
                    id="bkp-cron"
                    type="text"
                    className="form-input"
                    value={schedCron}
                    onChange={(e) => setSchedCron(e.target.value)}
                    placeholder="0 2 * * * (@daily / @hourly)"
                  />
                </div>
                <div className="form-group" style={{ marginBottom: 0, maxWidth: '130px' }}>
                  <label className="form-label" htmlFor="bkp-ret">Keep Snapshots</label>
                  <input
                    id="bkp-ret"
                    type="number"
                    min="1"
                    max="90"
                    className="form-input"
                    value={schedRetention}
                    onChange={(e) => setSchedRetention(e.target.value)}
                  />
                </div>
                <label className="ssl-checkbox-label" style={{ paddingBottom: '10px' }}>
                  <input type="checkbox" checked={schedEnabled} onChange={(e) => setSchedEnabled(e.target.checked)} />
                  <span>Auto Schedule</span>
                </label>
                <div className="action-btns">
                  <button type="submit" className="btn btn-secondary btn-sm" disabled={busy === 'schedule'}>
                    <Clock size={13} /> {busy === 'schedule' ? 'Saving…' : 'Save Schedule'}
                  </button>
                  <button type="button" className="btn btn-primary btn-sm" onClick={handleRunBackup} disabled={busy === 'create'}>
                    <Plus size={13} /> {busy === 'create' ? 'Backing up…' : 'Backup Now'}
                  </button>
                </div>
              </div>
            </form>
          )}

          {loading && backups.length === 0 ? (
            <div className="loading-state">Loading snapshots…</div>
          ) : backups.length === 0 ? (
            <div className="empty-state-sm">No snapshots recorded for this database yet.</div>
          ) : (
            <div className="table-wrapper">
              <table className="table">
                <thead>
                  <tr>
                    <th>ID</th>
                    <th>Status</th>
                    <th>Storage</th>
                    <th>Size</th>
                    <th>Created</th>
                    <th>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {backups.map((b) => (
                    <tr key={b.id}>
                      <td><code>#{b.id}</code></td>
                      <td><StatusBadge status={b.status} /></td>
                      <td>
                        {b.storage_target === 'minio'
                          ? <span className="project-type-pill">minio/{b.bucket_name}</span>
                          : <span className="project-type-pill">local</span>}
                      </td>
                      <td>{b.size_bytes ? formatBytes(Number(b.size_bytes)) : '—'}</td>
                      <td>{b.created_at ? new Date(b.created_at).toLocaleString() : '—'}</td>
                      <td>
                        <div className="action-btns">
                          {b.status === 'success' && (
                            <>
                              <button
                                type="button"
                                className="btn btn-xs btn-secondary"
                                onClick={() => handleDownload(b)}
                                disabled={busy === `dl-${b.id}`}
                              >
                                <Download size={11} /> Download
                              </button>
                              {canManage && (
                                <button
                                  type="button"
                                  className="btn btn-xs btn-primary"
                                  onClick={() => handleRestore(b)}
                                  disabled={busy === `restore-${b.id}`}
                                >
                                  <RotateCcw size={11} /> {busy === `restore-${b.id}` ? 'Restoring…' : 'Restore'}
                                </button>
                              )}
                            </>
                          )}
                          {canManage && (
                            <button
                              type="button"
                              className="btn btn-xs btn-danger"
                              onClick={() => handleDelete(b.id)}
                              disabled={busy === `del-${b.id}`}
                            >
                              <Trash2 size={11} />
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

export default ServiceBackupsModal;
