import { Search, Check } from 'lucide-react';
import EnvVarsEditor from './EnvVarsEditor';
import VolumesEditor from './VolumesEditor';

const APP_TYPES = [
  { value: 'web', label: 'Web Service (HTTP)' },
  { value: 'worker', label: 'Background Worker' },
  { value: 'cron', label: 'Scheduled Cron Job' },
  { value: 'compose', label: 'Docker Compose Stack' },
];

/**
 * Shared application configuration form fields for AddApp and EditApp.
 */
function AppConfigFields({
  form,
  setForm,
  services = [],
  nodes = [],
  branches = [],
  detected = null,
  detecting = false,
  onDetect = null,
  autoFocusName = false,
}) {
  const set = (field) => (e) => setForm((f) => ({ ...f, [field]: e.target.value }));
  const setChecked = (field) => (e) => setForm((f) => ({ ...f, [field]: e.target.checked }));

  const appType = form.appType || 'web';
  const showPort = appType === 'web' || appType === 'compose';
  const showScaleAndHealth = appType === 'web' || appType === 'worker';

  return (
    <>
      <div className="form-group">
        <span className="form-label">Workload Type</span>
        <div className="repo-filter-pills" role="group" aria-label="Application type">
          {APP_TYPES.map((t) => (
            <button
              key={t.value}
              type="button"
              className={`repo-filter-pill ${appType === t.value ? 'repo-filter-pill--active' : ''}`}
              onClick={() => setForm((f) => ({
                ...f,
                appType: t.value,
                port: t.value === 'worker' || t.value === 'cron' ? '' : f.port,
              }))}
            >
              {t.label}
            </button>
          ))}
        </div>
      </div>

      <div className="form-row">
        <div className="form-group">
          <label className="form-label" htmlFor="name">Application Name *</label>
          <input
            id="name"
            type="text"
            className="form-input"
            value={form.name}
            onChange={set('name')}
            pattern="[a-zA-Z0-9\-]+"
            autoFocus={autoFocusName}
          />
          <span className="form-hint">Lowercase letters, numbers, and dashes only</span>
        </div>

        {showPort && (
          <div className="form-group">
            <label className="form-label" htmlFor="port">
              Port {appType === 'web' ? '*' : <span className="form-optional">(optional)</span>}
            </label>
            <input
              id="port"
              type="number"
              className="form-input"
              value={form.port}
              onChange={set('port')}
              min="1024"
              max="65535"
            />
          </div>
        )}

        <div className="form-group">
          <label className="form-label" htmlFor="targetNodeId">Target Node</label>
          <select
            id="targetNodeId"
            className="form-input"
            value={form.targetNodeId}
            onChange={set('targetNodeId')}
          >
            <option value="">Control Plane (Local Server)</option>
            {nodes.map((n) => (
              <option key={n.id} value={String(n.id)}>
                {n.name} ({n.status})
              </option>
            ))}
          </select>
        </div>
      </div>

      <div className="form-group">
        <label className="form-label" htmlFor="repoUrl">Repository URL (GitHub, GitLab, Bitbucket) *</label>
        <div style={{ display: 'flex', gap: '8px' }}>
          <input
            id="repoUrl"
            type="url"
            className="form-input"
            value={form.repoUrl}
            onChange={set('repoUrl')}
            onBlur={onDetect ? () => onDetect(form.repoUrl.trim(), form.branch.trim(), form.dockerfilePath.trim(), form.rootDirectory.trim()) : undefined}
          />
          {onDetect && (
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => onDetect(form.repoUrl.trim(), form.branch.trim(), form.dockerfilePath.trim(), form.rootDirectory.trim())}
              disabled={detecting || !form.repoUrl.trim()}
            >
              <Search size={14} /> {detecting ? 'Detecting…' : 'Detect'}
            </button>
          )}
        </div>
        {detected && (
          <div className="detect-banner">
            <Check size={13} />
            <span>
              Detected: <strong>{detected.label}</strong>
              {detected.hasDockerfile
                ? ' — using repository Dockerfile'
                : detected.hasCompose
                  ? ' — Compose file detected'
                  : detected.projectType !== 'unknown'
                    ? ' — auto-Dockerfile will be generated on deploy'
                    : ' — add a Dockerfile to deploy'}
            </span>
          </div>
        )}
      </div>

      <div className="form-row">
        <div className="form-group">
          <label className="form-label" htmlFor="branch">Branch</label>
          <input
            id="branch"
            type="text"
            list="branch-suggestions"
            className="form-input"
            value={form.branch}
            onChange={set('branch')}
          />
          {branches.length > 0 && (
            <datalist id="branch-suggestions">
              {branches.map((b) => (
                <option key={b} value={b} />
              ))}
            </datalist>
          )}
        </div>

        <div className="form-group">
          <label className="form-label" htmlFor="rootDirectory">Monorepo Root Directory <span className="form-optional">(optional)</span></label>
          <input
            id="rootDirectory"
            type="text"
            className="form-input"
            value={form.rootDirectory}
            onChange={set('rootDirectory')}
            placeholder="e.g. apps/api"
          />
        </div>

        {appType === 'compose' ? (
          <div className="form-group">
            <label className="form-label" htmlFor="composePath">Compose File <span className="form-optional">(optional)</span></label>
            <input
              id="composePath"
              type="text"
              className="form-input"
              value={form.composePath}
              onChange={set('composePath')}
              placeholder="docker-compose.yml"
            />
          </div>
        ) : (
          <div className="form-group">
            <label className="form-label" htmlFor="dockerfilePath">Dockerfile Path</label>
            <input
              id="dockerfilePath"
              type="text"
              className="form-input"
              value={form.dockerfilePath}
              onChange={set('dockerfilePath')}
            />
          </div>
        )}
      </div>

      {appType === 'cron' && (
        <div className="form-group">
          <label className="form-label" htmlFor="cronSchedule">Cron Schedule (UTC)</label>
          <input
            id="cronSchedule"
            type="text"
            className="form-input"
            value={form.cronSchedule}
            onChange={set('cronSchedule')}
            placeholder="*/15 * * * * or @hourly / @daily (optional for manual-only)"
          />
          <span className="form-hint">Standard 5-field cron or presets (@every_5m, @hourly, @daily, @weekly).</span>
        </div>
      )}

      {appType !== 'compose' && (
        <div className="form-row">
          <div className="form-group">
            <label className="form-label" htmlFor="preStartCommand">Pre-Start / Migration Command <span className="form-optional">(optional)</span></label>
            <input
              id="preStartCommand"
              type="text"
              className="form-input"
              value={form.preStartCommand}
              onChange={set('preStartCommand')}
              placeholder="e.g. npx prisma migrate deploy"
            />
            <span className="form-hint">Runs before swapping live containers; failure aborts deploy safely.</span>
          </div>

          <div className="form-group">
            <label className="form-label" htmlFor="startCommand">Custom Start Command <span className="form-optional">(optional)</span></label>
            <input
              id="startCommand"
              type="text"
              className="form-input"
              value={form.startCommand}
              onChange={set('startCommand')}
              placeholder="Overrides container CMD"
            />
          </div>
        </div>
      )}

      <div className="form-row">
        <div className="form-group">
          <label className="form-label" htmlFor="memoryLimitMb">Memory Limit (MB) <span className="form-optional">(optional)</span></label>
          <input
            id="memoryLimitMb"
            type="number"
            className="form-input"
            value={form.memoryLimitMb}
            onChange={set('memoryLimitMb')}
            min="128"
            max="16384"
          />
        </div>

        <div className="form-group">
          <label className="form-label" htmlFor="cpuLimit">CPU Limit (Cores) <span className="form-optional">(optional)</span></label>
          <input
            id="cpuLimit"
            type="number"
            step="0.1"
            className="form-input"
            value={form.cpuLimit}
            onChange={set('cpuLimit')}
            min="0.1"
            max="16"
          />
        </div>

        {showScaleAndHealth && (
          <div className="form-group">
            <label className="form-label" htmlFor="replicas">Replicas (1–10)</label>
            <input
              id="replicas"
              type="number"
              className="form-input"
              value={form.replicas}
              onChange={set('replicas')}
              min="1"
              max="10"
            />
          </div>
        )}
      </div>

      {appType === 'web' && (
        <div className="form-row">
          <div className="form-group">
            <label className="form-label" htmlFor="healthCheckPath">HTTP Health Check Path <span className="form-optional">(optional)</span></label>
            <input
              id="healthCheckPath"
              type="text"
              className="form-input"
              value={form.healthCheckPath}
              onChange={set('healthCheckPath')}
              placeholder="/health"
            />
            <span className="form-hint">Verified on staging slot before swap and monitored every 30s.</span>
          </div>

          <div className="form-group">
            <label className="form-label" htmlFor="previewDomainBase">PR Preview Base Domain <span className="form-optional">(optional)</span></label>
            <input
              id="previewDomainBase"
              type="text"
              className="form-input"
              value={form.previewDomainBase}
              onChange={set('previewDomainBase')}
              placeholder="preview.yourdomain.com"
            />
          </div>
        </div>
      )}

      {appType === 'web' && (
        <div className="ssl-checkboxes" style={{ marginBottom: '16px' }}>
          <label className="ssl-checkbox-label">
            <input
              type="checkbox"
              checked={Boolean(form.autoRollback)}
              onChange={setChecked('autoRollback')}
            />
            <span>Enable automatic health-check rollback to last healthy release</span>
          </label>
          <label className="ssl-checkbox-label">
            <input
              type="checkbox"
              checked={Boolean(form.previewEnabled)}
              onChange={setChecked('previewEnabled')}
            />
            <span>Enable automatic PR / Merge Request preview deployments on webhooks</span>
          </label>
        </div>
      )}

      {appType !== 'compose' && (
        <div className="form-group">
          <label className="form-label">Persistent Volumes <span className="form-optional">(optional)</span></label>
          <VolumesEditor
            volumes={form.volumes}
            onChange={(volumes) => setForm((f) => ({ ...f, volumes }))}
          />
        </div>
      )}

      <div className="form-group">
        <label className="form-label">Environment Variables</label>
        <EnvVarsEditor
          value={form.envVars}
          services={services}
          onChange={(envVars) => setForm((f) => ({ ...f, envVars }))}
        />
      </div>
    </>
  );
}

export default AppConfigFields;
