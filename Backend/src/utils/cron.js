const CRON_PRESETS = {
  '@every_5m': '*/5 * * * *',
  '@every_15m': '*/15 * * * *',
  '@hourly': '0 * * * *',
  '@daily': '0 2 * * *',
  '@weekly': '0 3 * * 0',
  '@monthly': '0 4 1 * *',
};

const FIELD_LIMITS = [
  [0, 59], // minute
  [0, 23], // hour
  [1, 31], // day of month
  [1, 12], // month
  [0, 6],  // day of week (0 = Sunday)
];

/**
 * Expand shorthand presets like @daily into a canonical 5-field cron expression.
 */
export function normalizeCronExpression(raw) {
  if (!raw || typeof raw !== 'string') return '';
  const cleaned = raw.trim().toLowerCase();
  if (!cleaned) return '';
  return CRON_PRESETS[cleaned] || raw.trim().replace(/\s+/g, ' ');
}

function parseFieldToken(token, min, max, isDow = false) {
  const parts = String(token).split('/');
  if (parts.length > 2) return null;

  const step = parts.length === 2 ? Number.parseInt(parts[1], 10) : 1;
  if (!Number.isInteger(step) || step <= 0) return null;

  const base = parts[0];
  let start = min;
  let end = max;

  if (base !== '*') {
    const rangeParts = base.split('-');
    if (rangeParts.length > 2) return null;
    if (rangeParts.length === 2) {
      start = Number.parseInt(rangeParts[0], 10);
      end = Number.parseInt(rangeParts[1], 10);
    } else {
      start = Number.parseInt(base, 10);
      end = parts.length === 2 ? max : start;
    }
    if (isDow && start === 7) start = 0;
    if (isDow && end === 7) end = 6;
    if (!Number.isInteger(start) || !Number.isInteger(end)) return null;
    if (start < min || end > max || start > end) return null;
  }

  const values = [];
  for (let v = start; v <= end; v += step) {
    values.push(v);
  }
  return values;
}

function parseCronField(fieldStr, min, max, isDow = false) {
  const tokens = String(fieldStr).split(',');
  const out = new Set();
  for (const token of tokens) {
    const vals = parseFieldToken(token.trim(), min, max, isDow);
    if (!vals || vals.length === 0) return null;
    for (const v of vals) out.add(v);
  }
  return out;
}

/**
 * Parse and validate a standard 5-field cron expression. Returns matchers array or null if invalid.
 */
export function parseCronExpression(rawExpr) {
  const normalized = normalizeCronExpression(rawExpr);
  if (!normalized) return null;
  const fields = normalized.split(' ');
  if (fields.length !== 5) return null;

  const matchers = [];
  for (let i = 0; i < 5; i++) {
    const [min, max] = FIELD_LIMITS[i];
    const parsed = parseCronField(fields[i], min, max, i === 4);
    if (!parsed) return null;
    matchers.push(parsed);
  }
  return { normalized, matchers };
}

export function isValidCronExpression(rawExpr) {
  return Boolean(parseCronExpression(rawExpr));
}

/**
 * Return true if the provided Date matches the cron expression at minute granularity (UTC).
 */
export function matchesCronDate(rawExpr, date = new Date()) {
  const parsed = parseCronExpression(rawExpr);
  if (!parsed) return false;
  const [mins, hours, doms, months, dows] = parsed.matchers;
  return (
    mins.has(date.getUTCMinutes()) &&
    hours.has(date.getUTCHours()) &&
    doms.has(date.getUTCDate()) &&
    months.has(date.getUTCMonth() + 1) &&
    dows.has(date.getUTCDay())
  );
}

/**
 * Compute the next UTC timestamp matching a valid cron expression within up to 31 days.
 */
export function getNextCronRun(rawExpr, fromDate = new Date()) {
  const parsed = parseCronExpression(rawExpr);
  if (!parsed) return null;

  const cursor = new Date(fromDate.getTime());
  cursor.setUTCSeconds(0, 0);
  cursor.setUTCMinutes(cursor.getUTCMinutes() + 1);

  const maxMinutes = 31 * 24 * 60;
  for (let i = 0; i < maxMinutes; i++) {
    if (matchesCronDate(parsed.normalized, cursor)) {
      return cursor;
    }
    cursor.setUTCMinutes(cursor.getUTCMinutes() + 1);
  }
  return null;
}
