/**
 * Sanitize an app name: only allow [a-z0-9-], max 50 chars.
 * Returns sanitized string, or null if empty after sanitization.
 */
export function sanitizeName(name) {
  if (!name || typeof name !== 'string') return null;
  const sanitized = name.toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 50);
  return sanitized.length > 0 ? sanitized : null;
}

/**
 * Sanitize a port: must be integer 1024-65535.
 * Returns the port as integer, or null if invalid.
 */
export function sanitizePort(port) {
  const p = parseInt(port, 10);
  if (isNaN(p) || p < 1024 || p > 65535) return null;
  return p;
}

/**
 * Sanitize a repository URL: allow https://github.com/, https://gitlab.com/, or https://bitbucket.org/ URLs.
 * Returns the URL string, or null if invalid.
 */
export function sanitizeRepoUrl(url) {
  if (!url || typeof url !== 'string') return null;
  try {
    const parsed = new URL(url.trim());
    if (parsed.protocol !== 'https:') return null;
    if (!['github.com', 'gitlab.com', 'bitbucket.org'].includes(parsed.hostname)) return null;
    const clean = `https://${parsed.hostname}${parsed.pathname}`;
    return clean;
  } catch {
    return null;
  }
}

/**
 * Sanitize a Dockerfile or Compose relative file path: strip traversal and absolute prefixes.
 */
export function sanitizeDockerfilePath(filePath) {
  if (!filePath || typeof filePath !== 'string') return null;

  const normalized = filePath.replace(/\\/g, '/').trim();
  if (normalized.includes('..') || normalized.includes('\0')) return null;
  if (normalized.startsWith('/')) return null;
  const cleaned = normalized.replace(/^\.\//, '');
  const safe = cleaned.replace(/[^a-zA-Z0-9._\-\/]/g, '');

  return safe.length > 0 ? safe : null;
}

/**
 * Sanitize a monorepo subdirectory path (empty or '.' normalizes to '').
 * Returns null when traversal or invalid characters are supplied.
 */
export function sanitizeSubdirPath(rawPath) {
  if (rawPath === undefined || rawPath === null) return '';
  if (typeof rawPath !== 'string') return null;
  const normalized = rawPath.replace(/\\/g, '/').trim().replace(/^\.\//, '').replace(/\/+$/, '');
  if (!normalized || normalized === '.') return '';
  if (normalized.includes('..') || normalized.startsWith('/') || normalized.includes('\0')) return null;
  if (!/^[a-zA-Z0-9._\-\/]+$/.test(normalized)) return null;
  return normalized.slice(0, 180);
}

/**
 * Sanitize single-line pre-start or start command override. Returns null on illegal control chars.
 */
export function sanitizeShellHook(rawCmd) {
  if (rawCmd === undefined || rawCmd === null) return '';
  if (typeof rawCmd !== 'string') return null;
  const trimmed = rawCmd.trim();
  if (!trimmed) return '';
  if (/[\r\n\0]/.test(trimmed) || trimmed.length > 500) return null;
  return trimmed;
}

/**
 * Validate a worker node agent base URL (http:// or https://, without query/fragment).
 */
export function sanitizeAgentUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (!parsed.hostname) return null;
    return `${parsed.protocol}//${parsed.host}${parsed.pathname}`.replace(/\/+$/, '');
  } catch {
    return null;
  }
}

/**
 * Sanitize and validate a domain name (FQDN, no scheme/port/wildcard/shell chars).
 * Returns normalized lowercase domain string, or null if invalid.
 */
export function sanitizeDomain(rawDomain) {
  if (!rawDomain || typeof rawDomain !== 'string') return null;

  let cleaned = rawDomain.trim().toLowerCase();
  cleaned = cleaned.replace(/^https?:\/\//, '').replace(/\/+$/, '');

  if (cleaned.length < 3 || cleaned.length > 253) return null;
  if (!cleaned.includes('.')) return null;

  const domainRegex = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
  return domainRegex.test(cleaned) ? cleaned : null;
}

/**
 * Sanitize and validate an email address (used for Certbot Let's Encrypt registration).
 * Rejects leading dashes and shell metacharacters.
 */
export function sanitizeEmail(rawEmail) {
  if (!rawEmail || typeof rawEmail !== 'string') return null;
  const cleaned = rawEmail.trim();
  if (!cleaned || cleaned.length > 254 || cleaned.startsWith('-')) return null;

  const emailRegex = /^[^\s@<>;"'`\\]+@[^\s@<>;"'`\\]+\.[^\s@<>;"'`\\]{2,}$/;
  return emailRegex.test(cleaned) ? cleaned : null;
}
