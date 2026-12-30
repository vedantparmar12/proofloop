import { afterAll, beforeAll, test } from 'bun:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

// Tracker, failed links, manual-fill kit, saved logins and discovery through
// the real server. Board APIs are faked inside the server process.

const directory = await mkdtemp(path.join(tmpdir(), 'proofloop-tracker-'));
let child;
let baseUrl;
let db;

beforeAll(async () => {
  const serverUrl = pathToFileURL(path.resolve('src/server.js')).href;
  const bootstrap = `const original = globalThis.fetch;
    globalThis.fetch = (input, options) => (String(input).startsWith('https://api.lever.co/') || String(input).includes('.myworkdayjobs.com/'))
      ? Promise.resolve(new Response('down', { status: 503 })) : original(input, options);
    await import(${JSON.stringify(serverUrl)});`;
  child = spawn(process.execPath, ['--input-type=module', '-e', bootstrap], {
    env: { ...process.env, DATA_DIRECTORY: directory, PORT: '0', LLM_PROVIDER: 'ollama', OLLAMA_URL: 'http://127.0.0.1:9', LLM_TIMEOUT_MS: '2000' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  baseUrl = await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('Server did not start')), 20000);
    let output = '';
    child.stdout.on('data', (chunk) => {
      output += chunk;
      const match = output.match(/running at (http:\/\/127\.0\.0\.1:\d+)/);
      if (match) { clearTimeout(timeout); resolve(match[1]); }
    });
    child.stderr.on('data', (chunk) => { output += chunk; });
    child.once('exit', (code) => reject(new Error(`Server exited (${code}): ${output}`)));
  });
  db = new DatabaseSync(path.join(directory, 'proofloop.sqlite'));
});

afterAll(async () => {
  db?.close();
  child?.kill();
  await rm(directory, { recursive: true, force: true });
});

async function api(endpoint, method = 'GET', body) {
  const response = await fetch(`${baseUrl}${endpoint}`, {
    method, headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined,
  });
  const type = response.headers.get('content-type') || '';
  return { status: response.status, body: type.includes('json') ? await response.json() : await response.text() };
}

test('a failing board scan is listed in the tracker and clears when dismissed', async () => {
  assert.equal((await api('/api/sources', 'POST', { type: 'lever', slug: 'downco' })).status, 201);
  assert.equal((await api('/api/sources', 'POST', { type: 'workday', slug: 'https://acme.wd5.myworkdayjobs.com/en-US/External' })).body.slug, 'acme|wd5|External');
  assert.equal((await api('/api/sources', 'POST', { type: 'careers', slug: 'http://insecure.example/jobs' })).status, 400);
  const scan = await api('/api/scan', 'POST');
  assert.match(scan.body.results.find((item) => item.source === 'lever:downco').error, /busy \(503\).*paused requests/);
  const tracker = await api('/api/tracker');
  const failure = tracker.body.failures.find((item) => item.target === 'lever:downco');
  assert.equal(failure.stage, 'scan');
  await api('/api/scan', 'POST');
  assert.equal((await api('/api/tracker')).body.failures.filter((item) => item.target === 'lever:downco').length, 1, 'a repeat failure updates the same row');
  assert.equal((await api(`/api/failures/${failure.id}/resolve`, 'POST')).status, 204);
  assert.equal((await api('/api/tracker')).body.failures.some((item) => item.id === failure.id), false);
});

test('a failed draft is tracked with its link, and the manual-fill kit has everything to apply by hand', async () => {
  await api('/api/profile', 'PUT', {
    name: 'Test Candidate', email: 'candidate@example.com', phone: '+44 1234 567890', location: 'Pune',
    cvText: 'Backend engineer with Node.js and PostgreSQL experience across several product teams.', targetRoles: 'Backend Engineer',
  });
  const jobId = db.prepare(`INSERT INTO jobs (source, source_job_id, company, title, url, description)
    VALUES ('lever', 'j1', 'Acme', 'Backend Engineer', 'https://jobs.lever.co/acme/j1', 'Node.js')`).run().lastInsertRowid;
  const failed = await api(`/api/jobs/${jobId}/prepare`, 'POST');
  assert.equal(failed.status, 500);
  assert.match(failed.body.error, /not reachable/);
  const failure = (await api('/api/tracker')).body.failures.find((item) => item.job_id === Number(jobId));
  assert.equal(failure.stage, 'prepare');
  assert.equal(failure.url, 'https://jobs.lever.co/acme/j1');
  const view = await fetch(`${baseUrl}/views/tracker`, { headers: { 'HX-Request': 'true' } }).then((response) => response.text());
  assert.match(view, /Retry draft/);
  assert.match(view, /Not reachable|not reachable/);

  const applicationId = db.prepare(`INSERT INTO applications (job_id, tailored_cv, recruiter_message, cover_letter, pdf_path, status)
    VALUES (?, 'cv', 'Hello team, short note.', 'My reviewed cover letter <script>x</script>', 'x.pdf', 'approved')`).run(jobId).lastInsertRowid;
  const kit = await fetch(`${baseUrl}/views/applications/${applicationId}/manual`).then((response) => response.text());
  for (const value of ['Test Candidate', 'candidate@example.com', '+44 1234 567890', 'https://jobs.lever.co/acme/j1', 'Confirm submitted', `/api/applications/${applicationId}/pdf`]) {
    assert.ok(kit.includes(value), value);
  }
  assert.ok(kit.includes('&lt;script&gt;x&lt;/script&gt;'), 'kit text is escaped');
  db.prepare("INSERT INTO failures (stage, target, application_id, reason) VALUES ('assist', 'Acme', ?, 'CAPTCHA')").run(applicationId);
  await api(`/api/applications/${applicationId}/submit`, 'POST');
  assert.equal((await api('/api/tracker')).body.failures.some((item) => item.application_id === Number(applicationId)), false, 'confirming the submission clears its failures');
});

test('saved logins: never returned, wrong passphrase refused, locked by default', async () => {
  assert.deepEqual((await api('/api/vault')).body, { initialized: false, unlocked: false, sites: [] });
  assert.equal((await api('/api/vault/credentials', 'POST', { site: 'x.example', username: 'a', password: 'b' })).status, 423);
  assert.equal((await api('/api/vault/unlock', 'POST', { passphrase: 'a long enough passphrase' })).body.unlocked, true);
  const saved = await api('/api/vault/credentials', 'POST', { site: 'https://careers.acme.example/login', username: 'candidate@example.com', password: 'Pa55word-very-secret' });
  assert.equal(saved.status, 201);
  assert.equal(saved.body.sites[0].host, 'careers.acme.example');
  assert.ok(!JSON.stringify(saved.body).includes('Pa55word-very-secret'));
  assert.ok(!JSON.stringify(await api('/api/state')).includes('Pa55word-very-secret'));
  await api('/api/vault/lock', 'POST');
  assert.equal((await api('/api/vault/unlock', 'POST', { passphrase: 'the wrong passphrase' })).status, 403);
  const profile = await fetch(`${baseUrl}/views/profile`, { headers: { 'HX-Request': 'true' } }).then((response) => response.text());
  assert.match(profile, /Saved logins/);
  assert.match(profile, /1 saved logins/);
});

test('discovery records sites it cannot read so they can be handled by hand', async () => {
  const result = await api('/api/discover', 'POST', { companies: 'not-a-site' });
  assert.equal(result.status, 200);
  assert.match(result.body.companies[0].error, /not a website address/);
  assert.ok((await api('/api/tracker')).body.failures.some((item) => item.stage === 'discover' && item.target === 'not-a-site'));
  assert.equal((await api('/api/discover', 'POST', {})).status, 400);
  assert.equal((await api('/api/discover', 'POST', { companies: Array.from({ length: 51 }, (_, index) => `c${index}.example`).join('\n') })).status, 400);
});

test('refuses requests that use another host name (DNS rebinding)', async () => {
  const { request } = await import('node:http');
  const status = await new Promise((resolve, reject) => {
    const url = new URL(`${baseUrl}/api/state`);
    request({ host: url.hostname, port: url.port, path: url.pathname, headers: { host: 'attacker.example:3000' } }, (response) => { response.resume(); resolve(response.statusCode); }).on('error', reject).end();
  });
  assert.equal(status, 403);
  assert.equal((await api('/api/health')).status, 200);
});

test('answer bank, analytics and setup check endpoints', async () => {
  const saved = await api('/api/answers', 'POST', { question: 'Do you require visa sponsorship?', answer: 'No' });
  assert.equal(saved.status, 201);
  assert.equal((await api('/api/answers')).body.length, 1);
  assert.equal((await api('/api/answers', 'POST', { question: 'x', answer: '' })).status, 400);
  assert.equal((await api(`/api/answers/${saved.body.id}`, 'DELETE')).status, 204);
  const analytics = await api('/api/analytics');
  assert.equal(analytics.status, 200);
  assert.ok(analytics.body.total.submitted >= 1, 'the confirmed application from the earlier test counts');
  assert.equal((await api('/api/setup')).status, 404, 'setup runs commands, so it is POST only');
  const setup = await api('/api/setup', 'POST');
  assert.equal(setup.status, 200);
  assert.ok(setup.body.checks.some((check) => check.id === 'latex'));
  const applications = await fetch(`${baseUrl}/views/applications`, { headers: { 'HX-Request': 'true' } }).then((response) => response.text());
  assert.match(applications, /What gets replies/);
});

test('refuses cross-site requests, sends a strict CSP, and will not open job links on this computer', async () => {
  const crossSite = await fetch(`${baseUrl}/api/state`, { headers: { 'sec-fetch-site': 'cross-site' } });
  assert.equal(crossSite.status, 403);
  assert.equal((await fetch(`${baseUrl}/api/state`, { headers: { 'sec-fetch-site': 'same-site' } })).status, 403);
  const page = await fetch(`${baseUrl}/`);
  assert.match(page.headers.get('content-security-policy'), /script-src 'self'/);
  assert.equal(page.headers.get('x-frame-options'), 'DENY');
  const jobId = db.prepare(`INSERT INTO jobs (source, source_job_id, company, title, url, description)
    VALUES ('careers', 'local1', 'Router', 'Admin', 'http://127.0.0.1:8080/admin', 'x')`).run().lastInsertRowid;
  const applicationId = db.prepare(`INSERT INTO applications (job_id, tailored_cv, recruiter_message, cover_letter, pdf_path, status)
    VALUES (?, 'cv', 'Hello team, short note.', 'Cover letter text', 'x.pdf', 'approved')`).run(jobId).lastInsertRowid;
  const result = await api(`/api/applications/${applicationId}/assist`, 'POST');
  assert.equal(result.status, 400);
  assert.match(result.body.error, /private network/);
});
