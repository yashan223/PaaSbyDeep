import { useState, useEffect, useCallback, useRef } from 'react';
import {
  HardDrive, Plus, Trash2, RefreshCw, ExternalLink, Lock, Globe, X,
  Folder, File, ArrowLeft, Upload, Download, Link2, Copy, Check,
} from 'lucide-react';
import { formatBytes } from '../utils/format';
import {
  listServiceBuckets, createServiceBucket, deleteServiceBucket,
  listBucketObjects, uploadBucketObject, downloadBucketObject, deleteBucketObject, presignBucketObject,
} from '../api/services';

const BUCKET_NAME_REGEX = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;

/**
 * Modal for managing S3 buckets, browsing files/folders, uploading/downloading objects,
 * and generating SigV4 presigned URLs inside a MinIO managed service.
 */
function StorageBucketsModal({ isOpen, service, canManage, onClose }) {
  const [buckets, setBuckets] = useState([]);
  const [loading, setLoading] = useState(false);
  const [syncWarning, setSyncWarning] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [bucketName, setBucketName] = useState('');
  const [publicRead, setPublicRead] = useState(false);
  const [creating, setCreating] = useState(false);
  const [busyBucket, setBusyBucket] = useState('');

  // File browser state when a bucket is opened
  const [activeBucket, setActiveBucket] = useState(null);
  const [prefix, setPrefix] = useState('');
  const [folders, setFolders] = useState([]);
  const [objects, setObjects] = useState([]);
  const [objectsLoading, setObjectsLoading] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [presignedInfo, setPresignedInfo] = useState(null);
  const [copiedPresign, setCopiedPresign] = useState(false);
  const fileInputRef = useRef(null);

  const loadBuckets = useCallback(async (serviceId) => {
    setLoading(true);
    setError('');
    try {
      const res = await listServiceBuckets(serviceId);
      setBuckets(Array.isArray(res?.buckets) ? res.buckets : []);
      setSyncWarning(res?.syncWarning || '');
    } catch (err) {
      setError(err?.response?.data?.error || 'Failed to load storage buckets.');
    } finally {
      setLoading(false);
    }
  }, []);

  const loadObjects = useCallback(async (serviceId, bName, nextPrefix = '') => {
    setObjectsLoading(true);
    setError('');
    try {
      const res = await listBucketObjects(serviceId, bName, nextPrefix);
      setPrefix(res.prefix || '');
      setFolders(Array.isArray(res.folders) ? res.folders : []);
      setObjects(Array.isArray(res.objects) ? res.objects : []);
    } catch (err) {
      setError(err?.response?.data?.error || 'Failed to list bucket objects.');
    } finally {
      setObjectsLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!isOpen || !service?.id) return undefined;
    let active = true;
    listServiceBuckets(service.id)
      .then((res) => {
        if (!active) return;
        setActiveBucket(null);
        setPrefix('');
        setPresignedInfo(null);
        setBuckets(Array.isArray(res?.buckets) ? res.buckets : []);
        setSyncWarning(res?.syncWarning || '');
        setError('');
        setNotice('');
      })
      .catch((err) => {
        if (active) setError(err?.response?.data?.error || 'Failed to load storage buckets.');
      });
    return () => { active = false; };
  }, [isOpen, service?.id]);

  if (!isOpen || !service) return null;

  const handleCreateBucket = async (e) => {
    e.preventDefault();
    const cleaned = bucketName.trim().toLowerCase();
    setError('');
    setNotice('');
    if (!BUCKET_NAME_REGEX.test(cleaned)) {
      setError('Bucket name must be 3-63 characters using lowercase letters, numbers, or hyphens.');
      return;
    }
    setCreating(true);
    try {
      await createServiceBucket(service.id, { name: cleaned, publicRead });
      setBucketName('');
      setPublicRead(false);
      setNotice(`Bucket '${cleaned}' created.`);
      await loadBuckets(service.id);
    } catch (err) {
      setError(err?.response?.data?.error || 'Failed to create bucket.');
    } finally {
      setCreating(false);
    }
  };

  const handleDeleteBucket = async (name) => {
    setBusyBucket(name);
    setError('');
    setNotice('');
    try {
      const res = await deleteServiceBucket(service.id, name);
      setNotice(res.message || `Bucket '${name}' deleted.`);
      await loadBuckets(service.id);
    } catch (err) {
      setError(err?.response?.data?.error || 'Failed to delete bucket.');
    } finally {
      setBusyBucket('');
    }
  };

  const openBucketBrowser = (name) => {
    setActiveBucket(name);
    setPresignedInfo(null);
    setNotice('');
    void loadObjects(service.id, name, '');
  };

  const handleUploadFile = async (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file || !activeBucket) return;
    const key = `${prefix}${file.name}`;
    setUploading(true);
    setError('');
    setNotice('');
    try {
      await uploadBucketObject(service.id, activeBucket, key, file);
      setNotice(`Uploaded '${key}' (${formatBytes(file.size)}).`);
      await loadObjects(service.id, activeBucket, prefix);
    } catch (err) {
      setError(err?.response?.data?.error || 'Failed to upload file.');
    } finally {
      setUploading(false);
    }
  };

  const handleDownloadObject = async (obj) => {
    setError('');
    try {
      const res = await downloadBucketObject(service.id, activeBucket, obj.key);
      const blob = new Blob([res.data], { type: res.headers?.['content-type'] || 'application/octet-stream' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = obj.name || 'file';
      a.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      setError(err?.response?.data?.error || 'Failed to download object.');
    }
  };

  const handlePresignObject = async (obj) => {
    setError('');
    try {
      const res = await presignBucketObject(service.id, activeBucket, obj.key, 3600);
      setPresignedInfo({ key: obj.key, ...res });
      setCopiedPresign(false);
    } catch (err) {
      setError(err?.response?.data?.error || 'Failed to generate presigned URL.');
    }
  };

  const handleDeleteObject = async (obj) => {
    setError('');
    setNotice('');
    try {
      await deleteBucketObject(service.id, activeBucket, obj.key);
      setNotice(`Deleted '${obj.key}'.`);
      await loadObjects(service.id, activeBucket, prefix);
    } catch (err) {
      setError(err?.response?.data?.error || 'Failed to delete object.');
    }
  };

  const navigateUp = () => {
    const parts = prefix.replace(/\/$/, '').split('/').filter(Boolean);
    parts.pop();
    const nextPrefix = parts.length > 0 ? `${parts.join('/')}/` : '';
    void loadObjects(service.id, activeBucket, nextPrefix);
  };

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal modal--wide" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <h3 className="modal-title" style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            {activeBucket && (
              <button
                type="button"
                className="btn btn-xs btn-secondary"
                onClick={() => { setActiveBucket(null); setPresignedInfo(null); }}
              >
                <ArrowLeft size={12} /> Buckets
              </button>
            )}
            <HardDrive size={17} />
            {activeBucket ? `${service.name} / ${activeBucket}` : `Storage Buckets — ${service.name}`}
          </h3>
          <div style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
            <button
              type="button"
              className="btn btn-xs btn-secondary"
              onClick={() => activeBucket ? loadObjects(service.id, activeBucket, prefix) : loadBuckets(service.id)}
              disabled={loading || objectsLoading}
            >
              <RefreshCw size={12} /> Refresh
            </button>
            <button type="button" className="modal-close" onClick={onClose} aria-label="Close">
              <X size={16} />
            </button>
          </div>
        </div>

        <div className="modal-body">
          <div className="bucket-endpoint-bar">
            <span className="form-hint">
              {service.public_access
                ? <>Public S3 API: <code>{service.external_url}</code></>
                : <>Internal S3 API: <code>{service.internal_url}</code> (Private mode)</>}
            </span>
            {service.public_access && service.console_url ? (
              <a href={service.console_url} target="_blank" rel="noreferrer" className="app-access-link">
                MinIO Console <ExternalLink size={11} />
              </a>
            ) : (
              <span className="form-hint">Console port: :{service.console_port || 9001} (127.0.0.1)</span>
            )}
          </div>

          {syncWarning && <div className="alert alert-warning" style={{ marginBottom: '12px' }}>{syncWarning}</div>}
          {error && <div className="alert alert-error" style={{ marginBottom: '12px' }}>{error}</div>}
          {notice && <div className="alert alert-success" style={{ marginBottom: '12px' }}>{notice}</div>}

          {!activeBucket ? (
            <>
              {canManage && (
                <form className="bucket-create-form" onSubmit={handleCreateBucket}>
                  <div className="bucket-create-row">
                    <div className="bucket-create-input-wrap">
                      <label className="form-label" htmlFor="new-bucket-name">Bucket Name *</label>
                      <input
                        id="new-bucket-name"
                        type="text"
                        className="form-input"
                        value={bucketName}
                        onChange={(e) => setBucketName(e.target.value)}
                      />
                    </div>
                    <button type="submit" className="btn btn-primary" disabled={creating}>
                      <Plus size={14} /> {creating ? 'Creating…' : 'Create Bucket'}
                    </button>
                  </div>
                  <span className="form-hint" style={{ display: 'block', marginTop: '6px' }}>
                    3–63 lowercase letters, numbers, or hyphens
                  </span>
                  <label className="ssl-checkbox-label" style={{ marginTop: '8px' }}>
                    <input type="checkbox" checked={publicRead} onChange={(e) => setPublicRead(e.target.checked)} />
                    <span>Public read access (allow anonymous GET object URLs)</span>
                  </label>
                </form>
              )}

              <div className="bucket-list-wrap">
                {loading && buckets.length === 0 ? (
                  <div className="loading-state">Loading buckets…</div>
                ) : buckets.length === 0 ? (
                  <div className="empty-state-sm">No storage buckets created yet.</div>
                ) : (
                  <div className="bucket-list">
                    {buckets.map((b) => (
                      <div key={b.name} className="bucket-row">
                        <div className="bucket-row-main">
                          <button
                            type="button"
                            className="bucket-row-name"
                            style={{ background: 'none', border: 'none', cursor: 'pointer', padding: 0, textAlign: 'left' }}
                            onClick={() => openBucketBrowser(b.name)}
                            title="Open object browser"
                          >
                            {b.name}
                          </button>
                          <span className={`bucket-access-pill ${b.public_read ? 'bucket-access-pill--public' : ''}`}>
                            {b.public_read ? <><Globe size={11} /> Public Read</> : <><Lock size={11} /> Private</>}
                          </span>
                        </div>
                        <div className="bucket-row-actions">
                          <button
                            type="button"
                            className="btn btn-xs btn-secondary"
                            onClick={() => openBucketBrowser(b.name)}
                          >
                            <Folder size={12} /> Browse Files
                          </button>
                          {canManage && (
                            <button
                              type="button"
                              className="btn btn-xs btn-danger"
                              disabled={busyBucket === b.name}
                              onClick={() => handleDeleteBucket(b.name)}
                              title={`Delete bucket ${b.name}`}
                            >
                              <Trash2 size={12} />
                            </button>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </>
          ) : (
            <div>
              <div className="bucket-endpoint-bar">
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                  {prefix && (
                    <button type="button" className="btn btn-xs btn-secondary" onClick={navigateUp}>
                      <ArrowLeft size={11} /> Up
                    </button>
                  )}
                  <span className="form-hint">
                    Path: <code>/{activeBucket}/{prefix}</code>
                  </span>
                </div>
                {canManage && (
                  <>
                    <input ref={fileInputRef} type="file" style={{ display: 'none' }} onChange={handleUploadFile} />
                    <button
                      type="button"
                      className="btn btn-primary btn-xs"
                      onClick={() => fileInputRef.current?.click()}
                      disabled={uploading}
                    >
                      <Upload size={12} /> {uploading ? 'Uploading…' : 'Upload File'}
                    </button>
                  </>
                )}
              </div>

              {presignedInfo && (
                <div className="service-conn-box" style={{ marginBottom: '12px' }}>
                  <div className="code-block-header">
                    <span className="form-hint">
                      Presigned GET URL ({presignedInfo.key} · expires in 1h{!presignedInfo.isPublicReachable ? ' · enable Public/Domain for external share' : ''})
                    </span>
                    <button
                      type="button"
                      className="btn btn-xs btn-secondary"
                      onClick={() => {
                        navigator.clipboard?.writeText(presignedInfo.url).then(() => {
                          setCopiedPresign(true);
                          setTimeout(() => setCopiedPresign(false), 2000);
                        }).catch(() => {});
                      }}
                    >
                      {copiedPresign ? <><Check size={11} /> Copied</> : <><Copy size={11} /> Copy</>}
                    </button>
                  </div>
                  <code className="webhook-url">{presignedInfo.url}</code>
                </div>
              )}

              {objectsLoading ? (
                <div className="loading-state">Listing objects…</div>
              ) : folders.length === 0 && objects.length === 0 ? (
                <div className="empty-state-sm">Bucket path is empty. Upload a file above.</div>
              ) : (
                <div className="bucket-list">
                  {folders.map((folder) => (
                    <div key={folder.prefix} className="bucket-row">
                      <button
                        type="button"
                        className="bucket-row-main"
                        style={{ background: 'none', border: 'none', cursor: 'pointer', padding: 0 }}
                        onClick={() => loadObjects(service.id, activeBucket, folder.prefix)}
                      >
                        <Folder size={14} style={{ color: 'var(--info-text)' }} />
                        <code className="bucket-row-name">{folder.name}/</code>
                      </button>
                    </div>
                  ))}
                  {objects.map((obj) => (
                    <div key={obj.key} className="bucket-row">
                      <div className="bucket-row-main">
                        <File size={14} style={{ color: 'var(--text-secondary)' }} />
                        <code className="bucket-row-name">{obj.name}</code>
                        <span className="form-hint">{formatBytes(obj.size)}</span>
                      </div>
                      <div className="bucket-row-actions">
                        <button
                          type="button"
                          className="btn btn-xs btn-secondary"
                          onClick={() => handleDownloadObject(obj)}
                          title="Download object"
                        >
                          <Download size={11} />
                        </button>
                        <button
                          type="button"
                          className="btn btn-xs btn-secondary"
                          onClick={() => handlePresignObject(obj)}
                          title="Generate presigned URL"
                        >
                          <Link2 size={11} /> Presign
                        </button>
                        {canManage && (
                          <button
                            type="button"
                            className="btn btn-xs btn-danger"
                            onClick={() => handleDeleteObject(obj)}
                            title="Delete object"
                          >
                            <Trash2 size={11} />
                          </button>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

export default StorageBucketsModal;
