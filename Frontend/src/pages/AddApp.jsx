import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { useNavigate, useLocation, Link } from 'react-router-dom';
import { Github, Search, Lock, Globe, ChevronDown, X, Check } from 'lucide-react';
import { createApp } from '../api/apps';
import { getServices } from '../api/services';
import { getNodes } from '../api/nodes';
import { getGithubStatus, getGithubRepos, getRepoBranches, detectGithubProject } from '../api/github';
import RepoVisibilityFilter from '../components/RepoVisibilityFilter';
import AppConfigFields from '../components/AppConfigFields';
import { filterRepos } from '../utils/repoFilter';

const DEFAULT_FORM = {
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
};

function sanitizeAppName(raw) {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 50);
}

function AddApp() {
  const location = useLocation();
  const initialRepo = location.state?.repo;

  const [form, setForm] = useState(() => ({
    ...DEFAULT_FORM,
    ...(initialRepo
      ? {
          name: sanitizeAppName(initialRepo.name || ''),
          repoUrl: initialRepo.html_url || initialRepo.clone_url || '',
          branch: initialRepo.default_branch || 'main',
        }
      : {}),
  }));
  const [services, setServices] = useState([]);
  const [nodes, setNodes] = useState([]);
  const [ghConnected, setGhConnected] = useState(false);
  const [ghUsername, setGhUsername] = useState('');
  const [repos, setRepos] = useState([]);
  const [reposLoading, setReposLoading] = useState(false);
  const [branches, setBranches] = useState([]);
  const [selectedRepo, setSelectedRepo] = useState(initialRepo?.full_name || '');
  const [repoSearch, setRepoSearch] = useState('');
  const [repoVisibility, setRepoVisibility] = useState('all');
  const [repoDropdownOpen, setRepoDropdownOpen] = useState(false);
  const [highlightedIdx, setHighlightedIdx] = useState(0);
  const [detected, setDetected] = useState(null);
  const [detecting, setDetecting] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [createdApp, setCreatedApp] = useState(null);
  const repoPickerRef = useRef(null);
  const navigate = useNavigate();

  const runDetection = useCallback(async (repoUrl, branch, dockerfilePath, rootDirectory = '') => {
    if (!repoUrl || !repoUrl.includes('github.com/')) {
      setDetected(null);
      return;
    }
    setDetecting(true);
    try {
      const res = await detectGithubProject(repoUrl, branch || 'main', dockerfilePath || 'Dockerfile', rootDirectory || '');
      setDetected(res);
      if (res?.hasCompose) {
        setForm((f) => ({ ...f, appType: 'compose' }));
      }
      if (res?.suggestedPort) {
        setForm((f) => (f.port ? f : { ...f, port: String(res.suggestedPort) }));
      }
    } catch {
      setDetected(null);
    } finally {
      setDetecting(false);
    }
  }, []);

  useEffect(() => {
    getServices().then((list) => setServices(Array.isArray(list) ? list : [])).catch(() => {});
    getNodes().then((res) => setNodes(Array.isArray(res?.nodes) ? res.nodes : [])).catch(() => {});

    getGithubStatus()
      .then((status) => {
        if (status.connected) {
          setGhConnected(true);
          setGhUsername(status.connection?.github_username || '');
          setReposLoading(true);
          return getGithubRepos()
            .then((list) => setRepos(Array.isArray(list) ? list : []))
            .finally(() => setReposLoading(false));
        }
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    const handleClickOutside = (event) => {
      if (repoPickerRef.current && !repoPickerRef.current.contains(event.target)) {
        setRepoDropdownOpen(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  useEffect(() => {
    if (initialRepo?.owner && initialRepo?.name) {
      getRepoBranches(initialRepo.owner, initialRepo.name)
        .then((b) => setBranches(Array.isArray(b) ? b : []))
        .catch(() => {});
      const url = initialRepo.html_url || initialRepo.clone_url;
      if (url) {
        detectGithubProject(url, initialRepo.default_branch || 'main', 'Dockerfile', '')
          .then((res) => {
            setDetected(res);
            if (res?.suggestedPort) {
              setForm((f) => (f.port ? f : { ...f, port: String(res.suggestedPort) }));
            }
          })
          .catch(() => {});
      }
    }
  }, [initialRepo]);

  const filteredRepos = useMemo(
    () => filterRepos(repos, repoSearch, repoVisibility),
    [repos, repoSearch, repoVisibility]
  );
  const activeHighlightedIdx = Math.min(highlightedIdx, Math.max(filteredRepos.length - 1, 0));

  const handleSelectRepo = (repo) => {
    if (!repo) return;
    setSelectedRepo(repo.full_name);
    setRepoSearch('');
    setRepoDropdownOpen(false);
    setHighlightedIdx(0);

    const repoUrl = repo.html_url || repo.clone_url;
    const branch = repo.default_branch || 'main';
    setForm((f) => ({
      ...f,
      name: sanitizeAppName(repo.name),
      repoUrl,
      branch,
    }));

    if (repo.owner && repo.name) {
      getRepoBranches(repo.owner, repo.name)
        .then((b) => setBranches(Array.isArray(b) ? b : []))
        .catch(() => setBranches([]));
    }
    void runDetection(repoUrl, branch, form.dockerfilePath, form.rootDirectory);
  };

  const handleRepoSearchKeyDown = (e) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (!repoDropdownOpen) {
        setRepoDropdownOpen(true);
        return;
      }
      setHighlightedIdx((idx) => Math.min(idx + 1, Math.max(filteredRepos.length - 1, 0)));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setHighlightedIdx((idx) => Math.max(idx - 1, 0));
    } else if (e.key === 'Enter' && repoDropdownOpen && filteredRepos[activeHighlightedIdx]) {
      e.preventDefault();
      handleSelectRepo(filteredRepos[activeHighlightedIdx]);
    } else if (e.key === 'Escape') {
      setRepoDropdownOpen(false);
    }
  };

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

    setLoading(true);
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
        project_type: detected?.projectType || 'auto',
      };
      const result = await createApp(payload);
      setCreatedApp(result.app || result);
    } catch (err) {
      setError(err?.response?.data?.error || err?.response?.data?.message || 'Failed to create application.');
    } finally {
      setLoading(false);
    }
  };

  const rawApiUrl = import.meta.env.VITE_API_URL || 'http://localhost:3001/api';
  const apiUrl = rawApiUrl.startsWith('/') ? `${window.location.origin}${rawApiUrl}` : rawApiUrl;
  const appId = createdApp?._id || createdApp?.id;

  if (createdApp) {
    return (
      <div className="page">
        <div className="success-card">
          <h2>Application Created!</h2>
          <p><strong>{createdApp.name}</strong> ({createdApp.app_type || 'web'}) was created successfully.</p>

          <div className="form-group" style={{ marginTop: '20px' }}>
            <label className="form-label">GitHub Webhook URL</label>
            <code className="webhook-url">{apiUrl}/webhook/github/{appId}</code>
          </div>
          <div className="form-group">
            <label className="form-label">GitLab Webhook URL</label>
            <code className="webhook-url">{apiUrl}/webhook/gitlab/{appId}</code>
          </div>
          <div className="form-group">
            <label className="form-label">Bitbucket Webhook URL</label>
            <code className="webhook-url">{apiUrl}/webhook/bitbucket/{appId}</code>
          </div>

          <div className="action-btns" style={{ marginTop: '20px' }}>
            <button className="btn btn-primary" onClick={() => navigate(`/apps/${appId}`)}>
              View Application
            </button>
            <button className="btn btn-secondary" onClick={() => navigate('/apps')}>
              All Applications
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="page">
      <div className="page-header">
        <h2 className="page-heading">New Application</h2>
      </div>

      <div className="form-card">
        <form onSubmit={handleSubmit}>
          {error && <div className="alert alert-error">{error}</div>}

          {ghConnected ? (
            <div className="github-import-box" ref={repoPickerRef}>
              <div className="github-import-header">
                <label className="form-label" htmlFor="ghRepoSearch" style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                  <Github size={14} /> Import from connected GitHub (@{ghUsername})
                </label>

                <RepoVisibilityFilter
                  repos={repos}
                  value={repoVisibility}
                  onChange={(nextVisibility) => {
                    setRepoVisibility(nextVisibility);
                    setHighlightedIdx(0);
                    setRepoDropdownOpen(true);
                  }}
                />
              </div>

              <div className="repo-picker">
                <div className="repo-picker-input-wrap">
                  <Search size={14} className="github-search-icon" />
                  <input
                    id="ghRepoSearch"
                    type="text"
                    className="form-input repo-picker-input"
                    value={repoSearch}
                    onChange={(e) => {
                      setRepoSearch(e.target.value);
                      setHighlightedIdx(0);
                      setRepoDropdownOpen(true);
                    }}
                    onFocus={() => setRepoDropdownOpen(true)}
                    onKeyDown={handleRepoSearchKeyDown}
                    placeholder={
                      selectedRepo
                        ? `Selected: ${selectedRepo} — type to search another repo…`
                        : reposLoading
                          ? 'Loading repositories…'
                          : 'Search repositories by name, branch, or description…'
                    }
                    role="combobox"
                    aria-expanded={repoDropdownOpen}
                    aria-controls="gh-repo-listbox"
                    aria-autocomplete="list"
                    autoComplete="off"
                  />
                  <div className="repo-picker-actions">
                    {(repoSearch || selectedRepo) && (
                      <button
                        type="button"
                        className="repo-picker-icon-btn"
                        onClick={() => {
                          if (repoSearch) setRepoSearch('');
                          else setSelectedRepo('');
                          setHighlightedIdx(0);
                          setRepoDropdownOpen(true);
                        }}
                      >
                        <X size={14} />
                      </button>
                    )}
                    <button
                      type="button"
                      className="repo-picker-icon-btn"
                      onClick={() => setRepoDropdownOpen((open) => !open)}
                    >
                      <ChevronDown
                        size={15}
                        style={{
                          transform: repoDropdownOpen ? 'rotate(180deg)' : 'rotate(0deg)',
                          transition: 'transform 0.15s ease',
                        }}
                      />
                    </button>
                  </div>
                </div>

                {repoDropdownOpen && (
                  <div id="gh-repo-listbox" className="repo-picker-dropdown" role="listbox">
                    {reposLoading && repos.length === 0 ? (
                      <div className="repo-picker-empty">Loading repositories…</div>
                    ) : filteredRepos.length === 0 ? (
                      <div className="repo-picker-empty">
                        <span>No matching repositories found.</span>
                        {(repoSearch || repoVisibility !== 'all') && (
                          <button
                            type="button"
                            className="repo-picker-reset"
                            onClick={() => {
                              setRepoSearch('');
                              setRepoVisibility('all');
                              setHighlightedIdx(0);
                            }}
                          >
                            Reset filters
                          </button>
                        )}
                      </div>
                    ) : (
                      filteredRepos.map((repo, idx) => {
                        const isSelected = selectedRepo === repo.full_name;
                        const isActive = idx === activeHighlightedIdx;
                        return (
                          <button
                            key={repo.id}
                            type="button"
                            role="option"
                            aria-selected={isSelected}
                            className={`repo-picker-option ${isActive ? 'repo-picker-option--active' : ''} ${isSelected ? 'repo-picker-option--selected' : ''}`}
                            onMouseEnter={() => setHighlightedIdx(idx)}
                            onClick={() => handleSelectRepo(repo)}
                          >
                            <div className="repo-picker-option-main">
                              <span className="repo-picker-option-name">{repo.full_name}</span>
                              <span className={`repo-visibility ${repo.private ? 'repo-visibility--private' : ''}`}>
                                {repo.private ? <><Lock size={10} /> Private</> : <><Globe size={10} /> Public</>}
                              </span>
                              <span className="repo-branch-pill">{repo.default_branch}</span>
                              {isSelected && <Check size={14} className="repo-picker-check" />}
                            </div>
                            {repo.description && (
                              <span className="repo-picker-option-desc">{repo.description}</span>
                            )}
                          </button>
                        );
                      })
                    )}
                  </div>
                )}
              </div>
            </div>
          ) : (
            <div className="github-import-hint">
              <Github size={14} />
              <span>
                Want to pick repos directly or deploy private repos without pasting tokens?{' '}
                <Link to="/github">Connect your GitHub account</Link>.
              </span>
            </div>
          )}

          <AppConfigFields
            form={form}
            setForm={setForm}
            services={services}
            nodes={nodes}
            branches={branches}
            detected={detected}
            detecting={detecting}
            onDetect={runDetection}
            autoFocusName
          />

          <div className="form-actions">
            <button type="button" className="btn btn-secondary" onClick={() => navigate('/apps')}>
              Cancel
            </button>
            <button type="submit" className="btn btn-primary" disabled={loading}>
              {loading ? 'Creating…' : 'Create Application'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

export default AddApp;
