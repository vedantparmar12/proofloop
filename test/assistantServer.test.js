import { afterAll, beforeAll, test } from 'bun:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

// The interview prep, follow-up, fact-check, edit-learning and import
// endpoints through the real server, with Ollama faked in the server process.

const directory = await mkdtemp(path.join(tmpdir(), 'proofloop-assistant-server-'));
let child;
let baseUrl;
let db;

beforeAll(async () => {
  const serverUrl = pathToFileURL(path.resolve('src/server.js')).href;
  const promptLog = path.join(directory, 'prompts.log');
  const bootstrap = `import { appendFileSync } from 'node:fs';
    const original = globalThis.fetch;
    const replies = [
      ['List every factual claim', { claims: [{ claim: 'Built payment APIs', supported: true, evidence: 'Built payment APIs' }, { claim: 'Has a PhD', supported: false, evidence: '' }] }],
      ['follow-up note', { subject: 'Following up on my application', body: 'Hello hiring team, I applied a while ago and remain keen on the role. Asha Rao' }],
      ['prepare for an interview', { questions: [1, 2, 3].map((n) => ({ question: 'Tell us about project ' + n + '?', outline: 'Use the payment API work.' })), askThem: ['What does the team ship next?'] }],
      ['ATS-friendly', { tailoredCv: 'Backend engineer. Built payment APIs in Node.js for several product teams across the company. '.repeat(2), recruiterMessage: 'Hello hiring team, I would like to apply.', coverLetter: 'I would like to apply for this role because my payment API work fits it closely and well. '.repeat(2) }],
    ];
    globalThis.fetch = async (input, options) => {
      if (!String(input).startsWith('http://127.0.0.1:9/')) return original(input, options);
      const { prompt } = JSON.parse(options.body);
      appendFileSync(${JSON.stringify(promptLog)}, prompt + '\\n=====\\n');
      const reply = replies.find(([marker]) => prompt.includes(marker));
      return new Response(JSON.stringify({ response: JSON.stringify(reply ? reply[1] : {}) }), { status: 200 });
    };
    await import(${JSON.stringify(serverUrl)});`;
  child = spawn(process.execPath, ['--input-type=module', '-e', bootstrap], {
    env: { ...process.env, DATA_DIRECTORY: directory, PORT: '0', LLM_PROVIDER: 'ollama', OLLAMA_URL: 'http://127.0.0.1:9', LLM_TIMEOUT_MS: '5000' },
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

async function api(endpoint, method = 'GET', body, headers = {}) {
  const response = await fetch(`${baseUrl}${endpoint}`, {
    method, headers: body ? { 'content-type': 'application/json', ...headers } : headers, body: body ? JSON.stringify(body) : undefined,
  });
  const type = response.headers.get('content-type') || '';
  return { status: response.status, body: type.includes('json') ? await response.json() : await response.text() };
}

const cover = 'Dear hiring team,\n\nI am writing to express my keen interest in the backend role at Globex and its payments work.\n\nThank you for reading.';
const editedCover = 'Dear hiring team,\n\nI would like to apply for the backend role at Globex and its payments work.\n\nThank you for reading.';

test('edits teach later drafts, the fact check reads the saved draft, and interview prep needs approval', async () => {
  await api('/api/profile', 'PUT', {
    name: 'Asha Rao', email: 'asha@example.com', cvText: 'Backend engineer at Acme Corp. Built payment APIs in Node.js handling 2 million requests a day.', targetRoles: 'Backend Engineer',
  });
  const jobId = db.prepare(`INSERT INTO jobs (source, source_job_id, company, title, url, description)
    VALUES ('lever', 'g1', 'Globex', 'Backend Engineer', 'https://jobs.lever.co/globex/g1', 'Node.js payments')`).run().lastInsertRowid;
  const id = db.prepare(`INSERT INTO applications (job_id, tailored_cv, recruiter_message, cover_letter, pdf_path)
    VALUES (?, ?, 'Hello hiring team, short note here.', ?, 'g1.pdf')`).run(jobId, 'Backend engineer. Built payment APIs in Node.js. '.repeat(4), cover).lastInsertRowid;

  assert.equal((await api(`/api/applications/${id}/interview-prep`, 'POST')).status, 409, 'drafts are not prepped yet');
  const saved = await api(`/api/applications/${id}`, 'PUT', { tailoredCv: 'Backend engineer. Built payment APIs in Node.js. '.repeat(4), recruiterMessage: 'Hello hiring team, short note here.', coverLetter: editedCover });
  assert.equal(saved.status, 200);
  assert.equal((await api('/api/state')).body.editExamples, 1);

  const facts = await api(`/api/applications/${id}/fact-check`, 'POST');
  assert.equal(facts.status, 200);
  assert.equal(facts.body.status, 'warn');
  assert.deepEqual(facts.body.claims.map((item) => item.supported), [true, false]);
  const review = await fetch(`${baseUrl}/views/review`, { headers: { 'HX-Request': 'true' } }).then((response) => response.text());
  assert.match(review, /Model fact check · 2 claims/);
  assert.match(review, /Has a PhD/);

  assert.equal((await api(`/api/applications/${id}/approve`, 'POST')).body.status, 'approved');
  const prep = await api(`/api/applications/${id}/interview-prep`, 'POST');
  assert.equal(prep.status, 200);
  assert.equal(prep.body.questions.length, 3);
  const html = await fetch(`${baseUrl}/views/applications`, { headers: { 'HX-Request': 'true' } }).then((response) => response.text());
  assert.match(html, /Interview prep \(3 questions\)/);
  assert.match(html, /What does the team ship next\?/);
  assert.equal((await api(`/api/applications/${id}/follow-up`, 'POST')).status, 409, 'only submitted applications get follow-ups');

  // The next draft's prompt carries the edit as a style example.
  const nextJob = db.prepare(`INSERT INTO jobs (source, source_job_id, company, title, url, description)
    VALUES ('lever', 'g2', 'Initech', 'Backend Engineer', 'https://jobs.lever.co/initech/g2', 'Node.js payments APIs')`).run().lastInsertRowid;
  assert.equal((await api(`/api/jobs/${nextJob}/prepare`, 'POST')).status, 201);
  const prompts = await readFile(path.join(directory, 'prompts.log'), 'utf8');
  const draftPrompt = prompts.split('=====').find((item) => item.includes('ATS-friendly'));
  assert.match(draftPrompt, /<edit field="cover letter">[\s\S]*I would like to apply for the backend role at Globex/);
  assert.equal((await api('/api/edits/forget', 'POST')).status, 204);
  assert.equal((await api('/api/state')).body.editExamples, 0);
});

test('import from pasted CSV or a file, then a follow-up draft for a quiet one that is never sent', async () => {
  const csv = 'Company,Title,Date applied,Status,Link\nHooli,Platform Engineer,2026-01-02,,https://hooli.example/jobs/9\nUmbrella,SRE,not a date,,\n';
  const pasted = await api('/api/import', 'POST', { csv });
  assert.equal(pasted.status, 201);
  assert.equal(pasted.body.imported, 1);
  assert.equal(pasted.body.skipped[0].line, 3);
  const form = new FormData();
  form.append('file', new Blob([csv], { type: 'text/csv' }), 'applications.csv');
  const uploaded = await fetch(`${baseUrl}/api/import`, { method: 'POST', body: form }).then((response) => response.json());
  assert.equal(uploaded.duplicates, 1, 'the same row is not imported twice');
  assert.equal((await api('/api/import', 'POST', { csv: 'Name\nx' })).status, 400);

  const hooli = (await api('/api/state')).body.applications.find((item) => item.company === 'Hooli');
  assert.equal(hooli.status, 'submitted');
  const jobs = await fetch(`${baseUrl}/views/jobs/list`, { headers: { 'HX-Request': 'true' } }).then((response) => response.text());
  assert.doesNotMatch(jobs, /Hooli/, 'imported rows stay out of the job list');
  const note = await api(`/api/applications/${hooli.id}/follow-up`, 'POST');
  assert.equal(note.status, 200);
  assert.match(note.body.subject, /Following up/);
  assert.match((await readFile(path.join(directory, 'prompts.log'), 'utf8')), /Sign off with the candidate's name: Asha Rao/);
  const html = await fetch(`${baseUrl}/views/applications`, { headers: { 'HX-Request': 'true' } }).then((response) => response.text());
  assert.match(html, /ProofLoop never sends it/);
  assert.match(html, /remain keen on the role/);
  assert.doesNotMatch(html, new RegExp(`/api/applications/${hooli.id}/pdf`), 'imported rows have no CV link');
  await api(`/api/applications/${hooli.id}/outcome`, 'POST', { outcome: 'rejected' });
  assert.equal((await api(`/api/applications/${hooli.id}/follow-up`, 'POST')).status, 409, 'no follow-up once there is an outcome');
});
