import express from 'express';
import crypto from 'node:crypto';
import Docker from 'dockerode';
import { simpleGit } from 'simple-git';
import tar from 'tar-fs';
import { existsSync, writeFileSync, rmSync } from 'fs';
import { join } from 'path';
import { getSystemMetrics } from '../services/systemMetrics.js';
import { detectProjectFromDir } from '../services/projectDetector.js';
import { sanitizeName } from '../utils/sanitize.js';

const docker = new Docker();
const SHARED_NETWORK = 'paasbydeeep-net';

function verifyBearerToken(provided, expected) {
  if (!provided || !expected) return false;
  const a = Buffer.from(String(provided));
  const b = Buffer.from(String(expected));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function streamDockerBuild(stream, emit) {
  return new Promise((resolve, reject) => {
    docker.modem.followProgress(
      stream,
      (err) => (err ? reject(err) : resolve()),
      (ev) => {
        const piece = ev.stream || (ev.error ? `ERROR: ${ev.error}\n` : ev.status ? `${ev.status}\n` : '');
        if (piece) emit(piece);
      }
    );
  });
}

async function ensureWorkerNetwork() {
  try {
    await docker.getNetwork(SHARED_NETWORK).inspect();
    return true;
  } catch (err) {
    if (err.statusCode === 404) {
      await docker.createNetwork({ Name: SHARED_NETWORK, Driver: 'bridge', CheckDuplicate: true }).catch(() => {});
      return true;
    }
    return false;
  }
}

export function createWorkerAgentApp(agentToken) {
  const app = express();
  app.use(express.json({ limit: '2mb' }));

  app.use((req, res, next) => {
    if (req.path === '/agent/ping') return next();
    const auth = req.headers.authorization || '';
    const raw = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
    if (!verifyBearerToken(raw, agentToken)) {
      return res.status(401).json({ error: 'Invalid worker agent token.' });
    }
    next();
  });

  app.get('/agent/ping', (_req, res) => res.json({ ok: true, service: 'paasbydeeep-worker-agent' }));

  app.get('/agent/health', async (_req, res) => {
    try {
      const [metrics, version] = await Promise.all([
        getSystemMetrics().catch(() => ({})),
        docker.version().catch(() => ({ Version: 'unavailable' })),
      ]);
      res.json({
        ok: true,
        dockerVersion: version?.Version || 'unknown',
        metrics,
        timestamp: new Date().toISOString(),
      });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.post('/agent/deploy', async (req, res) => {
    const { app: appCfg, deploymentId, authRepoUrl, envVarsObj = {}, platformSettings = {} } = req.body || {};
    if (!appCfg?.name) return res.status(400).json({ error: 'Invalid app payload.' });

    res.setHeader('Content-Type', 'application/x-ndjson');
    res.setHeader('Cache-Control', 'no-cache');
    const emitLog = (line) => res.write(JSON.stringify({ type: 'log', chunk: `${line}\n` }) + '\n');
    const emitRaw = (chunk) => res.write(JSON.stringify({ type: 'log', chunk }) + '\n');

    const safeName = sanitizeName(appCfg.name);
    const reposBase = process.env.REPOS_PATH || './data/worker-repos';
    const repoPath = join(reposBase, safeName);
    const imageName = `paasbydeeep-${safeName}:latest`;
    const versionedTag = `paasbydeeep-${safeName}:dep-${deploymentId}`;
    const containerName = `paasbydeeep-${safeName}`;

    try {
      emitLog(`[Worker Agent] Preparing '${appCfg.name}' (branch: ${appCfg.branch || 'main'})...`);
      if (!existsSync(repoPath)) {
        await simpleGit().clone(authRepoUrl || appCfg.repo_url, repoPath, ['--branch', appCfg.branch || 'main', '--depth', '1']);
        await simpleGit(repoPath).remote(['set-url', 'origin', appCfg.repo_url]);
      } else {
        const git = simpleGit(repoPath);
        await git.remote(['set-url', 'origin', authRepoUrl || appCfg.repo_url]);
        try {
          await git.fetch('origin', appCfg.branch || 'main');
          await git.pull('origin', appCfg.branch || 'main');
        } finally {
          await git.remote(['set-url', 'origin', appCfg.repo_url]).catch(() => {});
        }
      }

      let commitSha = null;
      try {
        commitSha = (await simpleGit(repoPath).revparse(['HEAD'])).trim();
      } catch {
      }

      const detected = detectProjectFromDir(repoPath, appCfg.dockerfile_path || 'Dockerfile', appCfg.root_directory || '', appCfg.compose_path || '');
      const buildContext = detected.buildContextPath || repoPath;
      let buildDf = appCfg.dockerfile_path || 'Dockerfile';
      let tempDf = null;
      if (!detected.hasDockerfile) {
        if (!detected.dockerfileContent) throw new Error('No Dockerfile or supported framework found.');
        buildDf = '.paasbydeeep.Dockerfile';
        tempDf = join(buildContext, buildDf);
        writeFileSync(tempDf, detected.dockerfileContent, 'utf8');
      }

      emitLog(`[Worker Agent] Building image ${imageName}...`);
      const tarStream = tar.pack(buildContext);
      try {
        const buildStream = await docker.buildImage(tarStream, { t: imageName, dockerfile: buildDf });
        await streamDockerBuild(buildStream, emitRaw);
      } finally {
        if (tempDf) rmSync(tempDf, { force: true });
      }

      await docker.getImage(imageName).tag({ repo: `paasbydeeep-${safeName}`, tag: `dep-${deploymentId}` }).catch(() => {});

      try {
        const old = docker.getContainer(containerName);
        const oldInfo = await old.inspect();
        if (oldInfo.State?.Running) await old.stop({ t: 10 }).catch(() => {});
        await old.remove({ force: true }).catch(() => {});
      } catch {
      }

      const networkReady = await ensureWorkerNetwork();
      const memBytes = Math.max(128, Number(appCfg.memory_limit_mb || platformSettings.default_memory_mb || 512)) * 1024 * 1024;
      const runtimeEnv = { ...envVarsObj };
      const containerPort = String(runtimeEnv.PORT || appCfg.port || 3000);
      if (!runtimeEnv.PORT && appCfg.port) runtimeEnv.PORT = containerPort;
      const portKey = `${containerPort}/tcp`;

      const createConfig = {
        name: containerName,
        Image: imageName,
        Env: Object.entries(runtimeEnv).map(([k, v]) => `${k}=${v}`),
        HostConfig: {
          Privileged: false,
          SecurityOpt: ['no-new-privileges:true'],
          Memory: memBytes,
          RestartPolicy: { Name: 'unless-stopped' },
          ...(appCfg.app_type !== 'worker' && appCfg.port
            ? { PortBindings: { [portKey]: [{ HostIp: '0.0.0.0', HostPort: String(appCfg.port) }] } }
            : {}),
        },
        ...(appCfg.app_type !== 'worker' && appCfg.port ? { ExposedPorts: { [portKey]: {} } } : {}),
        ...(appCfg.start_command ? { Cmd: ['/bin/sh', '-c', appCfg.start_command] } : {}),
        ...(networkReady ? { NetworkingConfig: { EndpointsConfig: { [SHARED_NETWORK]: {} } } } : {}),
      };

      const container = await docker.createContainer(createConfig);
      await container.start();
      const info = await container.inspect();

      res.write(JSON.stringify({
        type: 'done',
        result: {
          containerId: info.Id,
          imageTag: versionedTag,
          commitSha,
          projectType: detected.projectType,
        },
      }) + '\n');
      res.end();
    } catch (err) {
      res.write(JSON.stringify({ type: 'error', error: err.message }) + '\n');
      res.end();
    }
  });

  app.post('/agent/control', async (req, res) => {
    const { app: appCfg, action } = req.body || {};
    const safeName = sanitizeName(appCfg?.name || '');
    const containerName = `paasbydeeep-${safeName}`;
    try {
      const container = docker.getContainer(appCfg?.container_id || containerName);
      if (action === 'stop') await container.stop({ t: 10 }).catch(() => {});
      else if (action === 'start') await container.start();
      else if (action === 'restart') await container.restart();
      else if (action === 'cleanup') {
        const info = await container.inspect().catch(() => null);
        if (info?.State?.Running) await container.stop({ t: 10 }).catch(() => {});
        await container.remove({ force: true }).catch(() => {});
      }
      res.json({ ok: true });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  app.post('/agent/logs', async (req, res) => {
    const { app: appCfg, tail = 250 } = req.body || {};
    const safeName = sanitizeName(appCfg?.name || '');
    const containerName = `paasbydeeep-${safeName}`;
    try {
      const container = docker.getContainer(appCfg?.container_id || containerName);
      const info = await container.inspect();
      const buf = await container.logs({ stdout: true, stderr: true, tail, timestamps: true, follow: false });
      res.json({
        available: true,
        running: Boolean(info.State?.Running),
        status: info.State?.Status || 'unknown',
        containerName,
        logs: buf.toString('utf8'),
      });
    } catch (err) {
      res.json({ available: false, running: false, logs: '', reason: err.message });
    }
  });

  app.post('/agent/stats', async (req, res) => {
    const { app: appCfg } = req.body || {};
    const safeName = sanitizeName(appCfg?.name || '');
    const containerName = `paasbydeeep-${safeName}`;
    try {
      const container = docker.getContainer(appCfg?.container_id || containerName);
      const info = await container.inspect();
      if (!info.State?.Running) {
        return res.json({ available: true, running: false, containerName, status: info.State?.Status });
      }
      const stats = await container.stats({ stream: false });
      const memStats = stats.memory_stats || {};
      const memUsed = Number(memStats.usage || 0);
      const memLimit = Number(memStats.limit || 0);
      res.json({
        available: true,
        running: true,
        containerName,
        status: 'running',
        startedAt: info.State?.StartedAt,
        restartCount: Number(info.RestartCount || 0),
        cpuPercent: 0,
        memoryUsedBytes: memUsed,
        memoryLimitBytes: memLimit,
        memoryPercent: memLimit > 0 ? Number(((memUsed / memLimit) * 100).toFixed(1)) : 0,
        netRxBytes: 0,
        netTxBytes: 0,
        pids: Number(stats.pids_stats?.current || 0),
      });
    } catch (err) {
      res.json({ available: false, running: false, reason: err.message });
    }
  });

  return app;
}

// Standalone daemon entrypoint when invoked with `node src/worker/agentServer.js`
if (process.argv[1] && process.argv[1].endsWith('agentServer.js')) {
  const port = Number.parseInt(process.env.WORKER_PORT || '4001', 10);
  const token = process.env.WORKER_TOKEN || '';
  if (!token || token.length < 16) {
    console.error('[WorkerAgent] WORKER_TOKEN env var (16+ chars) is required.');
    process.exit(1);
  }
  const srv = createWorkerAgentApp(token);
  srv.listen(port, '0.0.0.0', () => {
    console.log(`[WorkerAgent] PaaSbyDeep worker agent listening on port ${port}`);
  });
}
