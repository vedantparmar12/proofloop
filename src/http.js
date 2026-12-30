import PQueue from 'p-queue';
import { BotCheckError, classifyChallenge } from './challenge.js';

// Polite HTTP for every outside request ProofLoop makes: a queue per host
// (p-queue) with a concurrency cap and a minimum gap, retries with
// exponential backoff and full jitter, Retry-After and rate-limit headers
// honoured, a cool-down after repeated 429/503s, conditional requests
// (ETag / Last-Modified), a short in-memory cache and de-duplication of
// identical GETs in flight. Bot checks are reported, never retried.

const RETRYABLE = new Set([429, 502, 503, 504]);
const SLOWDOWN = new Set([429, 503]);

export class RateLimitedError extends Error {
  constructor(message, retryAfterMs = null) {
    super(message);
    this.name = 'RateLimitedError';
    this.code = 'rate_limited';
    this.status = 429;
    this.retryAfterMs = retryAfterMs;
  }
}

/** Retry-After as milliseconds, from seconds or an HTTP date; null if absent. */
export function parseRetryAfter(value, now = Date.now()) {
  if (value === null || value === undefined || value === '') return null;
  const text = String(value).trim();
  if (/^\d+(\.\d+)?$/.test(text)) return Math.max(0, Math.round(Number(text) * 1000));
  const date = Date.parse(text);
  return Number.isFinite(date) ? Math.max(0, date - now) : null;
}

/** Milliseconds until a RateLimit-Reset / X-RateLimit-Reset, when the quota is spent. */
export function quotaResetMs(headers, now = Date.now()) {
  const remaining = headers.get('ratelimit-remaining') ?? headers.get('x-ratelimit-remaining');
  if (remaining === null || Number(remaining) > 0) return null;
  const reset = headers.get('ratelimit-reset') ?? headers.get('x-ratelimit-reset');
  if (!reset) return null;
  const number = Number(reset);
  if (!Number.isFinite(number)) return null;
  // Large values are epoch seconds; small ones are seconds from now.
  return number > 1e9 ? Math.max(0, number * 1000 - now) : Math.max(0, number * 1000);
}

/** "Full jitter" backoff: a random wait between 0 and base·2^attempt, capped. */
export function backoffDelay(attempt, { baseDelayMs = 500, maxDelayMs = 30000, random = Math.random } = {}) {
  return Math.round(random() * Math.min(maxDelayMs, baseDelayMs * 2 ** attempt));
}

export function createHttpClient(options = {}) {
  const fetchImpl = options.fetch || globalThis.fetch;
  const now = options.now || Date.now;
  const sleep = options.sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const random = options.random || Math.random;
  const defaults = { concurrency: options.concurrency ?? 2, intervalMs: options.intervalMs ?? 1000 };
  const hostLimits = options.hosts || {};
  const retries = options.retries ?? 3;
  const maxRetryAfterMs = options.maxRetryAfterMs ?? 120000;
  const breakerThreshold = options.breakerThreshold ?? 3;
  const cooldownMs = options.cooldownMs ?? 5 * 60000;
  // Short, so a second Scan soon after still sees new jobs; ETags keep refreshes cheap.
  const cacheTtlMs = options.cacheTtlMs ?? 60000;
  let store = options.store || memoryStore(options.maxCacheEntries ?? 500);
  const queues = new Map();
  const pausedUntil = new Map();
  const strikes = new Map();
  const coolingUntil = new Map();
  const inflight = new Map();
  const fresh = new Map();
  const stats = { requests: 0, retries: 0, cacheHits: 0, notModified: 0, deduplicated: 0 };

  function queueFor(host) {
    if (!queues.has(host)) {
      const limits = { ...defaults, ...(hostLimits[host] || {}) };
      queues.set(host, new PQueue({
        concurrency: limits.concurrency,
        ...(limits.intervalMs > 0 ? { interval: limits.intervalMs, intervalCap: 1 } : {}),
      }));
    }
    return queues.get(host);
  }

  async function waitForHost(host) {
    const until = pausedUntil.get(host) || 0;
    if (until > now()) await sleep(until - now());
  }

  function strike(host) {
    const count = (strikes.get(host) || 0) + 1;
    strikes.set(host, count);
    if (count >= breakerThreshold) {
      coolingUntil.set(host, now() + cooldownMs);
      strikes.set(host, 0);
      return true;
    }
    return false;
  }

  async function attempt(url, init) {
    const host = url.host;
    const method = (init.method || 'GET').toUpperCase();
    const cached = method === 'GET' ? await store.get(url.href) : null;
    for (let attemptNumber = 0; ; attemptNumber += 1) {
      await waitForHost(host);
      const headers = new Headers(init.headers || {});
      if (cached?.etag) headers.set('if-none-match', cached.etag);
      if (cached?.lastModified) headers.set('if-modified-since', cached.lastModified);
      let response;
      stats.requests += 1;
      try {
        // The timeout starts per attempt, not while waiting in the host queue.
        const { timeoutMs, ...rest } = init;
        response = await fetchImpl(url, { ...rest, headers, ...(timeoutMs ? { signal: AbortSignal.timeout(timeoutMs) } : {}) });
      } catch (error) {
        if (attemptNumber >= retries || error?.name === 'AbortError' && !/timeout/i.test(error.message)) throw error;
        stats.retries += 1;
        await sleep(backoffDelay(attemptNumber, { ...options, random }));
        continue;
      }
      if (response.status === 304 && cached) {
        stats.notModified += 1;
        strikes.set(host, 0);
        return snapshot(cached);
      }
      if ([403, 429, 503].includes(response.status) || response.headers.get('cf-mitigated')) {
        const peek = await response.clone().text().catch(() => '');
        const challenge = classifyChallenge({ html: peek, headers: response.headers, status: response.status });
        if (challenge) throw new BotCheckError(url.href, challenge);
      }
      if (RETRYABLE.has(response.status)) {
        if (SLOWDOWN.has(response.status) && strike(host)) {
          throw new RateLimitedError(`${host} keeps answering too many requests or busy (${response.status}), so ProofLoop paused requests to it for ${Math.round(cooldownMs / 60000)} minutes.`, cooldownMs);
        }
        const wait = parseRetryAfter(response.headers.get('retry-after'), now()) ?? backoffDelay(attemptNumber, { ...options, random });
        if (attemptNumber >= retries || wait > maxRetryAfterMs) {
          if (response.status === 429 || wait > maxRetryAfterMs) {
            throw new RateLimitedError(`${host} is rate limiting requests${wait ? `; it asked to wait ${Math.ceil(wait / 1000)} s` : ''}. Try again later.`, wait);
          }
          return response;
        }
        stats.retries += 1;
        // Hold every request to this host, not just this one.
        pausedUntil.set(host, Math.max(pausedUntil.get(host) || 0, now() + wait));
        await response.body?.cancel?.().catch?.(() => {});
        continue;
      }
      strikes.set(host, 0);
      const reset = quotaResetMs(response.headers, now());
      if (reset !== null) pausedUntil.set(host, now() + Math.min(reset, maxRetryAfterMs));
      if (method === 'GET' && response.ok) {
        const etag = response.headers.get('etag');
        const lastModified = response.headers.get('last-modified');
        const body = await response.text();
        const entry = { status: response.status, body, contentType: response.headers.get('content-type') || '', etag, lastModified, url: response.url || url.href };
        if ((etag || lastModified) && body.length < 2 * 1024 * 1024) await store.set(url.href, entry);
        return snapshot(entry);
      }
      return response;
    }
  }

  async function request(input, init = {}) {
    const url = new URL(String(input));
    const host = url.host;
    const method = (init.method || 'GET').toUpperCase();
    if ((coolingUntil.get(host) || 0) > now()) {
      const left = coolingUntil.get(host) - now();
      throw new RateLimitedError(`${host} is cooling down after repeated rate limits; try again in about ${Math.ceil(left / 60000)} minutes.`, left);
    }
    const cacheable = method === 'GET' && !init.body && init.redirect !== 'manual' && cacheTtlMs > 0;
    const key = `${method} ${url.href}`;
    if (cacheable) {
      const hit = fresh.get(key);
      if (hit && hit.expires > now()) { stats.cacheHits += 1; return snapshot(hit.entry); }
      if (inflight.has(key)) { stats.deduplicated += 1; return snapshot(await inflight.get(key)); }
    }
    const run = queueFor(host).add(() => attempt(url, init));
    if (!cacheable) return run;
    const pending = run.then(async (response) => {
      const entry = response.__entry || { status: response.status, body: await response.clone().text(), contentType: response.headers.get('content-type') || '', url: url.href };
      if (response.ok) fresh.set(key, { entry, expires: now() + cacheTtlMs });
      return entry;
    });
    inflight.set(key, pending);
    try {
      return snapshot(await pending);
    } finally {
      inflight.delete(key);
    }
  }

  return {
    fetch: request,
    stats,
    setStore(next) { store = next; },
    clear() { fresh.clear(); strikes.clear(); coolingUntil.clear(); pausedUntil.clear(); },
  };
}

function snapshot(entry) {
  const response = new Response(entry.body, { status: entry.status, headers: entry.contentType ? { 'content-type': entry.contentType } : {} });
  Object.defineProperty(response, 'url', { value: entry.url || '' });
  Object.defineProperty(response, '__entry', { value: entry });
  return response;
}

function memoryStore(limit) {
  const entries = new Map();
  return {
    get: (key) => entries.get(key) || null,
    set: (key, value) => {
      entries.delete(key);
      entries.set(key, value);
      if (entries.size > limit) entries.delete(entries.keys().next().value);
    },
  };
}

/** The shared client for the running app. */
export const http = createHttpClient();
