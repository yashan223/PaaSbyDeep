import { useParams, useNavigate, Link } from 'react-router-dom';
import { useState, useCallback, useEffect, useMemo, useRef } from 'react';
import {
  Play, RotateCcw, Square, Pencil, Trash2, ArrowLeft, GitBranch, GitCommit, Globe, Clock, Github,
  ShieldCheck, RefreshCw, FileCode2, Plus, ExternalLink, Terminal, Search, X, Copy, Check,
  Activity, HardDrive, HeartPulse, Ban, Layers, GitPullRequest, Cpu,
} from 'lucide-react';
import StatusBadge from '../components/StatusBadge';
import LogViewer from '../components/LogViewer';
import ConfirmModal from '../components/ConfirmModal';
import InstallSslModal from '../components/InstallSslModal';
import NginxConfigModal from '../components/NginxConfigModal';
import SslStatusBadge from '../components/SslStatusBadge';
import DnsRecordHint from '../components/DnsRecordHint';
import ContainerTerminal from '../components/ContainerTerminal';
import { useAuth } from '../context/AuthContext';
import { useWebSocket } from '../context/WebSocketContext';
import {
  getApp, deployApp, cancelDeployment, runCronNow, scaleApp,
  restartApp, stopApp, rollbackApp, deleteApp, getAppLogs,
  getContainerLogs, getContainerStats, getDeployments,
  getAppPreviews, createAppPreview, deleteAppPreview,
} from '../api/apps';
import { getGithubStatus, createGithubWebhook } from '../api/github';
import {
  getAppDomains, getDomainSystemStatus, createDomain, syncNginxConfig, deleteDomain,
} from '../api/domains';
import { buildIpAccessUrl, getPrimaryAppAccess } from '../utils/appUrl';
import { formatBytes, formatDurationSince } from '../utils/format';

function AppDetail() {
  const { id } = useParams();
  const navigate = useNavigate();
  const { user } = useAuth();
  const isAdmin = (user?.role || 'user') === 'admin';
  const canManage = ['admin', 'user'].includes(user?.role || 'user');

  const [app, setApp] = useState(null);
  const [logs, setLogs] = useState('');
  const [logMode, setLogMode] = useState('build');
  const [selectedDeploymentId, setSelectedDeploymentId] = useState('');
  const [activeBuildDeploymentId, setActiveBuildDeploymentId] = useState(null);
  const [runtimeInfo, setRuntimeInfo] = useState({ available: false, running: false, logs: '', reason: '' });
  const [runtimeStats, setRuntimeStats] = useState(null);
  const [runtimeLoading, setRuntimeLoading] = useState(false);
  const [autoRefreshRuntime, setAutoRefreshRuntime] = useState(true);
  const [logSearch, setLogSearch] = useState('');
  const [copiedLogs, setCopiedLogs] = useState(false);
  const logModeInitializedRef = useRef(false);
  const logsSectionRef = useRef(null);
  const [deployments, setDeployments] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [actionError, setActionError] = useState('');
  const [actionLoading, setActionLoading] = useState('');
  const [showDeleteModal, setShowDeleteModal] = useState(false);
  const [rollbackTarget, setRollbackTarget] = useState(null);
  const [ghConnected, setGhConnected] = useState(false);
  const [webhookMsg, setWebhookMsg] = useState('');
  const [webhookBusy, setWebhookBusy] = useState(false);
  const [domains, setDomains] = useState([]);
  const [domainSysStatus, setDomainSysStatus] = useState(null);
  const [domainInput, setDomainInput] = useState('');
  const [domainBusy, setDomainBusy] = useState(false);
  const [domainNotice, setDomainNotice] = useState('');
  const [copiedIpUrl, setCopiedIpUrl] = useState(false);
  const [sslModalDomain, setSslModalDomain] = useState(null);
  const [configModalDomain, setConfigModalDomain] = useState(null);
  const [domainDeleteTarget, setDomainDeleteTarget] = useState(null);
  const [previews, setPreviews] = useState([]);
  const [previewBranch, setPreviewBranch] = useState('');
  const [previewBusy, setPreviewBusy] = useState(false);
  const [scaleInput, setScaleInput] = useState('1');
  const [scaleBusy, setScaleBusy] = useState(false);
  const [webhookProvider, setWebhookProvider] = useState('github');
  const [copiedWebhook, setCopiedWebhook] = useState(false);
  const { subscribe } = useWebSocket();

  const fetchRuntimeLogs = useCallback(async () => {
    setRuntimeLoading(true);
    try {
      const res = await getContainerLogs(id, 300);
      setRuntimeInfo(res || { available: false, running: false, logs: '', reason: '' });
    } catch (err) {
      setRuntimeInfo({
        available: false,
        running: false,
        logs: '',
        reason: err?.response?.data?.error || 'Failed to fetch container runtime logs.',
      });
    } finally {
      setRuntimeLoading(false);
    }
  }, [id]);

  const fetchBuildLogs = useCallback(async (deploymentId) => {
    try {
      const l = await getAppLogs(id, deploymentId || undefined);
      setLogs(Array.isArray(l) ? l : l?.logs ?? '');
      if (l?.deployment_id) setActiveBuildDeploymentId(l.deployment_id);
    } catch {
      // keep existing logs on transient failure
    }
  }, [id]);

  useEffect(() => {
    getGithubStatus()
      .then((d) => setGhConnected(Boolean(d.connected)))
      .catch(() => {});
    getDomainSystemStatus()
      .then((d) => setDomainSysStatus(d))
      .catch(() => {});
  }, []);

  const fetchAll = useCallback(async () => {
    try {
      const [appData, logsData, deplData, domData, prevData] = await Promise.allSettled([
        getApp(id),
        getAppLogs(id, selectedDeploymentId || undefined),
        getDeployments(id),
        getAppDomains(id),
        getAppPreviews(id),
      ]);
      if (appData.status === 'fulfilled') {
        setApp(appData.value);
        setScaleInput(String(appData.value?.replicas || 1));
        setError('');
      } else {
        setError(appData.reason?.response?.data?.error || appData.reason?.response?.data?.message || 'Failed to load app details.');
      }
      if (logsData.status === 'fulfilled') {
        const l = logsData.value;
        setLogs(Array.isArray(l) ? l : l?.logs ?? '');
        if (l?.deployment_id) setActiveBuildDeploymentId(l.deployment_id);
      }
      if (deplData.status === 'fulfilled') {
        const d = deplData.value;
        setDeployments(Array.isArray(d) ? d.slice(0, 15) : (d?.deployments || []).slice(0, 15));
      }
      if (domData.status === 'fulfilled') {
        setDomains(Array.isArray(domData.value) ? domData.value : []);
      }
      if (prevData.status === 'fulfilled') {
        setPreviews(Array.isArray(prevData.value) ? prevData.value : []);
      }
    } catch (err) {
      setError(err?.response?.data?.error || err?.response?.data?.message || 'Failed to load app details.');
    } finally {
      setLoading(false);
    }
  }, [id, selectedDeploymentId]);

  useEffect(() => {
    let active = true;
    logModeInitializedRef.current = false;
    Promise.allSettled([
      getApp(id),
      getAppLogs(id),
      getDeployments(id),
      getAppDomains(id),
      getContainerLogs(id, 300),
      getAppPreviews(id),
    ])
      .then(([appData, logsData, deplData, domData, runtimeData, prevData]) => {
        if (!active) return;
        if (appData.status === 'fulfilled') {
          const loadedApp = appData.value;
          setApp(loadedApp);
          setScaleInput(String(loadedApp?.replicas || 1));
          setError('');
          if (!logModeInitializedRef.current) {
            logModeInitializedRef.current = true;
            if (loadedApp?.status === 'running' && loadedApp?.container_id) {
              setLogMode('runtime');
            }
          }
        } else {
          setError(appData.reason?.response?.data?.error || appData.reason?.response?.data?.message || 'Failed to load app details.');
        }
        if (logsData.status === 'fulfilled') {
          const l = logsData.value;
          setLogs(Array.isArray(l) ? l : l?.logs ?? '');
          if (l?.deployment_id) {
            setActiveBuildDeploymentId(l.deployment_id);
            setSelectedDeploymentId(String(l.deployment_id));
          }
        }
        if (deplData.status === 'fulfilled') {
          const d = deplData.value;
          setDeployments(Array.isArray(d) ? d.slice(0, 15) : (d?.deployments || []).slice(0, 15));
        }
        if (domData.status === 'fulfilled') {
          setDomains(Array.isArray(domData.value) ? domData.value : []);
        }
        if (runtimeData.status === 'fulfilled' && runtimeData.value) {
          setRuntimeInfo(runtimeData.value);
        }
        if (prevData.status === 'fulfilled') {
          setPreviews(Array.isArray(prevData.value) ? prevData.value : []);
        }
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => { active = false; };
  }, [id]);

  useEffect(() => {
    const numericId = Number(id);
    return subscribe((msg) => {
      if (msg.type === 'domains:changed' && (!msg.appId || Number(msg.appId) === numericId)) {
        getAppDomains(id)
          .then((list) => setDomains(Array.isArray(list) ? list : []))
          .catch(() => {});
        return;
      }

      if (msg.type === 'previews:changed' && (!msg.appId || Number(msg.appId) === numericId)) {
        getAppPreviews(id)
          .then((list) => setPreviews(Array.isArray(list) ? list : []))
          .catch(() => {});
        return;
      }

      if (Number(msg.appId) !== numericId) return;

      if (msg.type === 'app:status') {
        setApp((prev) =>
          prev
            ? {
                ...prev,
                status: msg.status,
                ...(msg.healthStatus ? { health_status: msg.healthStatus } : {}),
                ...(msg.lastDeployedAt ? { last_deployed_at: msg.lastDeployedAt } : {}),
              }
            : prev
        );
        if (msg.status === 'running') {
          void fetchRuntimeLogs();
          getContainerStats(id).then(setRuntimeStats).catch(() => {});
        }
      } else if (msg.type === 'app:health') {
        setApp((prev) => (prev ? { ...prev, health_status: msg.healthStatus, last_health_check: msg.checkedAt } : prev));
      } else if (msg.type === 'deploy:log' && msg.chunk) {
        if (!selectedDeploymentId || Number(selectedDeploymentId) === Number(msg.deploymentId)) {
          setLogs((prev) => (typeof prev === 'string' ? prev + msg.chunk : msg.chunk));
        }
      } else if (msg.type === 'deploy:status') {
        if (msg.resetLogs) {
          setSelectedDeploymentId(String(msg.deploymentId));
          setActiveBuildDeploymentId(msg.deploymentId);
          setLogs('');
          setLogMode('build');
        }
        getDeployments(id)
          .then((d) => setDeployments(Array.isArray(d) ? d.slice(0, 15) : []))
          .catch(() => {});
      }
    });
  }, [id, subscribe, selectedDeploymentId, fetchRuntimeLogs]);

  useEffect(() => {
    if (logMode !== 'runtime' || !autoRefreshRuntime || app?.status !== 'running') {
      return undefined;
    }
    const timer = setInterval(() => {
      void fetchRuntimeLogs();
    }, 3000);
    return () => clearInterval(timer);
  }, [logMode, autoRefreshRuntime, app?.status, fetchRuntimeLogs]);

  useEffect(() => {
    if (app?.status !== 'running') {
      return undefined;
    }
    let active = true;
    const pollStats = () => {
      getContainerStats(id)
        .then((s) => {
          if (active && s) setRuntimeStats(s);
        })
        .catch(() => {});
    };
    pollStats();
    const timer = setInterval(pollStats, 4000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [id, app?.status]);

  const rawActiveLogText = useMemo(() => {
    if (logMode === 'runtime') {
      return runtimeInfo?.logs || '';
    }
    return Array.isArray(logs) ? logs.join('\n') : String(logs || '');
  }, [logMode, runtimeInfo?.logs, logs]);

  const filteredLogText = useMemo(() => {
    const q = logSearch.trim().toLowerCase();
    if (!q) return rawActiveLogText;
    return rawActiveLogText
      .split(/\r?\n/)
      .filter((line) => line.toLowerCase().includes(q))
      .join('\n');
  }, [rawActiveLogText, logSearch]);

  const handleAction = async (action, label) => {
    setActionError('');
    setActionLoading(label);
    try {
      await action(id);
      await fetchAll();
    } catch (err) {
      setActionError(err?.response?.data?.error || err?.response?.data?.message || `${label} failed.`);
    } finally {
      setActionLoading('');
    }
  };

  const handleDelete = async () => {
    setShowDeleteModal(false);
    try {
      await deleteApp(id);
      navigate('/apps');
    } catch (err) {
      setActionError(err?.response?.data?.error || err?.response?.data?.message || 'Delete failed.');
    }
  };

  const handleRollback = async () => {
    if (!rollbackTarget) return;
    const targetDepId = rollbackTarget.id || rollbackTarget._id;
    setRollbackTarget(null);
    setActionError('');
    setActionLoading('Rollback');
    try {
      await rollbackApp(id, targetDepId);
      setLogMode('build');
      await fetchAll();
    } catch (err) {
      setActionError(err?.response?.data?.error || 'Rollback failed.');
    } finally {
      setActionLoading('');
    }
  };

  if (loading) return <div className="page"><div className="loading-state">Loading…</div></div>;
  if (error && !app) return <div className="page"><div className="alert alert-error">{error}</div></div>;
  if (!app) return <div className="page"><div className="alert alert-error">App not found.</div></div>;

  const rawApiUrl = import.meta.env.VITE_API_URL || 'http://localhost:3001/api';
  const apiUrl = rawApiUrl.startsWith('/') ? `${window.location.origin}${rawApiUrl}` : rawApiUrl;
  const ipAccessUrl = buildIpAccessUrl(app.port, domainSysStatus);
  const primaryAccess = getPrimaryAppAccess(app, domains, domainSysStatus);
  const latestCommitSha = app.last_commit_sha || deployments[0]?.commit_sha || deployments[0]?.commitSha || '';

  const handleCopyIpUrl = () => {
    if (!ipAccessUrl) return;
    navigator.clipboard?.writeText(ipAccessUrl).then(() => {
      setCopiedIpUrl(true);
      setTimeout(() => setCopiedIpUrl(false), 2000);
    }).catch(() => {});
  };

  const handleAutoWebhook = async () => {
    setActionError('');
    setWebhookMsg('');
    setWebhookBusy(true);
    try {
      const publicBase = apiUrl.replace(/\/api\/?$/, '');
      const res = await createGithubWebhook(id, publicBase);
      setWebhookMsg(res.message || 'Webhook added on GitHub!');
    } catch (err) {
      setActionError(err?.response?.data?.error || 'Failed to add GitHub webhook.');
    } finally {
      setWebhookBusy(false);
    }
  };

  const handleAddDomain = async (e) => {
    e.preventDefault();
    if (!domainInput.trim()) return;
    setActionError('');
    setDomainNotice('');
    setDomainBusy(true);
    try {
      const res = await createDomain({ appId: Number(id), domain: domainInput.trim() });
      setDomainInput('');
      const targetIp = res.dns?.expectedIpv4 || res.dns?.fallbackLocalIpv4;
      const dnsSuffix = res.dns
        ? (res.dns.matchesServer
            ? ' DNS resolves to this server.'
            : targetIp
              ? ` Point DNS A record to ${targetIp} before issuing SSL.`
              : '')
        : '';
      setDomainNotice(
        (res.nginxWarning
          ? `Domain '${res.domain}' added. (${res.nginxWarning})`
          : `Domain '${res.domain}' added and Nginx configured.`) + dnsSuffix
      );
      await fetchAll();
    } catch (err) {
      setActionError(err?.response?.data?.error || 'Failed to add domain.');
    } finally {
      setDomainBusy(false);
    }
  };

  const handleSyncDomain = async (dom) => {
    setActionError('');
    setDomainNotice('');
    try {
      const res = await syncNginxConfig(dom.id);
      setDomainNotice(res.message || `Nginx synced for ${dom.domain}.`);
      await fetchAll();
    } catch (err) {
      setActionError(err?.response?.data?.error || 'Failed to sync Nginx config.');
    }
  };

  const handleCancelDeploy = async (depId) => {
    setActionError('');
    try {
      await cancelDeployment(depId);
      await fetchAll();
    } catch (err) {
      setActionError(err?.response?.data?.error || 'Failed to cancel deployment.');
    }
  };

  const handleScale = async (e) => {
    e.preventDefault();
    setScaleBusy(true);
    setActionError('');
    try {
      await scaleApp(id, Number(scaleInput));
      await fetchAll();
    } catch (err) {
      setActionError(err?.response?.data?.error || 'Failed to scale replicas.');
    } finally {
      setScaleBusy(false);
    }
  };

  const handleRunCron = async () => {
    setActionError('');
    setActionLoading('CronRun');
    try {
      await runCronNow(id);
      await fetchAll();
    } catch (err) {
      setActionError(err?.response?.data?.error || 'Cron execution failed.');
    } finally {
      setActionLoading('');
    }
  };

  const handleCreatePreview = async (e) => {
    e.preventDefault();
    if (!previewBranch.trim()) return;
    setPreviewBusy(true);
    setActionError('');
    try {
      await createAppPreview(id, { branch: previewBranch.trim() });
      setPreviewBranch('');
      const list = await getAppPreviews(id);
      setPreviews(Array.isArray(list) ? list : []);
    } catch (err) {
      setActionError(err?.response?.data?.error || 'Failed to deploy preview.');
    } finally {
      setPreviewBusy(false);
    }
  };

  const handleDestroyPreview = async (previewId) => {
    setActionError('');
    try {
      await deleteAppPreview(id, previewId);
      setPreviews((prev) => prev.filter((p) => p.id !== previewId));
    } catch (err) {
      setActionError(err?.response?.data?.error || 'Failed to delete preview.');
    }
  };

  const handleRemoveDomain = async () => {
    if (!domainDeleteTarget) return;
    const target = domainDeleteTarget;
    setDomainDeleteTarget(null);
    setActionError('');
    setDomainNotice('');
    try {
      await deleteDomain(target.id);
      setDomainNotice(`Removed domain '${target.domain}'.`);
      await fetchAll();
    } catch (err) {
      setActionError(err?.response?.data?.error || 'Failed to remove domain.');
    }
  };

  return (
    <div className="page">
      <div className="page-header">
        <div className="app-detail-header-left">
          <Link
            to="/apps"
            className="btn btn-secondary app-detail-back-btn"
            aria-label="Back to Applications"
            title="Back to Applications"
          >
            <ArrowLeft size={16} />
          </Link>
          <h2 className="page-heading app-detail-title">{app.name}</h2>
          <StatusBadge status={app.status} />
        </div>
        <div className="action-btns">
          <button
            className="btn btn-primary"
            onClick={() => handleAction(deployApp, 'Deploy')}
            disabled={!!actionLoading}
          >
            <Play size={14} /> {actionLoading === 'Deploy' ? 'Deploying…' : 'Deploy Now'}
          </button>
          {app.app_type === 'cron' ? (
            <button
              className="btn btn-secondary"
              onClick={handleRunCron}
              disabled={!!actionLoading}
            >
              <Clock size={14} /> {actionLoading === 'CronRun' ? 'Running…' : 'Run Now'}
            </button>
          ) : (
            <>
              <button
                className="btn btn-secondary"
                onClick={() => handleAction(restartApp, 'Restart')}
                disabled={!!actionLoading}
              >
                <RotateCcw size={14} /> {actionLoading === 'Restart' ? 'Restarting…' : 'Restart'}
              </button>
              <button
                className="btn btn-secondary"
                onClick={() => handleAction(stopApp, 'Stop')}
                disabled={!!actionLoading}
              >
                <Square size={14} /> {actionLoading === 'Stop' ? 'Stopping…' : 'Stop'}
              </button>
            </>
          )}
          <Link to={`/apps/${id}/edit`} className="btn btn-secondary">
            <Pencil size={14} /> Edit
          </Link>
          <button className="btn btn-danger" onClick={() => setShowDeleteModal(true)}>
            <Trash2 size={14} /> Delete
          </button>
        </div>
      </div>

      {actionError && <div className="alert alert-error" style={{ marginBottom: '12px' }}>{actionError}</div>}

      {app.status === 'running' && runtimeStats?.running && (
        <div className="resource-cards" style={{ marginBottom: '18px' }}>
          <div className="resource-card">
            <div className="resource-header">
              <span className="resource-label"><Activity size={13} style={{ verticalAlign: '-2px', marginRight: '5px' }} />Container CPU</span>
              <span className="resource-value">{runtimeStats.cpuPercent}%</span>
            </div>
            <div className="resource-bar">
              <div className="resource-fill" style={{ width: `${Math.min(runtimeStats.cpuPercent, 100)}%` }} />
            </div>
          </div>

          <div className="resource-card">
            <div className="resource-header">
              <span className="resource-label">Container RAM</span>
              <span className="resource-detail">{formatBytes(runtimeStats.memoryUsedBytes)} / {formatBytes(runtimeStats.memoryLimitBytes)}</span>
              <span className="resource-value">{runtimeStats.memoryPercent}%</span>
            </div>
            <div className="resource-bar">
              <div className="resource-fill resource-fill--ram" style={{ width: `${Math.min(runtimeStats.memoryPercent, 100)}%` }} />
            </div>
          </div>

          <div className="resource-card">
            <div className="resource-header">
              <span className="resource-label">Network I/O</span>
              <span className="resource-detail">RX {formatBytes(runtimeStats.netRxBytes)} · TX {formatBytes(runtimeStats.netTxBytes)}</span>
            </div>
            <div className="form-hint">
              Uptime: <strong>{formatDurationSince(runtimeStats.startedAt)}</strong> · PIDs: <strong>{runtimeStats.pids}</strong> · Restarts: <strong>{runtimeStats.restartCount}</strong>
            </div>
          </div>
        </div>
      )}

      <div className="detail-grid">
        <div className="detail-card">
          <h3 className="detail-card-title">Configuration</h3>
          <div className="detail-rows">
            <div className="detail-row">
              <span className="detail-key"><GitBranch size={13} /> Repository</span>
              <span className="detail-val">{app.repo_url || app.repoUrl || app.repository || '—'}</span>
            </div>
            <div className="detail-row">
              <span className="detail-key"><GitBranch size={13} /> Branch</span>
              <span className="detail-val">{app.branch || 'main'}</span>
            </div>
            {latestCommitSha && (
              <div className="detail-row">
                <span className="detail-key"><GitCommit size={13} /> Last Commit</span>
                <span className="detail-val">
                  <code title={latestCommitSha}>
                    {latestCommitSha.slice(0, 8)}
                  </code>
                </span>
              </div>
            )}
            <div className="detail-row">
              <span className="detail-key"><Globe size={13} /> Port</span>
              <span className="detail-val">{app.port || '—'}</span>
            </div>
            {primaryAccess && (
              <div className="detail-row">
                <span className="detail-key"><ExternalLink size={13} /> Access URL</span>
                <span className="detail-val">
                  <a
                    href={primaryAccess.url}
                    target="_blank"
                    rel="noreferrer"
                    className="app-access-link"
                  >
                    {primaryAccess.url} <ExternalLink size={11} />
                  </a>
                </span>
              </div>
            )}
            <div className="detail-row">
              <span className="detail-key">Workload Type</span>
              <span className="detail-val">
                <span className="project-type-pill">{app.app_type || 'web'}</span>
                {app.auto_rollback !== false && app.app_type === 'web' && (
                  <span className="form-hint" style={{ marginLeft: '8px' }}>Auto-Rollback On</span>
                )}
              </span>
            </div>
            <div className="detail-row">
              <span className="detail-key"><Cpu size={13} /> Target Node</span>
              <span className="detail-val">{app.target_node_name || 'Control Plane (Local)'}</span>
            </div>
            {app.root_directory && (
              <div className="detail-row">
                <span className="detail-key">Monorepo Root</span>
                <span className="detail-val"><code>{app.root_directory}</code></span>
              </div>
            )}
            {app.pre_start_command && (
              <div className="detail-row">
                <span className="detail-key">Pre-Start Hook</span>
                <span className="detail-val"><code>{app.pre_start_command}</code></span>
              </div>
            )}
            {app.cron_schedule && (
              <div className="detail-row">
                <span className="detail-key"><Clock size={13} /> Cron Schedule</span>
                <span className="detail-val"><code>{app.cron_schedule}</code></span>
              </div>
            )}
            {(app.app_type === 'web' || app.app_type === 'worker') && (
              <div className="detail-row">
                <span className="detail-key"><Layers size={13} /> Replicas</span>
                <span className="detail-val">
                  {canManage ? (
                    <form onSubmit={handleScale} style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
                      <input
                        type="number"
                        min="1"
                        max="10"
                        className="form-input"
                        style={{ width: '64px', height: '28px', padding: '2px 8px' }}
                        value={scaleInput}
                        onChange={(e) => setScaleInput(e.target.value)}
                      />
                      <button type="submit" className="btn btn-xs btn-secondary" disabled={scaleBusy}>
                        {scaleBusy ? 'Scaling…' : 'Scale'}
                      </button>
                    </form>
                  ) : (
                    <strong>{app.replicas || 1}</strong>
                  )}
                </span>
              </div>
            )}
            <div className="detail-row">
              <span className="detail-key">Dockerfile</span>
              <span className="detail-val">{app.dockerfile_path || app.dockerfilePath || 'Dockerfile'}</span>
            </div>
            {app.project_type && app.project_type !== 'auto' && (
              <div className="detail-row">
                <span className="detail-key">Project Type</span>
                <span className="detail-val"><span className="project-type-pill">{app.project_type}</span></span>
              </div>
            )}
            {(app.memory_limit_mb || app.cpu_limit) && (
              <div className="detail-row">
                <span className="detail-key">Resource Limits</span>
                <span className="detail-val">
                  {app.memory_limit_mb ? `${app.memory_limit_mb} MB RAM` : 'Default RAM'}
                  {app.cpu_limit ? ` · ${app.cpu_limit} CPU` : ''}
                </span>
              </div>
            )}
            {app.health_check_path && (
              <div className="detail-row">
                <span className="detail-key"><HeartPulse size={13} /> Health Check</span>
                <span className="detail-val">
                  <code>{app.health_check_path}</code>{' '}
                  {app.health_status && app.health_status !== 'unknown' && (
                    <span className={`status-badge status-badge--${app.health_status === 'healthy' ? 'running' : 'failed'}`}>
                      {app.health_status}
                    </span>
                  )}
                </span>
              </div>
            )}
            {Array.isArray(app.volumes) && app.volumes.length > 0 && (
              <div className="detail-row">
                <span className="detail-key"><HardDrive size={13} /> Volumes</span>
                <span className="detail-val">
                  {app.volumes.map((v) => `${v.name} → ${v.containerPath}`).join(', ')}
                </span>
              </div>
            )}
            {(app.last_deployed_at || app.lastDeployedAt) && (
              <div className="detail-row">
                <span className="detail-key"><Clock size={13} /> Last Deployed</span>
                <span className="detail-val">{new Date(app.last_deployed_at || app.lastDeployedAt).toLocaleString()}</span>
              </div>
            )}
          </div>
        </div>

        <div className="detail-card">
          <div className="code-block-header">
            <h3 className="detail-card-title" style={{ marginBottom: 0 }}>Git Push &amp; PR Webhooks</h3>
            <div className="repo-filter-pills" role="group" aria-label="Webhook provider">
              {['github', 'gitlab', 'bitbucket'].map((prov) => (
                <button
                  key={prov}
                  type="button"
                  className={`repo-filter-pill ${webhookProvider === prov ? 'repo-filter-pill--active' : ''}`}
                  onClick={() => setWebhookProvider(prov)}
                >
                  {prov.charAt(0).toUpperCase() + prov.slice(1)}
                </button>
              ))}
            </div>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginTop: '8px' }}>
            <code className="webhook-url" style={{ flex: 1 }}>
              {`${apiUrl}/webhook/${webhookProvider}/${id}`}
            </code>
            <button
              type="button"
              className="btn btn-xs btn-secondary"
              onClick={() => {
                navigator.clipboard?.writeText(`${apiUrl}/webhook/${webhookProvider}/${id}`).then(() => {
                  setCopiedWebhook(true);
                  setTimeout(() => setCopiedWebhook(false), 2000);
                }).catch(() => {});
              }}
            >
              {copiedWebhook ? <><Check size={11} /> Copied</> : <><Copy size={11} /> Copy</>}
            </button>
          </div>
          <p className="detail-hint">
            {webhookProvider === 'github'
              ? 'GitHub: Content-Type application/json with Secret = WEBHOOK_SECRET.'
              : webhookProvider === 'gitlab'
                ? 'GitLab: Push / Merge Request Hook with Secret Token = WEBHOOK_SECRET.'
                : 'Bitbucket: Append ?token=WEBHOOK_SECRET or set HMAC SHA-256 secret.'}
          </p>
          {isAdmin && ghConnected && webhookProvider === 'github' && (app.repo_url || '').includes('github.com') && (
            <div style={{ marginTop: '12px' }}>
              <button
                className="btn btn-secondary btn-sm"
                onClick={handleAutoWebhook}
                disabled={webhookBusy}
              >
                <Github size={13} /> {webhookBusy ? 'Adding Webhook…' : 'Auto-Add Webhook on GitHub'}
              </button>
              {webhookMsg && <p className="detail-hint" style={{ color: 'var(--success-text)' }}>{webhookMsg}</p>}
            </div>
          )}
        </div>
      </div>

      {(app.app_type === 'web' || app.app_type === 'compose' || !app.app_type) && (
        <div className="section">
          <div className="section-header-row">
            <h3 className="section-title" style={{ marginBottom: 0 }}>
              Domains &amp; SSL ({domains.length})
            </h3>
            <Link to="/domains" className="btn btn-xs btn-secondary">
              Manage All Domains
            </Link>
          </div>

        <div className="detail-card">
          {domainNotice && <div className="alert alert-success" style={{ marginBottom: '12px' }}>{domainNotice}</div>}

          <form className="domain-add-form" onSubmit={handleAddDomain}>
            <div className="domain-add-field domain-add-field--wide">
              <input
                type="text"
                className="form-input"
                value={domainInput}
                onChange={(e) => setDomainInput(e.target.value)}
                aria-label="Custom domain"
              />
            </div>
            <button type="submit" className="btn btn-primary" disabled={domainBusy}>
              <Plus size={14} /> {domainBusy ? 'Adding…' : 'Add Domain'}
            </button>
          </form>

          {domains.length === 0 && ipAccessUrl && (
            <div className="ip-access-box">
              <div className="ip-access-row">
                <span className="ip-access-label">
                  <Globe size={13} /> No domain configured — access via IP:
                </span>
                <a
                  href={ipAccessUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="app-access-link"
                >
                  <code>{ipAccessUrl}</code>
                  <ExternalLink size={12} />
                </a>
              </div>
              <button
                type="button"
                className="btn btn-xs btn-secondary"
                onClick={handleCopyIpUrl}
              >
                {copiedIpUrl ? <><Check size={11} /> Copied</> : <><Copy size={11} /> Copy URL</>}
              </button>
            </div>
          )}

          <DnsRecordHint sysStatus={domainSysStatus} domainValue={domainInput} />

          {domains.length > 0 && (
            <div className="table-wrapper" style={{ marginTop: '14px' }}>
              <table className="table">
                <thead>
                  <tr>
                    <th>Domain</th>
                    <th>Nginx</th>
                    <th>SSL (Certbot)</th>
                    <th>Expires</th>
                    <th>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {domains.map((d) => {
                    const protocol = d.ssl_enabled ? 'https' : 'http';
                    return (
                      <tr key={d.id}>
                        <td>
                          <a
                            href={`${protocol}://${d.domain}`}
                            target="_blank"
                            rel="noreferrer"
                            className="table-link"
                            style={{ display: 'inline-flex', alignItems: 'center', gap: '5px' }}
                          >
                            <Globe size={13} /> {d.domain} <ExternalLink size={11} />
                          </a>
                        </td>
                        <td>
                          <span className={`status-badge ${d.nginx_configured ? 'status-badge--running' : 'status-badge--stopped'}`}>
                            {d.nginx_configured ? 'Configured' : 'Pending'}
                          </span>
                        </td>
                        <td><SslStatusBadge domain={d} /></td>
                        <td>{d.cert_expires_at ? new Date(d.cert_expires_at).toLocaleDateString() : '—'}</td>
                        <td>
                          <div className="action-btns">
                            <button
                              type="button"
                              className="btn btn-xs btn-primary"
                              onClick={() => setSslModalDomain(d)}
                            >
                              <ShieldCheck size={12} /> {d.ssl_enabled ? 'Renew SSL' : 'Install SSL'}
                            </button>
                            <button
                              type="button"
                              className="btn btn-xs btn-secondary"
                              onClick={() => handleSyncDomain(d)}
                            >
                              <RefreshCw size={12} /> Sync Nginx
                            </button>
                            <button
                              type="button"
                              className="btn btn-xs btn-secondary"
                              onClick={() => setConfigModalDomain(d)}
                            >
                              <FileCode2 size={12} /> Config
                            </button>
                            <button
                              type="button"
                              className="btn btn-xs btn-danger"
                              onClick={() => setDomainDeleteTarget(d)}
                              title="Remove domain"
                            >
                              <Trash2 size={12} />
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>
      )}

      {(app.app_type === 'web' || !app.app_type) && (
        <div className="section">
          <h3 className="section-title" style={{ display: 'flex', alignItems: 'center', gap: '7px' }}>
            <GitPullRequest size={15} /> Branch &amp; PR Preview Environments ({previews.length})
          </h3>
          <div className="detail-card">
            {canManage && (
              <form className="domain-add-form" onSubmit={handleCreatePreview} style={{ marginBottom: previews.length ? '14px' : 0 }}>
                <div className="domain-add-field domain-add-field--wide">
                  <input
                    type="text"
                    className="form-input"
                    value={previewBranch}
                    onChange={(e) => setPreviewBranch(e.target.value)}
                    placeholder="Branch name (e.g. feat/new-ui)"
                  />
                </div>
                <button type="submit" className="btn btn-secondary" disabled={previewBusy || !previewBranch.trim()}>
                  <Plus size={14} /> {previewBusy ? 'Deploying Preview…' : 'Deploy Branch Preview'}
                </button>
              </form>
            )}
            {previews.length === 0 ? (
              <div className="empty-state-sm" style={{ marginTop: canManage ? '10px' : 0 }}>
                No active preview environments. Deploy any branch above or enable PR Previews in Edit Settings.
              </div>
            ) : (
              <div className="table-wrapper">
                <table className="table">
                  <thead>
                    <tr>
                      <th>PR / Branch</th>
                      <th>Status</th>
                      <th>Access URL</th>
                      <th>Updated</th>
                      <th>Actions</th>
                    </tr>
                  </thead>
                  <tbody>
                    {previews.map((p) => (
                      <tr key={p.id}>
                        <td>
                          {p.pr_number ? <strong>PR #{p.pr_number} · </strong> : null}
                          <code>{p.branch}</code>
                        </td>
                        <td><StatusBadge status={p.status} /></td>
                        <td>
                          {p.access_url ? (
                            <a href={p.access_url} target="_blank" rel="noreferrer" className="app-access-link">
                              {p.access_url} <ExternalLink size={11} />
                            </a>
                          ) : '—'}
                        </td>
                        <td>{p.updated_at ? new Date(p.updated_at).toLocaleString() : '—'}</td>
                        <td>
                          {canManage && (
                            <button
                              type="button"
                              className="btn btn-xs btn-danger"
                              onClick={() => handleDestroyPreview(p.id)}
                            >
                              <Trash2 size={11} /> Destroy
                            </button>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      )}

      <div className="section">
        <h3 className="section-title">Deployment History</h3>
        {deployments.length === 0 ? (
          <div className="empty-state-sm">No deployments yet.</div>
        ) : (
          <div className="table-wrapper">
            <table className="table">
              <thead>
                <tr>
                  <th>Deploy</th>
                  <th>Commit</th>
                  <th>Triggered By</th>
                  <th>Status</th>
                  <th>Duration</th>
                  <th>Started</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {deployments.map((d, i) => {
                  const depId = d.id || d._id;
                  const startedAt = d.started_at || d.startedAt;
                  const finishedAt = d.finished_at || d.finishedAt;
                  const durationSec = d.duration ?? (startedAt && finishedAt
                    ? Math.max(0, Math.round((new Date(finishedAt) - new Date(startedAt)) / 1000))
                    : null);
                  const isViewingDep = logMode === 'build' && Number(selectedDeploymentId || activeBuildDeploymentId) === Number(depId);
                  const canRollbackRow = canManage && d.status === 'success' && Boolean(d.image_tag);
                  return (
                    <tr key={depId || i}>
                      <td><code style={{ fontSize: '12px' }}>#{depId}</code></td>
                      <td><code style={{ fontSize: '12px' }}>{(d.commit_sha || d.commitSha || d.commit || '—').slice(0, 8)}</code></td>
                      <td>
                        {d.triggered_by || d.triggeredBy || d.trigger || '—'}
                        {d.rollback_from_id && <span className="form-hint" style={{ marginLeft: '5px' }}>(from #{d.rollback_from_id})</span>}
                      </td>
                      <td><StatusBadge status={d.status} /></td>
                      <td>{durationSec !== null ? `${durationSec}s` : '—'}</td>
                      <td>{startedAt ? new Date(startedAt).toLocaleString() : '—'}</td>
                      <td>
                        <div className="action-btns">
                          <button
                            type="button"
                            className={`btn btn-xs ${isViewingDep ? 'btn-primary' : 'btn-secondary'}`}
                            onClick={() => {
                              setLogMode('build');
                              setSelectedDeploymentId(String(depId));
                              void fetchBuildLogs(depId);
                              logsSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
                            }}
                          >
                            <Terminal size={11} /> View Logs
                          </button>
                          {canManage && (d.status === 'pending' || d.status === 'running') && (
                            <button
                              type="button"
                              className="btn btn-xs btn-danger"
                              onClick={() => handleCancelDeploy(depId)}
                              title="Cancel pending or running deployment"
                            >
                              <Ban size={11} /> Cancel
                            </button>
                          )}
                          {canRollbackRow && (
                            <button
                              type="button"
                              className="btn btn-xs btn-secondary"
                              onClick={() => setRollbackTarget(d)}
                              disabled={!!actionLoading}
                              title={`Roll back to deployment #${depId}`}
                            >
                              <RotateCcw size={11} /> Rollback
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <div className="section" ref={logsSectionRef}>
        <div className="app-logs-header">
          <div className="live-logs-heading-wrap">
            <h3 className="section-title" style={{ marginBottom: 0, display: 'flex', alignItems: 'center', gap: '7px' }}>
              <Terminal size={15} /> {app.name} Logs
            </h3>
            <div className="repo-filter-pills" role="group" aria-label="Application log source">
              <button
                type="button"
                className={`repo-filter-pill ${logMode === 'runtime' ? 'repo-filter-pill--active' : ''}`}
                onClick={() => {
                  setLogMode('runtime');
                  void fetchRuntimeLogs();
                }}
              >
                Container Runtime
              </button>
              <button
                type="button"
                className={`repo-filter-pill ${logMode === 'build' ? 'repo-filter-pill--active' : ''}`}
                onClick={() => {
                  setLogMode('build');
                  void fetchBuildLogs(selectedDeploymentId);
                }}
              >
                Build &amp; Deploy
              </button>
              <button
                type="button"
                className={`repo-filter-pill ${logMode === 'terminal' ? 'repo-filter-pill--active' : ''}`}
                onClick={() => setLogMode('terminal')}
              >
                Terminal (Exec)
              </button>
            </div>
            {logMode === 'runtime' && (
              <span className={`status-badge ${runtimeInfo?.running ? 'status-badge--running' : 'status-badge--stopped'}`}>
                <span className={`status-dot ${runtimeInfo?.running ? 'status-dot--pulse' : ''}`} />
                {runtimeInfo?.running ? 'Container Running' : runtimeInfo?.available ? `Container ${runtimeInfo.status}` : 'No Container'}
              </span>
            )}
          </div>

          <div className="live-logs-controls">
            {logMode === 'build' && deployments.length > 0 && (
              <select
                className="form-input live-logs-select"
                value={selectedDeploymentId || (activeBuildDeploymentId ? String(activeBuildDeploymentId) : '')}
                onChange={(e) => {
                  const nextId = e.target.value;
                  setSelectedDeploymentId(nextId);
                  void fetchBuildLogs(nextId);
                }}
                aria-label="Select deployment logs"
              >
                {deployments.map((d) => {
                  const depId = d.id || d._id;
                  return (
                    <option key={depId} value={String(depId)}>
                      Deploy #{depId} ({d.status})
                    </option>
                  );
                })}
              </select>
            )}

            <div className="live-logs-search-wrap">
              <Search size={13} className="github-search-icon" />
              <input
                type="text"
                className="form-input live-logs-search-input"
                value={logSearch}
                onChange={(e) => setLogSearch(e.target.value)}
                placeholder={`Filter ${app.name} logs…`}
                aria-label={`Filter ${app.name} logs`}
              />
              {logSearch && (
                <button
                  type="button"
                  className="github-search-clear"
                  title="Clear search"
                  onClick={() => setLogSearch('')}
                >
                  <X size={13} />
                </button>
              )}
            </div>

            {logMode === 'runtime' && (
              <label className="app-logs-autorefresh" title="Poll container logs every 3 seconds while running">
                <input
                  type="checkbox"
                  checked={autoRefreshRuntime}
                  onChange={(e) => setAutoRefreshRuntime(e.target.checked)}
                />
                <span>Live</span>
              </label>
            )}

            <button
              type="button"
              className="btn btn-sm btn-secondary"
              disabled={logMode === 'runtime' && runtimeLoading}
              onClick={() => {
                if (logMode === 'runtime') void fetchRuntimeLogs();
                else void fetchBuildLogs(selectedDeploymentId);
              }}
              title="Refresh logs"
            >
              <RefreshCw size={13} /> Refresh
            </button>

            <button
              type="button"
              className="btn btn-sm btn-secondary"
              disabled={!filteredLogText}
              onClick={() => {
                navigator.clipboard?.writeText(filteredLogText).then(() => {
                  setCopiedLogs(true);
                  setTimeout(() => setCopiedLogs(false), 2000);
                }).catch(() => {});
              }}
              title="Copy logs"
            >
              {copiedLogs ? <><Check size={13} /> Copied</> : <><Copy size={13} /> Copy</>}
            </button>
          </div>
        </div>

        {logMode === 'terminal' ? (
          <ContainerTerminal
            appId={id}
            appName={app.name}
            running={app.status === 'running'}
            canExec={canManage}
          />
        ) : (
          <LogViewer
            logs={filteredLogText}
            emptyMessage={
              logMode === 'runtime'
                ? (runtimeInfo?.reason || 'No container stdout/stderr output recorded yet.')
                : 'No build/deployment logs recorded for this deployment yet.'
            }
          />
        )}
      </div>

      <ConfirmModal
        isOpen={Boolean(rollbackTarget)}
        title="Confirm Rollback"
        message={`Roll back "${app.name}" to deployment #${rollbackTarget?.id || rollbackTarget?._id}? The current container will be replaced with image ${rollbackTarget?.image_tag}.`}
        confirmLabel="Roll Back Now"
        onConfirm={handleRollback}
        onCancel={() => setRollbackTarget(null)}
      />

      <ConfirmModal
        isOpen={showDeleteModal}
        title="Delete Application"
        message={`Are you sure you want to delete "${app.name}"? This action cannot be undone.`}
        confirmLabel="Delete"
        danger
        onConfirm={handleDelete}
        onCancel={() => setShowDeleteModal(false)}
      />

      <InstallSslModal
        isOpen={Boolean(sslModalDomain)}
        domainRecord={sslModalDomain}
        certbotEmailConfigured={Boolean(domainSysStatus?.certbotEmailConfigured)}
        onClose={() => setSslModalDomain(null)}
        onSuccess={() => void fetchAll()}
      />

      <NginxConfigModal
        isOpen={Boolean(configModalDomain)}
        domainRecord={configModalDomain}
        onClose={() => setConfigModalDomain(null)}
      />

      <ConfirmModal
        isOpen={Boolean(domainDeleteTarget)}
        title="Remove Domain"
        message={`Remove "${domainDeleteTarget?.domain}" and delete its Nginx configuration?`}
        confirmLabel="Remove"
        danger
        onConfirm={handleRemoveDomain}
        onCancel={() => setDomainDeleteTarget(null)}
      />
    </div>
  );
}

export default AppDetail;
