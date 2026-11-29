import { useState, useEffect } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import { getApp, updateApp } from '../api/apps';
import { getServices } from '../api/services';
import { getNodes } from '../api/nodes';
import AppConfigFields from '../components/AppConfigFields';

function EditApp() {
  const { id } = useParams();
  const navigate = useNavigate();

  const [form, setForm] = useState({
    appType: 'web',
    name: '',
    repoUrl: '',
    branch: 'main',
    rootDirectory: '',
    dockerfilePath: 'Dockerfile',
    composePath: '',
    preStartCommand: '',
    startCommand: '',
    cronSchedule: '',
    port: '',
    replicas: '1',
    targetNodeId: '',
    memoryLimitMb: '',
    cpuLimit: '',
    healthCheckPath: '',
    autoRollback: true,
    previewEnabled: false,
    previewDomainBase: '',
    envVars: {},
    volumes: [],
  });
  const [services, setServices] = useState([]);
  const [nodes, setNodes] = useState([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    let active = true;
    getServices().then((list) => { if (active) setServices(Array.isArray(list) ? list : []); }).catch(() => {});
    getNodes().then((res) => { if (active) setNodes(Array.isArray(res?.nodes) ? res.nodes : []); }).catch(() => {});

    getApp(id)
      .then((app) => {
        if (!active) return;
        const envObj = app.env_vars && typeof app.env_vars === 'object' ? app.env_vars : {};
        setForm({
          appType: app.app_type || 'web',
          name: app.name || '',
          repoUrl: app.repo_url || app.repoUrl || app.repository || '',
          branch: app.branch || 'main',
          rootDirectory: app.root_directory || '',
          dockerfilePath: app.dockerfile_path || app.dockerfilePath || 'Dockerfile',
          composePath: app.compose_path || '',
          preStartCommand: app.pre_start_command || '',
          startCommand: app.start_command || '',
          cronSchedule: app.cron_schedule || '',
          port: app.port ? String(app.port) : '',
          replicas: String(app.replicas || 1),
          targetNodeId: app.target_node_id ? String(app.target_node_id) : '',
          memoryLimitMb: app.memory_limit_mb ? String(app.memory_limit_mb) : '',
          cpuLimit: app.cpu_limit !== null && app.cpu_limit !== undefined ? String(app.cpu_limit) : '',
          healthCheckPath: app.health_check_path || '',
          autoRollback: app.auto_rollback !== false,
          previewEnabled: Boolean(app.preview_enabled),
          previewDomainBase: app.preview_domain_base || '',
          envVars: envObj,
          volumes: Array.isArray(app.volumes) ? app.volumes : [],
        });
      })
      .catch((err) => {
        if (active) setError(err?.response?.data?.error || err?.response?.data?.message || 'Failed to load app.');
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => { active = false; };
  }, [id]);

  const validate = () => {
    if (!form.name.trim()) return 'Application name is required.';
    if (!/^[a-z0-9-]+$/.test(form.name.trim().toLowerCase())) return 'Name must be alphanumeric (dashes allowed).';
    if (!form.repoUrl.trim()) return 'Repository URL is required.';
    if (form.appType === 'web') {
      if (!form.port) return 'Port is required for web applications.';
      const port = Number(form.port);
      if (isNaN(port) || !Number.isInteger(port) || port < 1024 || port > 65535) return 'Port must be an integer between 1024 and 65535.';
    }
    return null;
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    const err = validate();
    if (err) { setError(err); return; }

    setSaving(true);
    setError('');
    try {
      const payload = {
        app_type: form.appType || 'web',
        name: form.name.trim().toLowerCase(),
        repo_url: form.repoUrl.trim(),
        branch: form.branch.trim() || 'main',
        root_directory: form.rootDirectory.trim(),
        dockerfile_path: form.dockerfilePath.trim() || 'Dockerfile',
        compose_path: form.composePath.trim(),
        pre_start_command: form.preStartCommand.trim(),
        start_command: form.startCommand.trim(),
        cron_schedule: form.cronSchedule.trim(),
        port: form.port ? Number(form.port) : null,
        replicas: Number(form.replicas) || 1,
        target_node_id: form.targetNodeId ? Number(form.targetNodeId) : null,
        env_vars: form.envVars || {},
        volumes: (form.volumes || []).filter((v) => v.name?.trim() && v.containerPath?.trim()),
        memory_limit_mb: form.memoryLimitMb ? Number(form.memoryLimitMb) : null,
        cpu_limit: form.cpuLimit ? Number(form.cpuLimit) : null,
        health_check_path: form.healthCheckPath.trim(),
        auto_rollback: Boolean(form.autoRollback),
        preview_enabled: Boolean(form.previewEnabled),
        preview_domain_base: form.previewDomainBase.trim(),
      };
      await updateApp(id, payload);
      navigate(`/apps/${id}`);
    } catch (err) {
      setError(err?.response?.data?.error || err?.response?.data?.message || 'Failed to update application.');
    } finally {
      setSaving(false);
    }
  };

  if (loading) return <div className="page"><div className="loading-state">Loading…</div></div>;

  return (
    <div className="page">
      <div className="page-header">
        <h2 className="page-heading">Edit Application</h2>
      </div>

      <div className="form-card">
        <form onSubmit={handleSubmit}>
          {error && <div className="alert alert-error">{error}</div>}

          <AppConfigFields
            form={form}
            setForm={setForm}
            services={services}
            nodes={nodes}
          />

          <div className="form-actions">
            <button type="button" className="btn btn-secondary" onClick={() => navigate(`/apps/${id}`)}>
              Cancel
            </button>
            <button type="submit" className="btn btn-primary" disabled={saving}>
              {saving ? 'Saving…' : 'Save Changes'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

export default EditApp;
