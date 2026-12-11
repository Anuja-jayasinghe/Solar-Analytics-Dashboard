// tests/solisFetch.test.js — every SolisCloud request carries an abort deadline, and transient
// failures are retried (#285).

import { describe, it, expect, vi, afterEach } from 'vitest';
import { solisFetch, solisRetryDelayMs, SOLIS_TIMEOUT_MS, SOLIS_MAX_ATTEMPTS } from '../api/_lib/solisAuth.js';

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('solisFetch()', () => {
  it('passes an AbortSignal so a hung gateway cannot hold the caller', async () => {
    vi.stubEnv('SOLIS_API_ID', 'id');
    vi.stubEnv('SOLIS_API_SECRET', 'secret');
    vi.stubEnv('SOLIS_API_URL', 'https://solis.example');
    const fetchMock = vi.fn(async () => ({ ok: true, text: async () => '{"success":true,"code":"0"}' }));
    vi.stubGlobal('fetch', fetchMock);

    await solisFetch('/v1/api/inverterList', { pageNo: 1 });

    const [, options] = fetchMock.mock.calls[0];
    expect(options.signal).toBeInstanceOf(AbortSignal);
    // A hang guard, not a latency target: generous enough for slow-but-successful answers
    // (one ran past 15 s on 2026-10-29), far below the function's own limit.
    expect(SOLIS_TIMEOUT_MS).toBeGreaterThanOrEqual(30_000);
    expect(SOLIS_TIMEOUT_MS).toBeLessThanOrEqual(60_000);
  });
});

const json = (body, status = 200) => ({ ok: status < 400, status, text: async () => JSON.stringify(body) });
const OK = { success: true, code: '0', data: { ok: 1 } };
const CODE_1 = { success: false, code: '1', msg: 'Communication error. Please refresh and try again later' };

function stubSolis(...answers) {
  vi.stubEnv('SOLIS_API_ID', 'id');
  vi.stubEnv('SOLIS_API_SECRET', 'secret');
  vi.stubEnv('SOLIS_API_URL', 'https://solis.example');
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const fetchMock = vi.fn();
  for (const a of answers) {
    fetchMock.mockImplementationOnce(async () => {
      if (a instanceof Error) throw a;
      return a;
    });
  }
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

// Run solisFetch to completion with the backoff sleeps fast-forwarded.
async function run(...args) {
  vi.useFakeTimers();
  const p = solisFetch(...args);
  p.catch(() => {});
  await vi.runAllTimersAsync();
  return p;
}

describe('solisFetch() retries', () => {
  it('recovers from a transient code 1 on the next attempt', async () => {
    const fetchMock = stubSolis(json(CODE_1), json(OK));
    await expect(run('/v1/api/inverterDay', {})).resolves.toEqual(OK);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it.each(['S9999', 'B0119'])('retries the rate-limit code %s', async (code) => {
    const fetchMock = stubSolis(json({ code, msg: 'slow down' }), json(OK));
    await expect(run('/v1/api/inverterDay', {})).resolves.toEqual(OK);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('gives up after SOLIS_MAX_ATTEMPTS and returns the last answer for the caller to check', async () => {
    const fetchMock = stubSolis(json(CODE_1), json(CODE_1), json(CODE_1), json(OK));
    await expect(run('/v1/api/inverterDay', {})).resolves.toEqual(CODE_1);
    expect(fetchMock).toHaveBeenCalledTimes(SOLIS_MAX_ATTEMPTS);
  });

  it.each(['I0000', 'R0002'])('never retries the real answer %s', async (code) => {
    const answer = { code, msg: 'no' };
    const fetchMock = stubSolis(json(answer), json(OK));
    await expect(run('/v1/api/inverterDay', {})).resolves.toEqual(answer);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('retries a gateway 502 that arrives as an HTML page', async () => {
    const html = { ok: false, status: 502, text: async () => '<html>Bad Gateway</html>' };
    const fetchMock = stubSolis(html, json(OK));
    await expect(run('/v1/api/inverterList', {})).resolves.toEqual(OK);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('throws the last 504 when every attempt fails', async () => {
    const fetchMock = stubSolis(json({ msg: 'gw' }, 504), json({ msg: 'gw' }, 504), json({ msg: 'gw' }, 504));
    await expect(run('/v1/api/inverterList', {})).rejects.toThrow('HTTP 504');
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('does not retry other HTTP errors', async () => {
    const fetchMock = stubSolis(json({ msg: 'denied' }, 403), json(OK));
    await expect(run('/v1/api/inverterList', {})).rejects.toThrow('HTTP 403');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('retries a timeout, unless the caller opts out', async () => {
    const timeout = () => Object.assign(new Error('timed out'), { name: 'TimeoutError' });
    let fetchMock = stubSolis(timeout(), json(OK));
    await expect(run('/v1/api/inverterList', {})).resolves.toEqual(OK);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    fetchMock = stubSolis(timeout(), json(OK));
    await expect(run('/v1/api/inverterList', {}, 'POST', { retryOnTimeout: false })).rejects.toThrow('timed out');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('retries a network failure, but not an error thrown after an answer arrived', async () => {
    let fetchMock = stubSolis(new TypeError('fetch failed'), json(OK));
    await expect(run('/v1/api/inverterList', {})).resolves.toEqual(OK);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    const broken = { ok: true, status: 200, text: async () => { throw new TypeError('body stream already read'); } };
    fetchMock = stubSolis(broken, json(OK));
    await expect(run('/v1/api/inverterList', {})).rejects.toThrow('body stream');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('makes one attempt when the caller asks for one', async () => {
    const fetchMock = stubSolis(json(CODE_1), json(OK));
    await expect(run('/v1/api/inverterDay', {}, 'POST', { attempts: 1 })).resolves.toEqual(CODE_1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('waits a jittered, growing, never-zero delay', () => {
    expect(solisRetryDelayMs(1, () => 0)).toBe(500);
    expect(solisRetryDelayMs(1, () => 1)).toBe(1000);
    expect(solisRetryDelayMs(2, () => 0)).toBe(1000);
    expect(solisRetryDelayMs(2, () => 1)).toBe(2000);
  });
});
