import crypto from 'node:crypto';

const S3_BUCKET_RE = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;

export function isValidBucketName(name) {
  return typeof name === 'string' && S3_BUCKET_RE.test(name) && !name.includes('..');
}

export function sanitizeObjectKey(rawKey) {
  if (typeof rawKey !== 'string') return '';
  const cleaned = rawKey.replace(/\\/g, '/').replace(/^\/+/, '').trim();
  if (!cleaned || cleaned.includes('..') || cleaned.includes('\0') || cleaned.length > 512) return '';
  return cleaned;
}

function sha256Hex(data) {
  const buf = Buffer.isBuffer(data) || data instanceof Uint8Array ? data : Buffer.from(String(data ?? ''), 'utf8');
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function hmac(key, str) {
  return crypto.createHmac('sha256', key).update(str, 'utf8').digest();
}

function encodeRfc3986(str) {
  return encodeURIComponent(str).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

function decodeXmlEntities(str) {
  return String(str || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

function signKeyChain(secretKey, dateStamp, region = 'us-east-1', service = 's3') {
  const kDate = hmac(`AWS4${secretKey}`, dateStamp);
  const kRegion = hmac(kDate, region);
  const kService = hmac(kRegion, service);
  return hmac(kService, 'aws4_request');
}

export async function signedS3Request({
  method,
  endpoint,
  path = '/',
  query = '',
  accessKey,
  secretKey,
  body = '',
  headers = {},
  responseType = 'text',
  timeoutMs = 15000,
}) {
  const url = new URL(`${endpoint.replace(/\/+$/, '')}${path}${query ? `?${query}` : ''}`);
  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);
  const region = 'us-east-1';
  const service = 's3';

  const hasBody = method !== 'GET' && method !== 'HEAD' && method !== 'DELETE';
  const payloadBuf = hasBody
    ? (Buffer.isBuffer(body) || body instanceof Uint8Array ? Buffer.from(body) : Buffer.from(String(body ?? ''), 'utf8'))
    : Buffer.alloc(0);
  const payloadHash = sha256Hex(payloadBuf);

  const canonicalHeadersObj = {
    host: url.host,
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': amzDate,
    ...Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v).trim()])),
  };

  const sortedKeys = Object.keys(canonicalHeadersObj).sort();
  const canonicalHeaders = sortedKeys.map((k) => `${k}:${canonicalHeadersObj[k]}\n`).join('');
  const signedHeaders = sortedKeys.join(';');

  const queryParams = [...url.searchParams.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${encodeRfc3986(k)}=${encodeRfc3986(v)}`)
    .join('&');

  const canonicalUri = url.pathname.split('/').map(encodeRfc3986).join('/') || '/';
  const canonicalRequest = [method, canonicalUri, queryParams, canonicalHeaders, signedHeaders, payloadHash].join('\n');

  const credentialScope = `${dateStamp}/${region}/${service}/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, credentialScope, sha256Hex(canonicalRequest)].join('\n');
  const kSigning = signKeyChain(secretKey, dateStamp, region, service);
  const signature = crypto.createHmac('sha256', kSigning).update(stringToSign, 'utf8').digest('hex');

  const authorization = `AWS4-HMAC-SHA256 Credential=${accessKey}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

  const reqHeaders = {
    ...canonicalHeadersObj,
    Authorization: authorization,
  };
  delete reqHeaders.host;

  const res = await fetch(url.toString(), {
    method,
    headers: reqHeaders,
    body: hasBody ? payloadBuf : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  });

  if (responseType === 'buffer') {
    const ab = await res.arrayBuffer();
    const buffer = Buffer.from(ab);
    return {
      ok: res.ok,
      status: res.status,
      buffer,
      text: res.ok ? '' : buffer.toString('utf8'),
      contentType: res.headers.get('content-type') || 'application/octet-stream',
      contentLength: Number(res.headers.get('content-length') || buffer.length),
      etag: (res.headers.get('etag') || '').replace(/"/g, ''),
    };
  }

  const text = await res.text();
  return { ok: res.ok, status: res.status, text };
}

/**
 * Generate an AWS SigV4 pre-signed GET or PUT URL for direct browser download/upload.
 */
export function generateMinioPresignedUrl({
  endpoint,
  accessKey,
  secretKey,
  bucketName,
  key,
  expiresInSeconds = 3600,
  method = 'GET',
}) {
  const safeBucket = String(bucketName || '').trim().toLowerCase();
  const safeKey = sanitizeObjectKey(key);
  if (!isValidBucketName(safeBucket)) throw new Error('Invalid bucket name.');
  if (!safeKey) throw new Error('Invalid object key.');

  const ttl = Math.max(60, Math.min(7 * 86400, Number.parseInt(expiresInSeconds, 10) || 3600));
  const base = new URL(endpoint.replace(/\/+$/, ''));
  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);
  const region = 'us-east-1';
  const service = 's3';
  const credentialScope = `${dateStamp}/${region}/${service}/aws4_request`;

  const encodedKeyPath = safeKey.split('/').map(encodeRfc3986).join('/');
  const canonicalUri = `/${safeBucket}/${encodedKeyPath}`;

  const queryMap = {
    'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
    'X-Amz-Credential': `${accessKey}/${credentialScope}`,
    'X-Amz-Date': amzDate,
    'X-Amz-Expires': String(ttl),
    'X-Amz-SignedHeaders': 'host',
  };
  const canonicalQuery = Object.entries(queryMap)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${encodeRfc3986(k)}=${encodeRfc3986(v)}`)
    .join('&');

  const canonicalHeaders = `host:${base.host}\n`;
  const canonicalRequest = [method.toUpperCase(), canonicalUri, canonicalQuery, canonicalHeaders, 'host', 'UNSIGNED-PAYLOAD'].join('\n');
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, credentialScope, sha256Hex(canonicalRequest)].join('\n');
  const kSigning = signKeyChain(secretKey, dateStamp, region, service);
  const signature = crypto.createHmac('sha256', kSigning).update(stringToSign, 'utf8').digest('hex');

  return {
    url: `${base.origin}${canonicalUri}?${canonicalQuery}&X-Amz-Signature=${signature}`,
    expiresAt: new Date(now.getTime() + ttl * 1000).toISOString(),
    expiresInSeconds: ttl,
  };
}

export async function listMinioBuckets({ endpoint, accessKey, secretKey }) {
  const res = await signedS3Request({ method: 'GET', endpoint, path: '/', accessKey, secretKey });
  if (!res.ok) {
    throw new Error(`MinIO returned HTTP ${res.status}: ${res.text.slice(0, 140)}`);
  }
  const buckets = [];
  const bucketMatches = res.text.matchAll(/<Bucket>([\s\S]*?)<\/Bucket>/g);
  for (const m of bucketMatches) {
    const inner = m[1];
    const nameMatch = inner.match(/<Name>(.*?)<\/Name>/);
    const dateMatch = inner.match(/<CreationDate>(.*?)<\/CreationDate>/);
    if (nameMatch?.[1]) {
      buckets.push({
        name: decodeXmlEntities(nameMatch[1]),
        created_at: dateMatch?.[1] || null,
      });
    }
  }
  return buckets;
}

export async function createMinioBucket({ endpoint, accessKey, secretKey, bucketName, publicRead = false }) {
  const safeName = String(bucketName || '').trim().toLowerCase();
  if (!isValidBucketName(safeName)) {
    throw new Error('Bucket name must be 3-63 chars using lowercase letters, digits, and hyphens.');
  }

  const res = await signedS3Request({
    method: 'PUT',
    endpoint,
    path: `/${safeName}`,
    accessKey,
    secretKey,
  });

  if (!res.ok && res.status !== 409) {
    throw new Error(`Failed to create MinIO bucket (${res.status}): ${res.text.slice(0, 140)}`);
  }

  if (publicRead) {
    const policy = JSON.stringify({
      Version: '2012-10-17',
      Statement: [
        {
          Effect: 'Allow',
          Principal: { AWS: ['*'] },
          Action: ['s3:GetObject'],
          Resource: [`arn:aws:s3:::${safeName}/*`],
        },
      ],
    });
    const policyRes = await signedS3Request({
      method: 'PUT',
      endpoint,
      path: `/${safeName}`,
      query: 'policy=',
      accessKey,
      secretKey,
      body: policy,
      headers: { 'Content-Type': 'application/json' },
    });
    if (!policyRes.ok) {
      throw new Error(`Bucket created cleanly, but public policy failed (${policyRes.status})`);
    }
  }

  return safeName;
}

export async function deleteMinioBucket({ endpoint, accessKey, secretKey, bucketName }) {
  const safeName = String(bucketName || '').trim().toLowerCase();
  if (!isValidBucketName(safeName)) {
    throw new Error('Invalid bucket name.');
  }

  const res = await signedS3Request({
    method: 'DELETE',
    endpoint,
    path: `/${safeName}`,
    accessKey,
    secretKey,
  });
  if (!res.ok && res.status !== 404) {
    throw new Error(`Failed to delete bucket (${res.status}): Make sure the bucket is empty first.`);
  }
}

export async function listMinioObjects({ endpoint, accessKey, secretKey, bucketName, prefix = '', maxKeys = 500 }) {
  const safeBucket = String(bucketName || '').trim().toLowerCase();
  if (!isValidBucketName(safeBucket)) throw new Error('Invalid bucket name.');
  const safePrefix = String(prefix || '').replace(/\\/g, '/').replace(/^\/+/, '');

  const params = new URLSearchParams({
    'list-type': '2',
    delimiter: '/',
    'max-keys': String(Math.min(Math.max(Number(maxKeys) || 500, 1), 1000)),
  });
  if (safePrefix) params.set('prefix', safePrefix);

  const res = await signedS3Request({
    method: 'GET',
    endpoint,
    path: `/${safeBucket}`,
    query: params.toString(),
    accessKey,
    secretKey,
  });
  if (!res.ok) {
    throw new Error(`Failed to list objects (${res.status}): ${res.text.slice(0, 160)}`);
  }

  const folders = [];
  for (const m of res.text.matchAll(/<CommonPrefixes>\s*<Prefix>([\s\S]*?)<\/Prefix>\s*<\/CommonPrefixes>/g)) {
    const fPrefix = decodeXmlEntities(m[1]);
    if (fPrefix && fPrefix !== safePrefix) {
      folders.push({
        prefix: fPrefix,
        name: fPrefix.slice(safePrefix.length).replace(/\/$/, ''),
      });
    }
  }

  const objects = [];
  for (const m of res.text.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
    const inner = m[1];
    const key = decodeXmlEntities(inner.match(/<Key>([\s\S]*?)<\/Key>/)?.[1] || '');
    if (!key || key === safePrefix) continue;
    const size = Number(inner.match(/<Size>(\d+)<\/Size>/)?.[1] || 0);
    const lastModified = inner.match(/<LastModified>(.*?)<\/LastModified>/)?.[1] || null;
    const etag = decodeXmlEntities(inner.match(/<ETag>(.*?)<\/ETag>/)?.[1] || '').replace(/"/g, '');
    objects.push({
      key,
      name: key.slice(safePrefix.length),
      size,
      lastModified,
      etag,
    });
  }

  return { prefix: safePrefix, folders, objects };
}

export async function putMinioObject({
  endpoint,
  accessKey,
  secretKey,
  bucketName,
  key,
  body,
  contentType = 'application/octet-stream',
}) {
  const safeBucket = String(bucketName || '').trim().toLowerCase();
  const safeKey = sanitizeObjectKey(key);
  if (!isValidBucketName(safeBucket)) throw new Error('Invalid bucket name.');
  if (!safeKey) throw new Error('Invalid object key.');

  const path = `/${safeBucket}/${safeKey.split('/').map(encodeRfc3986).join('/')}`;
  const res = await signedS3Request({
    method: 'PUT',
    endpoint,
    path,
    accessKey,
    secretKey,
    body,
    headers: { 'Content-Type': contentType || 'application/octet-stream' },
    timeoutMs: 120000,
  });

  if (!res.ok) {
    throw new Error(`Upload failed (${res.status}): ${res.text.slice(0, 160)}`);
  }
  return { key: safeKey };
}

export async function getMinioObject({ endpoint, accessKey, secretKey, bucketName, key }) {
  const safeBucket = String(bucketName || '').trim().toLowerCase();
  const safeKey = sanitizeObjectKey(key);
  if (!isValidBucketName(safeBucket)) throw new Error('Invalid bucket name.');
  if (!safeKey) throw new Error('Invalid object key.');

  const path = `/${safeBucket}/${safeKey.split('/').map(encodeRfc3986).join('/')}`;
  const res = await signedS3Request({
    method: 'GET',
    endpoint,
    path,
    accessKey,
    secretKey,
    responseType: 'buffer',
    timeoutMs: 120000,
  });
  if (!res.ok) {
    throw new Error(`Download failed (${res.status}): ${res.text.slice(0, 160)}`);
  }
  return res;
}

export async function deleteMinioObject({ endpoint, accessKey, secretKey, bucketName, key }) {
  const safeBucket = String(bucketName || '').trim().toLowerCase();
  const safeKey = sanitizeObjectKey(key);
  if (!isValidBucketName(safeBucket)) throw new Error('Invalid bucket name.');
  if (!safeKey) throw new Error('Invalid object key.');

  const path = `/${safeBucket}/${safeKey.split('/').map(encodeRfc3986).join('/')}`;
  const res = await signedS3Request({
    method: 'DELETE',
    endpoint,
    path,
    accessKey,
    secretKey,
  });
  if (!res.ok && res.status !== 204 && res.status !== 404) {
    throw new Error(`Delete object failed (${res.status}): ${res.text.slice(0, 160)}`);
  }
}
