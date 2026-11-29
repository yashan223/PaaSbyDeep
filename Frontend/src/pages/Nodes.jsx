import { useEffect, useState, useCallback } from 'react';
import {
  Cpu, Plus, RefreshCw, Trash2, Check, Copy, X, PauseCircle, PlayCircle, Server,
} from 'lucide-react';
import StatusBadge from '../components/StatusBadge';
import { useAuth } from '../context/AuthContext';
import { useWebSocket } from '../context/WebSocketContext';
import { getNodes, createNode, updateNode, probeNode, deleteNode } from '../api/nodes';
import { formatBytes } from '../utils/format';

function Nodes() {
  const { user } = useAuth();
  const isAdmin = (user?.role || 'admin') === 'admin';
  const { subscribe } = useWebSocket();

  const [localNode, setLocalNode] = useState(null);
  const [nodes, setNodes] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const [showAddModal, setShowAddModal] = useState(false);
  const [form, setForm] = useState({ name: '', agentUrl: '', publicIp: '', authToken: '' });
  const [creating, setCreating] = useState(false);
  const [createdInfo, setCreatedInfo] = useState(null);
  const [copiedCmd, setCopiedCmd] = useState('');
  const [busyId, setBusyId] = useState(null);

  const loadNodes = useCallback(async () => {
    try {
      const res = await getNodes();
      setLocalNode(res?.localNode || null);
      setNodes(Array.isArray(res?.nodes) ? res.nodes : []);
    } catch (err) {
      setError(err?.response?.data?.error || 'Failed to load cluster nodes.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    let active = true;
    getNodes()
      .then((res) => {
        if (!active) return;
        setLocalNode(res?.localNode || null);
        setNodes(Array.isArray(res?.nodes) ? res.nodes : []);
      })
      .catch((err) => {
        if (active) setError(err?.response?.data?.error || 'Failed to load cluster nodes.');
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => { active = false; };
  }, []);

  useEffect(() => {
    return subscribe((msg) => {
      if (msg.type === 'nodes:changed') {
        void loadNodes();
      }
    });
  }, [subscribe, loadNodes]);

  const handleCreate = async (e) => {
    e.preventDefault();
    setError('');
    setNotice('');
    setCreating(true);
    try {
      const res = await createNode({
        name: form.name.trim().toLowerCase(),
        agentUrl: form.agentUrl.trim(),
        publicIp: form.publicIp.trim(),
        ...(form.authToken.trim() ? { authToken: form.authToken.trim() } : {}),
      });
      setCreatedInfo(res);
      setForm({ name: '', agentUrl: '', publicIp: '', authToken: '' });
      setNotice(`Worker node '${res.node.name}' registered.`);
      await loadNodes();
    } catch (err) {
      setError(err?.response?.data?.error || 'Failed to register worker node.');
    } finally {
      setCreating(false);
    }
  };

  const handleProbe = async (nodeId) => {
    setBusyId(nodeId);
    setError('');
    try {
      const res = await probeNode(nodeId);
      setNotice(res.reachable ? 'Worker node health check passed.' : `Worker node unreachable: ${res.error}`);
      await loadNodes();
    } catch (err) {
      setError(err?.response?.data?.error || 'Probe failed.');
    } finally {
      setBusyId(null);
    }
  };

  const handleToggleDrain = async (node) => {
    setBusyId(node.id);
    setError('');
    try {
      const nextStatus = node.status === 'draining' ? 'online' : 'draining';
      await updateNode(node.id, { status: nextStatus });
      setNotice(`Node '${node.name}' set to ${nextStatus}.`);
      await loadNodes();
    } catch (err) {
      setError(err?.response?.data?.error || 'Failed to update node.');
    } finally {
      setBusyId(null);
    }
  };

  const handleDelete = async (node) => {
    setBusyId(node.id);
    setError('');
    try {
      const res = await deleteNode(node.id);
      setNotice(res.message);
      await loadNodes();
    } catch (err) {
      setError(err?.response?.data?.error || 'Failed to remove node.');
    } finally {
      setBusyId(null);
    }
  };

  const copyCommand = (key, cmd) => {
    navigator.clipboard?.writeText(cmd).then(() => {
      setCopiedCmd(key);
      setTimeout(() => setCopiedCmd(''), 2000);
    }).catch(() => {});
  };

  const allNodes = [
    ...(localNode ? [localNode] : []),
    ...nodes,
  ];

  return (
    <div className="page">
      <div className="page-header">
        <h2 className="page-heading" style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
          <Cpu size={18} /> Cluster &amp; Worker Nodes
        </h2>
        {isAdmin && (
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => { setShowAddModal(true); setCreatedInfo(null); }}
          >
            <Plus size={15} /> Add Worker Node
          </button>
        )}
      </div>

      {error && <div className="alert alert-error" style={{ marginBottom: '14px' }}>{error}</div>}
      {notice && <div className="alert alert-success" style={{ marginBottom: '14px' }}>{notice}</div>}

      {loading ? (
        <div className="loading-state">Loading cluster topology…</div>
      ) : (
        <div className="app-grid">
          {allNodes.map((n, idx) => {
            const metrics = n.metrics || {};
            const cpu = metrics.cpu?.load ?? null;
            const ramPct = metrics.memory?.percent ?? null;
            return (
              <div key={n.isLocal ? 'local' : n.id || idx} className="app-card">
                <div className="app-card-header">
                  <div>
                    <span className="app-card-name" style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                      <Server size={15} /> {n.name}
                    </span>
                    <div className="app-card-repo">
                      {n.isLocal ? `Host IP: ${n.public_ip || '127.0.0.1'}` : n.agent_url}
                    </div>
                  </div>
                  <StatusBadge status={n.status} />
                </div>

                <div className="app-card-meta">
                  <span>Role: <strong>{n.role || 'worker'}</strong></span>
                  <span>Apps: <strong>{n.app_count ?? 0}</strong></span>
                  {n.public_ip && <span>Public IP: <strong>{n.public_ip}</strong></span>}
                  {n.docker_version && <span>Docker: <strong>{n.docker_version}</strong></span>}
                </div>

                {(cpu !== null || ramPct !== null) && (
                  <div className="service-conn-box">
                    <div className="app-card-meta" style={{ marginBottom: 0 }}>
                      {cpu !== null && <span>CPU: <strong>{cpu}%</strong></span>}
                      {ramPct !== null && (
                        <span>
                          RAM: <strong>{ramPct}%</strong>
                          {metrics.memory?.total ? ` (${formatBytes(metrics.memory.used)} / ${formatBytes(metrics.memory.total)})` : ''}
                        </span>
                      )}
                      {metrics.disk?.percent !== undefined && <span>Disk: <strong>{metrics.disk.percent}%</strong></span>}
                    </div>
                  </div>
                )}

                {n.last_error && (
                  <div className="alert alert-error service-inline-error">{n.last_error}</div>
                )}

                {!n.isLocal && (
                  <div className="app-card-actions">
                    <button
                      type="button"
                      className="btn btn-sm btn-secondary"
                      onClick={() => handleProbe(n.id)}
                      disabled={busyId === n.id}
                    >
                      <RefreshCw size={13} /> Probe
                    </button>
                    {isAdmin && (
                      <>
                        <button
                          type="button"
                          className="btn btn-sm btn-secondary"
                          onClick={() => handleToggleDrain(n)}
                          disabled={busyId === n.id}
                        >
                          {n.status === 'draining' ? <><PlayCircle size={13} /> Resume</> : <><PauseCircle size={13} /> Drain</>}
                        </button>
                        <button
                          type="button"
                          className="btn btn-sm btn-danger app-card-edit-btn"
                          onClick={() => handleDelete(n)}
                          disabled={busyId === n.id}
                          title="Remove worker node"
                        >
                          <Trash2 size={13} />
                        </button>
                      </>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {showAddModal && (
        <div className="modal-overlay" onClick={() => setShowAddModal(false)}>
          <div className="modal modal--wide" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <h3 className="modal-title"><Cpu size={16} /> Add Worker VPS Node</h3>
              <button type="button" className="modal-close" onClick={() => setShowAddModal(false)}><X size={16} /></button>
            </div>
            {createdInfo ? (
              <div className="modal-body">
                <p style={{ marginBottom: '12px' }}>
                  Run either command on your worker VPS (make sure port matches Agent URL and Docker is running):
                </p>
                <div className="form-group">
                  <div className="code-block-header">
                    <label className="form-label">Via PaaSbyDeep CLI</label>
                    <button type="button" className="btn btn-xs btn-secondary" onClick={() => copyCommand('cli', createdInfo.cliCommand)}>
                      {copiedCmd === 'cli' ? <><Check size={11} /> Copied</> : <><Copy size={11} /> Copy</>}
                    </button>
                  </div>
                  <code className="webhook-url">{createdInfo.cliCommand}</code>
                </div>
                <div className="form-group" style={{ marginBottom: 0 }}>
                  <div className="code-block-header">
                    <label className="form-label">Direct Node.js Agent Command</label>
                    <button type="button" className="btn btn-xs btn-secondary" onClick={() => copyCommand('node', createdInfo.enrollCommand)}>
                      {copiedCmd === 'node' ? <><Check size={11} /> Copied</> : <><Copy size={11} /> Copy</>}
                    </button>
                  </div>
                  <code className="webhook-url">{createdInfo.enrollCommand}</code>
                </div>
                <div className="modal-footer" style={{ paddingLeft: 0, paddingRight: 0, paddingBottom: 0 }}>
                  <button type="button" className="btn btn-primary" onClick={() => setShowAddModal(false)}>Done</button>
                </div>
              </div>
            ) : (
              <form onSubmit={handleCreate}>
                <div className="modal-body">
                  <div className="form-row">
                    <div className="form-group">
                      <label className="form-label" htmlFor="node-name">Node Name *</label>
                      <input
                        id="node-name"
                        type="text"
                        className="form-input"
                        value={form.name}
                        onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))}
                        placeholder="worker-eu-1"
                        autoFocus
                      />
                    </div>
                    <div className="form-group">
                      <label className="form-label" htmlFor="node-ip">Public IP <span className="form-optional">(optional)</span></label>
                      <input
                        id="node-ip"
                        type="text"
                        className="form-input"
                        value={form.publicIp}
                        onChange={(e) => setForm((f) => ({ ...f, publicIp: e.target.value }))}
                        placeholder="203.0.113.10"
                      />
                    </div>
                  </div>
                  <div className="form-group">
                    <label className="form-label" htmlFor="node-url">Worker Agent URL *</label>
                    <input
                      id="node-url"
                      type="url"
                      className="form-input"
                      value={form.agentUrl}
                      onChange={(e) => setForm((f) => ({ ...f, agentUrl: e.target.value }))}
                      placeholder="http://203.0.113.10:4001"
                    />
                  </div>
                  <div className="form-group" style={{ marginBottom: 0 }}>
                    <label className="form-label" htmlFor="node-token">Auth Token <span className="form-optional">(auto-generated if blank)</span></label>
                    <input
                      id="node-token"
                      type="text"
                      className="form-input"
                      value={form.authToken}
                      onChange={(e) => setForm((f) => ({ ...f, authToken: e.target.value }))}
                      placeholder="Minimum 16 characters"
                    />
                  </div>
                </div>
                <div className="modal-footer">
                  <button type="button" className="btn btn-secondary" onClick={() => setShowAddModal(false)}>Cancel</button>
                  <button type="submit" className="btn btn-primary" disabled={creating}>
                    {creating ? 'Registering…' : 'Register Node'}
                  </button>
                </div>
              </form>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

export default Nodes;
