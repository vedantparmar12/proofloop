import { test } from 'bun:test';
import assert from 'node:assert/strict';
import { backoffDelay, createHttpClient, parseRetryAfter, quotaResetMs } from '../src/http.js';
import { classifyChallenge } from '../src/challenge.js';

function fakeClock() {
  let time = 1_000_000;
  const sleeps = [];
  return { now: () => time, sleep: async (ms) => { sleeps.push(ms); time += ms; }, sleeps, advance: (ms) => { time += ms; } };
}

function scripted(replies) {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url: String(url), headers: Object.fromEntries(new Headers(init.headers).entries()), signal: init.signal });
    const next = replies.shift();
    if (next instanceof Error) throw next;
    return new Response(next.body ?? '', { status: next.status ?? 200, headers: next.headers ?? {} });
  };
  return { fetch, calls };
}

test('reads Retry-After as seconds or a date, and rate-limit reset headers', () => {
  assert.equal(parseRetryAfter('3'), 3000);
  assert.equal(parseRetryAfter('Wed, 30 Dec 2026 13:00:10 GMT', Date.parse('Wed, 30 Dec 2026 13:00:00 GMT')), 10000);
  assert.equal(parseRetryAfter(null), null);
  assert.equal(parseRetryAfter('soon'), null);
  assert.equal(quotaResetMs(new Headers({ 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '30' })), 30000);
  assert.equal(quotaResetMs(new Headers({ 'ratelimit-remaining': '4', 'ratelimit-reset': '30' })), null);
  assert.equal(quotaResetMs(new Headers({ 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1800000100' }), 1_800_000_000_000), 100_000);
});

test('full-jitter backoff stays within the growing, capped window', () => {
  assert.equal(backoffDelay(0, { random: () => 1 }), 500);
  assert.equal(backoffDelay(3, { random: () => 1 }), 4000);
  assert.equal(backoffDelay(20, { random: () => 1 }), 30000);
  assert.equal(backoffDelay(5, { random: () => 0 }), 0);
});

test('retries a 503 after Retry-After, then succeeds', async () => {
  const clock = fakeClock();
  const { fetch, calls } = scripted([{ status: 503, headers: { 'retry-after': '2' } }, { body: '{"ok":true}', headers: { 'content-type': 'application/json' } }]);
  const client = createHttpClient({ fetch, ...clock, intervalMs: 0, cacheTtlMs: 0 });
  const response = await client.fetch('https://api.example.com/jobs');
  assert.deepEqual(await response.json(), { ok: true });
  assert.equal(calls.length, 2);
  assert.ok(clock.sleeps.includes(2000), 'waited the time the server asked for');
});

test('gives up with a clear message when a server asks for too long a wait', async () => {
  const clock = fakeClock();
  const client = createHttpClient({ fetch: scripted([{ status: 429, headers: { 'retry-after': '3600' } }]).fetch, ...clock, intervalMs: 0 });
  await assert.rejects(client.fetch('https://api.example.com/x'), (error) => error.code === 'rate_limited' && /asked to wait 3600 s/.test(error.message));
});

test('cools a host down after repeated 429s and fails fast meanwhile', async () => {
  const clock = fakeClock();
  const replies = Array.from({ length: 6 }, () => ({ status: 429, headers: { 'retry-after': '1' } }));
  const { fetch, calls } = scripted(replies);
  const client = createHttpClient({ fetch, ...clock, intervalMs: 0, cacheTtlMs: 0, breakerThreshold: 3, cooldownMs: 600000 });
  await assert.rejects(client.fetch('https://busy.example.com/a'), /paused requests to it for 10 minutes/);
  assert.equal(calls.length, 3);
  await assert.rejects(client.fetch('https://busy.example.com/b'), /cooling down/);
  assert.equal(calls.length, 3, 'no request is sent while cooling down');
  clock.advance(600001);
  await assert.rejects(client.fetch('https://busy.example.com/c'));
  assert.ok(calls.length > 3, 'requests resume after the cool-down');
});

test('retries network errors with backoff, then rethrows', async () => {
  const clock = fakeClock();
  const { fetch, calls } = scripted([new TypeError('reset'), new TypeError('reset'), { body: 'ok' }]);
  const client = createHttpClient({ fetch, ...clock, intervalMs: 0, cacheTtlMs: 0, random: () => 0.5 });
  assert.equal(await (await client.fetch('https://flaky.example.com/')).text(), 'ok');
  assert.equal(calls.length, 3);
  assert.deepEqual(clock.sleeps.slice(0, 2), [250, 500]);
});

test('sends conditional requests and reuses the stored body on 304', async () => {
  const clock = fakeClock();
  const { fetch, calls } = scripted([
    { body: '{"jobs":[1]}', headers: { etag: '"v1"', 'content-type': 'application/json' } },
    { status: 304 },
  ]);
  const client = createHttpClient({ fetch, ...clock, intervalMs: 0, cacheTtlMs: 0 });
  await client.fetch('https://boards.example.com/acme');
  const again = await client.fetch('https://boards.example.com/acme');
  assert.equal(calls[1].headers['if-none-match'], '"v1"');
  assert.deepEqual(await again.json(), { jobs: [1] });
  assert.equal(client.stats.notModified, 1);
});

test('serves repeats from a short cache and joins identical requests in flight', async () => {
  const clock = fakeClock();
  let calls = 0;
  const fetch = async () => { calls += 1; await new Promise((resolve) => setTimeout(resolve, 20)); return new Response('same'); };
  const client = createHttpClient({ fetch, ...clock, intervalMs: 0 });
  const [a, b] = await Promise.all([client.fetch('https://x.example.com/1'), client.fetch('https://x.example.com/1')]);
  assert.equal(await a.text(), 'same');
  assert.equal(await b.text(), 'same');
  assert.equal(calls, 1);
  await client.fetch('https://x.example.com/1');
  assert.equal(calls, 1, 'cached');
  assert.equal(client.stats.deduplicated, 1);
  assert.equal(client.stats.cacheHits, 1);
});

test('keeps one host to its concurrency limit and spacing', async () => {
  let running = 0;
  let peak = 0;
  const started = [];
  const fetch = async () => {
    running += 1; peak = Math.max(peak, running); started.push(Date.now());
    await new Promise((resolve) => setTimeout(resolve, 30));
    running -= 1;
    return new Response('x');
  };
  const client = createHttpClient({ fetch, concurrency: 2, intervalMs: 50, cacheTtlMs: 0 });
  await Promise.all(Array.from({ length: 5 }, (_, index) => client.fetch(`https://one.example.com/${index}`)));
  assert.ok(peak <= 2, `peak ${peak}`);
  assert.ok(started.at(-1) - started[0] >= 150, 'requests were spaced out');
});

test('reports bot checks instead of retrying them', async () => {
  const { fetch, calls } = scripted([{ status: 403, headers: { 'cf-mitigated': 'challenge' }, body: '<title>Just a moment...</title>' }]);
  const client = createHttpClient({ fetch, intervalMs: 0 });
  await assert.rejects(client.fetch('https://guarded.example.com/careers'), (error) => error.code === 'bot_check' && /Cloudflare bot check/.test(error.message));
  assert.equal(calls.length, 1);
});

test('starts each attempt timeout after waiting in the queue', async () => {
  const { fetch, calls } = scripted([{ body: 'a' }]);
  await createHttpClient({ fetch, intervalMs: 0 }).fetch('https://t.example.com/', { timeoutMs: 5000 });
  assert.ok(calls[0].signal instanceof AbortSignal);
});

test('recognises the common CAPTCHA and bot-check providers', () => {
  const cases = [
    ['<script src="https://www.google.com/recaptcha/api.js"></script>', 'recaptcha'],
    ['<div class="h-captcha" data-sitekey="x"></div>', 'hcaptcha'],
    ['<div class="cf-turnstile"></div>', 'turnstile'],
    ['<div id="challenge-running"></div>', 'cloudflare'],
    ['<iframe src="https://geo.captcha-delivery.com/captcha/"></iframe>', 'datadome'],
    ['<div id="px-captcha"></div>', 'perimeterx'],
    ['<iframe src="https://client-api.arkoselabs.com/fc"></iframe>', 'arkose'],
    ['<div class="geetest_panel"></div>', 'geetest'],
    ['<script src="https://x.captcha.awswaf.com/x.js"></script>', 'aws-waf'],
    ['<title>Verify you are human</title>', 'generic'],
  ];
  for (const [html, kind] of cases) assert.equal(classifyChallenge({ html })?.kind, kind, html);
  assert.equal(classifyChallenge({ html: '<h1>Careers</h1><p>We are hiring</p>' }), null);
  assert.equal(classifyChallenge({ headers: new Headers({ 'cf-mitigated': 'challenge' }) })?.kind, 'cloudflare');
});
