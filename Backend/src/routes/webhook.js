import { Router } from 'express';
import crypto from 'crypto';
import { getDb } from '../db/database.js';
import { enqueue } from '../services/deploymentQueue.js';
import { deployPreviewEnvironment, destroyPreviewByPrNumber } from '../services/previewManager.js';

const router = Router();

function safeCompareSecret(provided, expected) {
  if (!provided || !expected || typeof provided !== 'string') return false;
  try {
    const a = Buffer.from(provided);
    const b = Buffer.from(expected);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

function verifyHmacSha256(signatureHeader, rawPayload, secret, prefix = 'sha256=') {
  if (!signatureHeader || typeof signatureHeader !== 'string' || !secret) return false;
  const expected = prefix + crypto.createHmac('sha256', secret).update(rawPayload).digest('hex');
  return safeCompareSecret(signatureHeader, expected);
}

function parseAppIdParam(rawId) {
  const appId = Number.parseInt(rawId, 10);
  if (!Number.isInteger(appId) || appId <= 0 || String(appId) !== String(rawId)) return null;
  return appId;
}

async function handlePushDeployment({ app, branch, commitSha }) {
  const watchedBranch = app.branch || 'main';
  if (branch !== watchedBranch) {
    return { ignored: true, message: `Ignoring push to branch '${branch || 'unknown'}', watching '${watchedBranch}'.` };
  }
  const deploymentId = await enqueue(app.id, 'webhook', commitSha || null, app.name);
  return { ignored: false, message: 'Deployment enqueued.', deploymentId, commitSha };
}

async function handlePreviewWebhook({ app, action, prNumber, branch, sourceRepoUrl, commitSha }) {
  if (!app.preview_enabled) {
    return { ignored: true, message: 'PR preview environments are disabled for this application.' };
  }
  if (!prNumber || !branch) {
    return { ignored: true, message: 'Missing PR number or source branch.' };
  }
  if (['closed', 'merged', 'declined', 'superseded'].includes(String(action).toLowerCase())) {
    await destroyPreviewByPrNumber(app.id, prNumber);
    return { ignored: false, message: `Preview environment #${prNumber} removed.` };
  }
  if (['opened', 'open', 'reopened', 'reopen', 'synchronize', 'update', 'created', 'updated'].includes(String(action).toLowerCase())) {
    const preview = await deployPreviewEnvironment({ app, prNumber, branch, sourceRepoUrl, commitSha });
    return { ignored: false, message: `Preview environment #${prNumber} deployed.`, previewId: preview.id };
  }
  return { ignored: true, message: `Ignoring PR action '${action}'.` };
}

/**
 * GitHub Push & Pull Request Webhook (`POST /api/webhook/github/:appId`)
 */
router.post('/github/:appId', async (req, res) => {
  const appId = parseAppIdParam(req.params.appId);
  if (!appId) return res.status(400).json({ error: 'Invalid application ID.' });

  const webhookSecret = process.env.WEBHOOK_SECRET;
  if (!webhookSecret) return res.status(500).json({ error: 'Webhook secret not configured.' });

  const rawPayload = req.rawBody || Buffer.from(JSON.stringify(req.body || {}));
  if (!verifyHmacSha256(req.headers['x-hub-signature-256'], rawPayload, webhookSecret, 'sha256=')) {
    return res.status(401).json({ error: 'Invalid GitHub webhook signature.' });
  }

  try {
    const sql = getDb();
    const rows = await sql`SELECT * FROM applications WHERE id = ${appId}`;
    if (!rows[0]) return res.status(404).json({ error: 'Application not found.' });
    const app = rows[0];

    const event = req.headers['x-github-event'];
    if (event === 'ping') {
      return res.status(200).json({ message: 'GitHub webhook ping verified.' });
    }

    if (event === 'pull_request') {
      const pr = req.body?.pull_request || {};
      const out = await handlePreviewWebhook({
        app,
        action: req.body?.action,
        prNumber: Number(req.body?.number || pr.number),
        branch: pr.head?.ref,
        sourceRepoUrl: pr.head?.repo?.clone_url || pr.head?.repo?.html_url || app.repo_url,
        commitSha: pr.head?.sha || null,
      });
      return res.status(200).json(out);
    }

    const ref = String(req.body?.ref || '');
    const branch = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref;
    const out = await handlePushDeployment({ app, branch, commitSha: req.body?.after || null });
    return res.status(200).json(out);
  } catch (err) {
    console.error('[Webhook:GitHub] Error:', err.message);
    return res.status(500).json({ error: 'Internal server error.' });
  }
});

/**
 * GitLab Push & Merge Request Webhook (`POST /api/webhook/gitlab/:appId`)
 */
router.post('/gitlab/:appId', async (req, res) => {
  const appId = parseAppIdParam(req.params.appId);
  if (!appId) return res.status(400).json({ error: 'Invalid application ID.' });

  const webhookSecret = process.env.WEBHOOK_SECRET;
  if (!webhookSecret) return res.status(500).json({ error: 'Webhook secret not configured.' });

  const gitlabToken = req.headers['x-gitlab-token'];
  if (!safeCompareSecret(gitlabToken, webhookSecret)) {
    return res.status(401).json({ error: 'Invalid X-Gitlab-Token secret.' });
  }

  try {
    const sql = getDb();
    const rows = await sql`SELECT * FROM applications WHERE id = ${appId}`;
    if (!rows[0]) return res.status(404).json({ error: 'Application not found.' });
    const app = rows[0];

    const eventKind = req.body?.object_kind || req.headers['x-gitlab-event'] || '';
    if (eventKind === 'merge_request' || eventKind === 'Merge Request Hook') {
      const attrs = req.body?.object_attributes || {};
      const out = await handlePreviewWebhook({
        app,
        action: attrs.action,
        prNumber: Number(attrs.iid || attrs.id),
        branch: attrs.source_branch,
        sourceRepoUrl: attrs.source?.git_http_url || app.repo_url,
        commitSha: attrs.last_commit?.id || null,
      });
      return res.status(200).json(out);
    }

    const ref = String(req.body?.ref || '');
    const branch = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref;
    const commitSha = req.body?.after || req.body?.checkout_sha || null;
    const out = await handlePushDeployment({ app, branch, commitSha });
    return res.status(200).json(out);
  } catch (err) {
    console.error('[Webhook:GitLab] Error:', err.message);
    return res.status(500).json({ error: 'Internal server error.' });
  }
});

/**
 * Bitbucket Push & Pull Request Webhook (`POST /api/webhook/bitbucket/:appId`)
 * Authenticates via HMAC header (`X-Hub-Signature`) or secret query/header (`?token=` / `X-Hook-Secret`).
 */
router.post('/bitbucket/:appId', async (req, res) => {
  const appId = parseAppIdParam(req.params.appId);
  if (!appId) return res.status(400).json({ error: 'Invalid application ID.' });

  const webhookSecret = process.env.WEBHOOK_SECRET;
  if (!webhookSecret) return res.status(500).json({ error: 'Webhook secret not configured.' });

  const rawPayload = req.rawBody || Buffer.from(JSON.stringify(req.body || {}));
  const sigOk = verifyHmacSha256(req.headers['x-hub-signature'], rawPayload, webhookSecret, 'sha256=');
  const tokenParam = typeof req.query?.token === 'string' ? req.query.token : req.headers['x-hook-secret'];
  const tokenOk = safeCompareSecret(tokenParam, webhookSecret);
  if (!sigOk && !tokenOk) {
    return res.status(401).json({ error: 'Invalid Bitbucket webhook signature or token.' });
  }

  try {
    const sql = getDb();
    const rows = await sql`SELECT * FROM applications WHERE id = ${appId}`;
    if (!rows[0]) return res.status(404).json({ error: 'Application not found.' });
    const app = rows[0];

    const eventKey = String(req.headers['x-event-key'] || '');
    if (eventKey.startsWith('pullrequest:')) {
      const pr = req.body?.pullrequest || {};
      const action = eventKey.split(':')[1] || '';
      const out = await handlePreviewWebhook({
        app,
        action,
        prNumber: Number(pr.id),
        branch: pr.source?.branch?.name,
        sourceRepoUrl: pr.source?.repository?.links?.html?.href || app.repo_url,
        commitSha: pr.source?.commit?.hash || null,
      });
      return res.status(200).json(out);
    }

    const change = req.body?.push?.changes?.[0];
    const branch = change?.new?.name || '';
    const commitSha = change?.new?.target?.hash || null;
    const out = await handlePushDeployment({ app, branch, commitSha });
    return res.status(200).json(out);
  } catch (err) {
    console.error('[Webhook:Bitbucket] Error:', err.message);
    return res.status(500).json({ error: 'Internal server error.' });
  }
});

export default router;
