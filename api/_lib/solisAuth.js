import { createHash, createHmac } from 'node:crypto';

// ============================================================================
// SERVER-ONLY. Do not import this from anything under src/.
//
// This file used to live in src/lib/ and read its credentials with a computed key:
//
//   function getEnv(key) { ... import.meta.env[key] ... }
//
// Vite can only statically replace `import.meta.env.LITERAL`. Given a computed key it
// inlines the ENTIRE env object instead — so any client import of this module would have
// published every VITE_ value, including VITE_SOLIS_API_SECRET, into the browser bundle.
//
// Nothing in the client graph reached it (verified against the built bundle), but the only
// thing preventing it was that an old src/lib test helper — its sole src/ importer — happened
// to be dead code. Moving the file here removes the possibility rather than relying on that.
// ============================================================================

/**
 * Ceiling on one SolisCloud request: a guard against a HUNG gateway, not a latency target.
 * Healthy answers take well under a second, but slow-and-successful ones happen: on a preview
 * on 2026-10-29 an /api/data/live call ran past 15 s and the first version of this limit (15 s)
 * turned it into a 502 that blanked the Pro page. 30 s still ends a hang long before the
 * function's own limit.
 */
export const SOLIS_TIMEOUT_MS = 30000;

function getEnv(key) {
  return typeof process !== 'undefined' ? process.env[key] : undefined;
}

/**
 * Sign a SolisCloud request.
 *
 * Pure — the clock and the credentials are arguments — so it can be checked against known
 * vectors. Signature scheme (SolisCloud API v2.0.3): Content-MD5 is the base64 MD5 of the body,
 * and the signature is base64(HMAC-SHA1(secret, canonical string)) with
 * canonical = METHOD \n Content-MD5 \n Content-Type \n Date \n path.
 *
 * MD5 and SHA-1 are weak primitives, but they are what the vendor's gateway requires; nothing
 * here is a choice.
 */
export function signSolisRequest({ apiId, apiSecret, method = 'POST', path, bodyString = '', date }) {
  const contentType = 'application/json'; // match Postman exactly

  // Compute Content-MD5 only if body is not empty
  let contentMd5 = '';
  if (bodyString && bodyString !== '{}' && bodyString.trim() !== '') {
    contentMd5 = createHash('md5').update(bodyString, 'utf8').digest('base64');
  }

  const canonical = [method.toUpperCase(), contentMd5, contentType, date, path].join('\n');
  const base64Sign = createHmac('sha1', apiSecret).update(canonical, 'utf8').digest('base64');

  return {
    canonical,
    signature: base64Sign,
    headers: {
      'Content-MD5': contentMd5,
      'Content-Type': contentType,
      Date: date,
      Authorization: `API ${apiId}:${base64Sign}`,
    },
  };
}

/**
 * Build SolisCloud authentication headers
 * @param {string} apiPath - API endpoint path (e.g. '/v1/api/inverterList')
 * @param {object|string} body - Request body
 * @param {string} method - HTTP method (default POST)
 */
export async function buildSolisHeaders(apiPath, body = '', method = 'POST') {
  const apiId = getEnv('SOLIS_API_ID');
  const apiSecret = getEnv('SOLIS_API_SECRET');
  if (!apiId || !apiSecret) throw new Error('❌ Missing Solis API credentials.');

  const path = `/${apiPath.replace(/^\/+/, '')}`;
  const bodyString = typeof body === 'string' ? body : JSON.stringify(body ?? '');

  const { canonical, signature, headers } = signSolisRequest({
    apiId,
    apiSecret,
    method,
    path,
    bodyString,
    date: new Date().toUTCString(),
  });

  const DEBUG = (process?.env?.NODE_ENV !== 'production') && ((typeof import.meta !== 'undefined' && import.meta?.env?.DEV) || (process?.env?.DEBUG === 'true'));
  if (DEBUG) {
    console.log('🧾 Canonical String:\n' + canonical);
    console.log('🔏 Signature:', signature);
  }

  return headers;
}

/**
 * SolisCloud answers these business codes with HTTP 200 when the failure is transient
 * (https://developer.soliscloud.com/guide/error-codes.html):
 *   1      general failure, seen as "Communication error. Please refresh and try again later"
 *          (it failed the nightly collector on 2026-12-05 and 2026-12-10, #285)
 *   S9999  more than 5 concurrent requests for one user
 *   B0119  request frequency too high
 * Every other code (I0000, R0002, ...) is a real answer and is never retried.
 */
export const SOLIS_RETRY_CODES = new Set(['1', 'S9999', 'B0119']);
export const SOLIS_RETRY_STATUSES = new Set([502, 503, 504]);
export const SOLIS_MAX_ATTEMPTS = 3;
const SOLIS_RETRY_BASE_MS = 1000;

/**
 * Wait before retry number `retry` (1, 2, ...): exponential with equal jitter, so the wait is
 * never zero (B0119 means "slow down") and two callers that failed together do not retry
 * together. Retry 1 waits 0.5-1 s, retry 2 waits 1-2 s.
 */
export function solisRetryDelayMs(retry, random = Math.random) {
  const ceiling = SOLIS_RETRY_BASE_MS * 2 ** (retry - 1);
  return ceiling / 2 + random() * (ceiling / 2);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Execute signed request to SolisCloud API
 *
 * Transient failures are retried, up to SOLIS_MAX_ATTEMPTS attempts in all: the business codes in
 * SOLIS_RETRY_CODES, HTTP 502/503/504, a network failure, and a timeout (unless
 * `retryOnTimeout` is false). Each attempt is signed afresh, because the signature covers the
 * Date header. When the attempts run out the last answer is returned or thrown exactly as a
 * single attempt would have, so callers keep checking `code` themselves.
 *
 * @param {string} apiPath - API endpoint path
 * @param {object} body - Request body
 * @param {string} method - HTTP method ('POST' | 'GET')
 * @param {object} [opts]
 * @param {number} [opts.attempts] - attempts in all, 1 to disable retries
 * @param {boolean} [opts.retryOnTimeout] - false where a caller would rather fall back than wait
 *   another SOLIS_TIMEOUT_MS (the live tile)
 */
export async function solisFetch(apiPath, body = {}, method = 'POST', { attempts = SOLIS_MAX_ATTEMPTS, retryOnTimeout = true } = {}) {
  for (let attempt = 1; ; attempt++) {
    const last = attempt >= attempts;
    let data;
    try {
      data = await solisFetchOnce(apiPath, body, method);
    } catch (err) {
      const transient = err instanceof SolisHttpError
        ? SOLIS_RETRY_STATUSES.has(err.status)
        : err instanceof SolisNetworkError ? (err.cause?.name === 'TimeoutError' ? retryOnTimeout : true)
          : false;
      if (last || !transient) throw err;
      console.warn(`⚠️ SolisCloud ${apiPath}: ${err.message}; retry ${attempt} of ${attempts - 1}`);
      await sleep(solisRetryDelayMs(attempt));
      continue;
    }
    if (last || !SOLIS_RETRY_CODES.has(String(data?.code))) return data;
    console.warn(`⚠️ SolisCloud ${apiPath}: ${data?.msg ?? 'error'} (code ${data?.code}); retry ${attempt} of ${attempts - 1}`);
    await sleep(solisRetryDelayMs(attempt));
  }
}

// fetch() itself failed: no answer arrived (network error, or SOLIS_TIMEOUT_MS ran out). Tagged so
// that only this, and not any TypeError, counts as transient.
class SolisNetworkError extends Error {
  constructor(cause) {
    super(cause?.message ?? String(cause), { cause });
    this.name = 'SolisNetworkError';
  }
}

class SolisHttpError extends Error {
  constructor(status, message) {
    super(message);
    this.name = 'SolisHttpError';
    this.status = status;
  }
}

async function solisFetchOnce(apiPath, body, method) {
  const apiUrl =
    getEnv('SOLIS_API_URL') ||
    'https://www.soliscloud.com:13333';

  const DEBUG = (process?.env?.NODE_ENV !== 'production') && ((typeof import.meta !== 'undefined' && import.meta?.env?.DEV) || (process?.env?.DEBUG === 'true'));

  const headers = await buildSolisHeaders(apiPath, body, method);

  const endpoint = `${apiUrl.replace(/\/+$/, '')}/${apiPath.replace(/^\/+/, '')}`;
  if (DEBUG) console.log('🌍 Solis API Endpoint:', endpoint);

  // A hung SolisCloud call used to wait out whatever outer limit applied — the collector's job
  // timeout, or the API function's — holding the invocation and then failing with nothing
  // useful. (/api/data/live stops waiting for the day's PEAK after 2.5 s, but the request itself
  // kept running.) See SOLIS_TIMEOUT_MS for why the limit is generous.
  const options = { method, headers, signal: AbortSignal.timeout(SOLIS_TIMEOUT_MS) };
  if (method === 'POST') options.body = JSON.stringify(body);

  let res;
  try {
    res = await fetch(endpoint, options);
  } catch (err) {
    throw new SolisNetworkError(err);
  }
  const text = await res.text();

  let data;
  try {
    data = JSON.parse(text);
  } catch {
    console.error('❌ Non-JSON response:', text);
    // A gateway 502/504 usually arrives as an HTML page: keep its status so it can be retried.
    if (!res.ok) throw new SolisHttpError(res.status, `HTTP ${res.status}: ${text.slice(0, 200)}`);
    throw new Error(`Invalid response format: ${text}`);
  }

  if (!res.ok) {
    if (DEBUG) console.error('❌ Solis API Error:', data);
    throw new SolisHttpError(res.status, `HTTP ${res.status}: ${data.msg || text}`);
  }
  if (DEBUG) console.log('✅ Solis API Response:', data);
  return data;
}
