import { afterAll, beforeAll, test } from 'bun:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { readZip, writeZip } from '../src/zip.js';

// End to end: Overleaf ZIP upload -> Ollama-tailored LaTeX -> local compile ->
// review edits -> broken edit falls back to a plain PDF. Model and compiler are fakes.

const directory = await mkdtemp(path.join(tmpdir(), 'proofloop-latex-server-'));
const resume = `\\documentclass{article}
\\begin{document}
\\section{Test Candidate}
candidate@example.com \\quad +44 1234 567890
\\section{Experience}
\\begin{itemize}
\\item Built Node.js services backed by PostgreSQL for 4 product teams.
\\item Wrote accessible web applications with automated tests.
\\end{itemize}
\\end{document}
`;
const prompts = [];
const formats = [];
let modelMode = 'ok';
const ollama = createServer(async (request, response) => {
  let body = '';
  for await (const chunk of request) body += chunk;
  const { prompt, model, format } = JSON.parse(body);
  prompts.push(prompt);
  formats.push(format);
  if (modelMode === 'missing') return response.writeHead(404).end(JSON.stringify({ error: `model "${model}" not found, try pulling it first` }));
  if (modelMode === 'slow') await new Promise((resolve) => setTimeout(resolve, 400));
  let reply;
  if (prompt.includes('<resume-latex>')) {
    reply = {
      summary: 'Put Node.js and PostgreSQL first.', edits: [{ find: 'Built Node.js services', replace: 'Designed and built Node.js services', reason: 'matches role' }],
      recruiterMessage: 'Hello hiring team, my Node.js and PostgreSQL work fits this backend role well.',
      coverLetter: 'I am applying for the backend role. I have built Node.js services backed by PostgreSQL and accessible web applications with automated tests, as my resume shows.',
    };
  } else {
    reply = {
      recruiterMessage: 'Hello hiring team, my Node.js and PostgreSQL work fits this backend role well.',
      coverLetter: 'I am applying for the backend role. I have built Node.js services backed by PostgreSQL and accessible web applications with automated tests, as my resume shows.',
    };
  }
  response.setHeader('content-type', 'application/json');
  response.end(JSON.stringify({ response: JSON.stringify(reply) }));
});
let child;
let baseUrl;
let db;

beforeAll(async () => {
  ollama.listen(0, '127.0.0.1');
  await once(ollama, 'listening');
  const bin = path.join(directory, 'bin');
  await mkdir(bin);
  const pdf = await PDFDocument.create();
  const page = pdf.addPage();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  page.drawText('Test Candidate candidate@example.com +44 1234 567890 Designed and built Node.js services', { x: 40, y: 700, size: 10, font });
  const fixture = path.join(directory, 'fixture.pdf');
  await writeFile(fixture, await pdf.save());
  const fake = path.join(bin, 'fake-pdflatex.cjs');
  await writeFile(fake, `const fs = require('fs'); const file = process.argv.at(-1);
const source = fs.readFileSync(file, 'utf8');
if (source.includes('BREAK')) { fs.writeFileSync(file.replace(/\\.tex$/, '.log'), '! Undefined control sequence.\\nl.6 \\\\BREAK\\n'); process.exit(1); }
fs.copyFileSync(${JSON.stringify(fixture)}, file.replace(/\\.tex$/, '.pdf'));`);
  if (process.platform === 'win32') await writeFile(path.join(bin, 'pdflatex.cmd'), `@"${process.execPath}" "${fake}" %*\r\n`);
  else await writeFile(path.join(bin, 'pdflatex'), `#!/bin/sh\nexec "${process.execPath}" "${fake}" "$@"\n`, { mode: 0o755 });

  child = spawn(process.execPath, [path.resolve('src/server.js')], {
    env: {
      ...process.env, DATA_DIRECTORY: directory, PORT: '0', LLM_PROVIDER: 'ollama', OLLAMA_MODEL: 'test-model',
      OLLAMA_URL: `http://127.0.0.1:${ollama.address().port}`, LATEX_ENGINE: 'pdflatex',
      PATH: `${bin}${path.delimiter}${process.env.PATH}`,
    },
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
  ollama.close();
  await rm(directory, { recursive: true, force: true });
});

function addJob(id, { source = 'lever', company = 'Example', title = 'Backend Engineer' } = {}) {
  return db.prepare(`INSERT INTO jobs (source, source_job_id, company, title, url, description)
    VALUES (?, ?, ?, ?, 'https://example.com/jobs/1', 'Node.js, PostgreSQL, testing')`).run(source, String(id), company, title).lastInsertRowid;
}

async function api(endpoint, options = {}) {
  const response = await fetch(`${baseUrl}${endpoint}`, options);
  const type = response.headers.get('content-type') || '';
  return { status: response.status, body: type.includes('json') ? await response.json() : Buffer.from(await response.arrayBuffer()) };
}

test('uploads an Overleaf ZIP, tailors it with Ollama, compiles it, and keeps it editable', async () => {
  const health = await api('/api/health');
  assert.equal(health.body.model, 'Ollama (test-model)');

  const bad = new FormData();
  bad.append('project', new Blob([writeZip({ 'notes.txt': 'hello' })]), 'bad.zip');
  const rejected = await api('/api/profile/latex', { method: 'POST', body: bad });
  assert.equal(rejected.status, 400);
  assert.match(rejected.body.error, /No main \.tex/);

  const form = new FormData();
  form.append('project', new Blob([writeZip({ 'resume/main.tex': resume, 'resume/logo.png': Buffer.from([1, 2]) })]), 'overleaf.zip');
  const uploaded = await api('/api/profile/latex', { method: 'POST', body: form });
  assert.equal(uploaded.status, 201, JSON.stringify(uploaded.body));
  assert.equal(uploaded.body.mainFile, 'main.tex');
  assert.equal(uploaded.body.compile.ok, true);
  const state = await api('/api/state');
  assert.match(state.body.profile.cv_text, /Built Node\.js services backed by PostgreSQL/, 'empty CV text is filled from the LaTeX');
  await api('/api/profile', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({
    name: 'Test Candidate', email: 'candidate@example.com', phone: '+44 1234 567890', cvText: state.body.profile.cv_text, targetRoles: 'Backend Engineer',
  }) });

  const jobId = addJob(1);
  const callsBefore = prompts.length;
  const prepared = await api(`/api/jobs/${jobId}/prepare`, { method: 'POST' });
  assert.equal(prompts.length - callsBefore, 1, 'one model call writes the resume edits and both letters');
  assert.equal(typeof formats.at(-1), 'object', 'the reply is constrained by a JSON schema');
  assert.ok(formats.at(-1).required.includes('coverLetter'));
  assert.equal(prepared.status, 201, JSON.stringify(prepared.body));
  assert.equal(prepared.body.cv_format, 'latex');
  assert.match(prepared.body.tailored_cv, /Designed and built Node\.js services/);
  const report = JSON.parse(prepared.body.latex_report);
  assert.equal(report.compile.ok, true);
  assert.equal(report.applied.length, 1);
  assert.equal(report.plainPdf, false);
  assert.equal(JSON.parse(prepared.body.ats_check).status, 'pass');
  assert.match(prepared.body.resume_version, /^latex:[0-9a-f]{8}$/);
  const quality = JSON.parse(prepared.body.quality_check);
  assert.ok(['pass', 'warn', 'fail'].includes(quality.status));
  assert.equal(quality.checks.length, 6);

  const zip = await api(`/api/applications/${prepared.body.id}/latex`);
  assert.equal(zip.status, 200);
  const files = readZip(zip.body);
  assert.deepEqual([...files.keys()].sort(), ['logo.png', 'main.tex']);
  assert.match(files.get('main.tex').toString(), /Designed and built/);

  const edited = prepared.body.tailored_cv.replace('Wrote accessible', 'Wrote BREAK accessible');
  const saved = await api(`/api/applications/${prepared.body.id}`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({
    tailoredCv: edited, recruiterMessage: prepared.body.recruiter_message, coverLetter: prepared.body.cover_letter,
  }) });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  const savedReport = JSON.parse(saved.body.latex_report);
  assert.equal(savedReport.compile.ok, false);
  assert.match(savedReport.compile.errors[0], /Undefined control sequence/);
  assert.equal(savedReport.plainPdf, true, 'a readable stand-in PDF is still produced');
  const pdf = await api(`/api/applications/${prepared.body.id}/pdf`);
  assert.equal(pdf.body.subarray(0, 4).toString(), '%PDF');
  assert.match(readZip((await api(`/api/applications/${prepared.body.id}/latex`)).body).get('main.tex').toString(), /BREAK/, 'your edit is kept in the ZIP');
});

test('a missing Ollama model gives a clear error and creates no application', async () => {
  modelMode = 'missing';
  const jobId = addJob(2, { title: 'Platform Engineer' });
  const result = await api(`/api/jobs/${jobId}/prepare`, { method: 'POST' });
  modelMode = 'ok';
  assert.equal(result.status, 500);
  assert.match(result.body.error, /ollama pull test-model/);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM applications WHERE job_id = ?').get(jobId).count, 0);
});

test('research explains that web search is off instead of calling the model', async () => {
  const before = prompts.length;
  const result = await api('/api/research', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ goal: 'Research Example Corp' }) });
  assert.equal(result.status, 400);
  assert.match(result.body.error, /Web search is off/);
  assert.equal(prompts.length, before);
});

test('the same role from another board is refused as a duplicate', async () => {
  const twin = addJob(3, { source: 'greenhouse', company: 'example' });
  const result = await api(`/api/jobs/${twin}/prepare`, { method: 'POST' });
  assert.equal(result.status, 409);
  assert.match(result.body.error, /looks like the same role/);
  assert.ok(result.body.applicationId);
  const state = await api('/api/state');
  assert.ok(state.body.jobs.find((job) => job.id === Number(twin)).duplicate_of);
});

test('batch prepare drafts the best open matches and stops when the model is offline', async () => {
  addJob(4, { title: 'Data Engineer' });
  addJob(5, { title: 'Site Reliability Engineer' });
  const first = await api('/api/batch/prepare', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ limit: 1, minScore: 0 }) });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.prepared.length, 1);
  modelMode = 'missing';
  const second = await api('/api/batch/prepare', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ limit: 5, minScore: 0 }) });
  modelMode = 'ok';
  assert.equal(second.body.prepared.length, 0);
  assert.equal(second.body.failed.length, 1, 'stops after the first model failure instead of failing every job');
  assert.match(second.body.stopped, /ollama pull/);

  const drafts = (await api('/api/state')).body.applications.filter((item) => item.status === 'draft');
  const approved = await api('/api/batch/approve', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ids: [drafts[0].id, 99999] }) });
  assert.deepEqual(approved.body, { approved: [drafts[0].id], skipped: [99999] });
});

test('two listings of the same role prepared at once give one draft, not two', async () => {
  const first = addJob(10, { source: 'lever', title: 'QA Engineer' });
  const second = addJob(11, { source: 'greenhouse', title: 'QA Engineer' });
  modelMode = 'slow';
  const results = await Promise.all([first, second].map((id) => api(`/api/jobs/${id}/prepare`, { method: 'POST' })));
  modelMode = 'ok';
  assert.deepEqual(results.map((result) => result.status).sort(), [201, 409]);
  assert.match(results.find((result) => result.status === 409).body.error, /already being prepared/);
});
