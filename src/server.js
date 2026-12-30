import express from 'express';
import multer from 'multer';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { z } from 'zod';
import {
  addSource,
  addSourceIfNew,
  setJobScores,
  setApplicationExtras,
  submittedForAnalytics,
  httpCacheStore,
  clearResumeProject,
  createApplication,
  getResumeProject,
  listResearch,
  listFailures,
  recordFailure,
  resolveFailures,
  saveResearch,
  saveResumeProject,
  dataDirectory,
  getApplication,
  getApplicationForJob,
  getJob,
  getProfile,
  getApplicationMetrics,
  listApplications,
  listApplicationEvents,
  listJobs,
  listSources,
  recordApplicationEvent,
  recordOutcome,
  removeSource,
  setApplicationStatus,
  setJobStatus,
  updateDraft,
  updateProfile,
  upsertJob,
} from './db.js';
import { SOURCE_TYPES, normaliseSourceSlug, scanSource } from './connectors.js';
import { discoverCompany, findBoardsBySearch } from './discovery.js';
import { http } from './http.js';
import { credentialFor, deleteCredential, lockVault, resetVault, saveCredential, unlockVault, vaultStatus } from './vault.js';
import { jobspySearchSchema, searchJobspy } from './jobspy.js';
import { rankJob } from './matcher.js';
import { createDraft } from './gemini.js';
import { createCvPdf, extractCvText, inspectCvPdf } from './documents.js';
import { assistApplication, fillAnswer, getQuestions } from './assistedApply.js';
import { OUTCOME_STAGES, daysSince, isFollowUpDue } from './outcomes.js';
import { draftFollowUp, factCheck, prepareInterview } from './assistant.js';
import { forgetEdits, learnFromEdit, listEditExamples, styleGuide } from './edits.js';
import { IMPORT_LIMITS, readImport, saveImport } from './importer.js';
import { compileLatex, importLatexProject, latexToText, tailorLatexProject } from './latex.js';
import { llmConfig, providerLabel } from './llm.js';
import { readZip, writeZip } from './zip.js';
import { checkResumeQuality } from './quality.js';
import { responseAnalytics } from './analytics.js';
import { semanticConfig, semanticRank } from './semantic.js';
import { deleteAnswer, getAnswer, listAnswers, saveAnswer, suggestAnswers } from './answers.js';
import { runSetupChecks } from './setup.js';
import { createHash } from 'node:crypto';
import { runResearch, searchConfig } from './research.js';
import { BATCH_LIMIT, PAUSE_REASONS, annotateDuplicates, assistQueue, duplicateKey, pickJobsToPrepare, prepareBatch } from './queue.js';
import { isPrivateAddress } from './research.js';
import { lookup } from 'node:dns/promises';
import { renderView, renderJobs, renderSources, renderDraft, renderJob, renderCvText, renderAssist, renderCounts, renderActivity, renderLatexStatus, renderResearchRun, renderQueueResult, renderManualKit, renderDiscoverResult, renderVault, renderAnswers, renderSuggestions, renderSetup, renderInterviewPrep, renderFollowUp, renderFactCheck, renderImportResult } from './views.js';

const require = createRequire(import.meta.url);
const port = Number(process.env.PORT || 3000);
const app = express();
http.setStore(httpCacheStore);
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 8 * 1024 * 1024, files: 1 } });
const csvUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: IMPORT_LIMITS.maxBytes, files: 1 } });
const zipUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 20 * 1024 * 1024, files: 1 } });

const profileSchema = z.object({
  name: z.string().trim().max(120).default(''),
  email: z.string().trim().max(200).default(''),
  phone: z.string().trim().max(80).default(''),
  location: z.string().trim().max(160).default(''),
  cvText: z.string().trim().max(100000).default(''),
  targetRoles: z.string().trim().max(1000).default(''),
  targetLocations: z.string().trim().max(1000).default(''),
  minMatch: z.number().int().min(0).max(100).default(60),
});
const sourceSchema = z.object({
  type: z.enum(SOURCE_TYPES),
  slug: z.string().trim().min(1).max(500),
}).transform((value, context) => {
  try {
    return { type: value.type, slug: normaliseSourceSlug(value.type, value.slug) };
  } catch (error) {
    context.addIssue({ code: 'custom', message: error.message });
    return z.NEVER;
  }
});
const discoverSchema = z.object({
  companies: z.string().trim().max(20000).default(''),
  role: z.string().trim().max(200).default(''),
  location: z.string().trim().max(200).default(''),
});
const draftSchema = z.object({
  tailoredCv: z.string().trim().min(100).max(60000),
  recruiterMessage: z.string().trim().min(20).max(4000),
  coverLetter: z.string().trim().min(100).max(12000),
});
const researchSchema = z.object({
  goal: z.string().trim().min(5).max(500),
  jobId: z.coerce.number().int().positive().optional(),
});
let researchRunning = false;
let batchRunning = false;
let scanRunning = null;
let lastScheduledScan = null;
const preparing = new Set();
const hostVisits = new Map();
const outcomeSchema = z.object({
  outcome: z.enum(OUTCOME_STAGES),
  detail: z.string().trim().max(500).default(''),
}).strict();

app.disable('x-powered-by');
app.use((request, response, next) => {
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('Referrer-Policy', 'no-referrer');
  response.setHeader('Cache-Control', 'no-store');
  response.vary('HX-Request');
  // Refuse other Host names so a web page can't reach this local app through DNS rebinding.
  const hostHeader = (request.get('host') || '').toLowerCase();
  const hostName = hostHeader.startsWith('[') ? hostHeader.slice(0, hostHeader.indexOf(']') + 1) : hostHeader.split(':')[0];
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(hostName)) {
    return response.status(403).json({ error: 'ProofLoop only answers on 127.0.0.1 or localhost' });
  }
  // Browsers label cross-site requests; refuse them so another site can't trigger
  // actions here (even simple GETs such as an image tag pointing at this app).
  const fetchSite = request.get('sec-fetch-site');
  if (fetchSite && !['same-origin', 'none'].includes(fetchSite)) {
    return response.status(403).json({ error: 'Cross-site requests are not allowed' });
  }
  response.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'");
  response.setHeader('X-Frame-Options', 'DENY');
  const origin = request.get('origin');
  if (origin) {
    let hostname;
    try {
      hostname = new URL(origin).hostname;
    } catch {
      return response.status(403).json({ error: 'Invalid request origin' });
    }
    if (!['127.0.0.1', 'localhost', '::1'].includes(hostname)) {
      return response.status(403).json({ error: 'Cross-origin requests are not allowed' });
    }
  }
  next();
});
app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: false, limit: '1mb' }));

app.get('/vendor/htmx.min.js', (_request, response) => {
  response.sendFile(require.resolve('htmx.org/dist/htmx.min.js'));
});

app.get('/views/jobs/list', (request, response) => {
  response.type('html').send(renderJobs(dashboardState(), request.query));
});

app.get('/views/jobs/:id', (request, response) => {
  const job = getJob(idParameter(request.params.id));
  if (!job) return response.status(404).json({ error: 'Job not found' });
  response.type('html').send(renderJob({ ...job, application_id: getApplicationForJob(job.id)?.id }));
});

app.get('/views/applications/:id/manual', (request, response) => {
  const application = getApplication(idParameter(request.params.id));
  if (!application) return response.status(404).json({ error: 'Application not found' });
  response.type('html').send(renderManualKit(application, getProfile()));
});

app.get('/views/:view', (request, response) => {
  if (!['jobs', 'review', 'applications', 'profile', 'research', 'tracker'].includes(request.params.view)) {
    return response.status(404).json({ error: 'View not found' });
  }
  sendView(response, request.params.view);
});

app.get('/api/health', (_request, response) => response.json({ ok: true, model: providerLabel(llmConfig()), search: searchConfig().provider, lastScheduledScan, http: http.stats }));
app.get('/api/state', (_request, response) => response.json(dashboardState()));
app.get('/api/activity', (request, response) => {
  const before = request.query.before === undefined ? null : z.coerce.number().int().positive().safe().parse(request.query.before);
  const activity = listApplicationEvents(before);
  if (isHtmx(request)) return response.type('html').send(renderActivity(activity));
  response.json(activity);
});

app.put('/api/profile', (request, response) => {
  const input = isHtmx(request) ? { ...request.body, minMatch: Number(request.body?.minMatch) } : request.body;
  const profile = updateProfile(profileSchema.parse(input));
  if (isHtmx(request)) return response.type('html').send('<p>Profile saved. New scans will use these preferences.</p>');
  response.json(profile);
});

app.post('/api/profile/cv', upload.single('cv'), async (request, response) => {
  if (!request.file) return response.status(400).json({ error: 'Choose a CV file first' });
  const cvText = await extractCvText(request.file.buffer, request.file.mimetype, request.file.originalname);
  if (isHtmx(request)) return response.type('html').send(renderCvText(cvText));
  response.json({ cvText });
});

app.get('/api/profile/latex', (_request, response) => {
  response.json(resumeProjectSummary());
});

app.post('/api/profile/latex', zipUpload.single('project'), async (request, response) => {
  if (!request.file) return response.status(400).json({ error: 'Choose your Overleaf project ZIP first' });
  let project;
  try {
    project = importLatexProject(request.file.buffer);
  } catch (error) {
    throw Object.assign(error, { status: 400 });
  }
  const check = await compileLatex(project.files, project.mainFile);
  saveResumeProject(project.mainFile, path.basename(request.file.originalname || 'resume.zip'), writeZip(project.files));
  const profile = getProfile();
  if (profile.cv_text.trim().length < 50) {
    updateProfile({
      name: profile.name, email: profile.email, phone: profile.phone, location: profile.location,
      cvText: project.text, targetRoles: profile.target_roles, targetLocations: profile.target_locations, minMatch: profile.min_match,
    });
  }
  const summary = {
    ...resumeProjectSummary(),
    compile: { ok: check.ok, engine: check.engine, errors: check.errors || [], missingEngine: Boolean(check.missingEngine) },
  };
  if (isHtmx(request)) return response.status(201).type('html').send(renderLatexStatus(summary));
  response.status(201).json(summary);
});

app.delete('/api/profile/latex', (request, response) => {
  clearResumeProject();
  if (isHtmx(request)) return response.type('html').send(renderLatexStatus(resumeProjectSummary()));
  response.status(204).end();
});

// Saved logins: the passphrase and passwords are never returned or logged.
app.get('/api/vault', (_request, response) => response.json(vaultStatus()));

app.post('/api/vault/unlock', (request, response) => {
  const status = unlockVault(String(request.body?.passphrase || ''));
  if (isHtmx(request)) return response.type('html').send(renderVault(status));
  response.json(status);
});

app.post('/api/vault/lock', (request, response) => {
  lockVault();
  if (isHtmx(request)) return response.type('html').send(renderVault(vaultStatus()));
  response.json(vaultStatus());
});

app.post('/api/vault/reset', (request, response) => {
  if (request.body?.confirm !== 'forget') return response.status(400).json({ error: 'Send confirm: "forget" to delete every saved login' });
  resetVault();
  if (isHtmx(request)) return response.type('html').send(renderVault(vaultStatus()));
  response.json(vaultStatus());
});

app.post('/api/vault/credentials', (request, response) => {
  const status = saveCredential(request.body?.site, request.body?.username, request.body?.password);
  if (isHtmx(request)) return response.status(201).type('html').send(renderVault(status));
  response.status(201).json(status);
});

app.delete('/api/vault/credentials/:id', (request, response) => {
  const status = deleteCredential(idParameter(request.params.id));
  if (isHtmx(request)) return response.type('html').send(renderVault(status));
  response.json(status);
});

app.post('/api/sources', (request, response) => {
  const source = sourceSchema.parse(request.body);
  try {
    const added = addSource(source.type, source.slug);
    if (isHtmx(request)) return response.status(201).type('html').send(renderSources(listSources()));
    response.status(201).json(added);
  } catch (error) {
    if (String(error.message).includes('UNIQUE')) return response.status(409).json({ error: 'That source already exists' });
    throw error;
  }
});

// Reads each company's own site (and optionally searches job platforms for a
// role), then adds every board found as a source. One company at a time.
app.post('/api/discover', async (request, response) => {
  const input = discoverSchema.parse(request.body || {});
  const companies = [...new Set(input.companies.split(/[\n,]+/).map((line) => line.trim()).filter(Boolean))];
  if (!companies.length && !input.role) return response.status(400).json({ error: 'Enter company websites, or a role to search job platforms for' });
  if (companies.length > 50) return response.status(400).json({ error: 'Discover at most 50 companies at a time' });
  if (batchRunning) return response.status(429).json({ error: 'A batch is already running. Wait for it to finish.' });
  batchRunning = true;
  const report = { companies: [], search: null, added: [] };
  const profile = getProfile();
  const addBoard = (board) => {
    // One odd link (say, an http career page) must not lose the other boards found.
    let slug;
    try { slug = normaliseSourceSlug(board.type, board.slug); } catch { return; }
    if (addSourceIfNew(board.type, slug)) report.added.push(`${board.type}:${slug}`);
  };
  try {
    for (const company of companies) {
      try {
        const found = await discoverCompany(company);
        for (const board of found.sources) addBoard(board);
        for (const page of found.careerPages) addBoard({ type: 'careers', slug: page });
        for (const job of found.jobs) if (job.url && job.description) upsertJob(job, rankJob(profile, job));
        const ok = found.sources.length || found.jobs.length;
        if (ok) resolveFailures({ stage: 'discover', target: company });
        else recordFailure({ stage: 'discover', target: company, url: /^https?:/.test(company) ? company : `https://${company}`, reason: found.notes[0] || 'No job board or machine-readable job listings were found on this site. Look for its careers page yourself and add it.' });
        report.companies.push({ company, boards: found.sources.length, jobs: found.jobs.length, pagesRead: found.pagesRead, notes: found.notes });
      } catch (error) {
        recordFailure({ stage: 'discover', target: company, reason: error.message });
        report.companies.push({ company, error: error.message });
      }
    }
    if (input.role) {
      const found = await findBoardsBySearch(input.role, input.location);
      for (const board of found.boards) addBoard(board);
      report.search = { boards: found.boards.length, notes: found.notes };
    }
  } finally {
    batchRunning = false;
  }
  if (isHtmx(request)) return response.type('html').send(renderDiscoverResult(report) + `<div id="sources-list" hx-swap-oob="innerHTML">${renderSources(listSources())}</div>`);
  response.json(report);
});

app.delete('/api/sources/:id', (request, response) => {
  removeSource(idParameter(request.params.id));
  if (isHtmx(request)) return response.type('html').send(renderSources(listSources()));
  response.status(204).end();
});

app.post('/api/scan', async (request, response) => {
  const sources = listSources().filter((source) => source.active);
  if (!sources.length) return response.status(400).json({ error: 'Add a Greenhouse or Lever source first' });
  const results = await scanAllSources();
  if (isHtmx(request)) return sendView(response, 'jobs', { ...dashboardState(), scanResults: results });
  response.json({ results });
});

app.post('/api/rerank', async (request, response) => {
  const ranking = await rerankOpenJobs({ force: true });
  if (isHtmx(request)) return sendView(response, 'jobs', { ...dashboardState(), scanResults: [ranking] });
  response.json(ranking);
});

app.post('/api/search', async (request, response) => {
  const search = jobspySearchSchema.parse(request.body);
  const result = await searchJobspy(search);
  const profile = getProfile();
  for (const job of result.jobs) upsertJob(job, rankJob(profile, job));
  await rerankOpenJobs();
  const report = {
    source: `jobspy:${search.site}`, count: result.jobs.length, skipped: result.skipped,
    errors: Object.values(result.errors), warnings: Object.values(result.warnings).flat(),
  };
  if (isHtmx(request)) return sendView(response, 'jobs', { ...dashboardState(), searchResult: report, search });
  response.json(report);
});

app.get('/api/analytics', (_request, response) => response.json(responseAnalytics(submittedForAnalytics())));

app.get('/api/tracker', (_request, response) => {
  const jobs = annotateDuplicates(listJobs());
  response.json({ jobs: jobs.length, failures: listFailures(), bySource: jobs.reduce((counts, job) => ({ ...counts, [job.source]: (counts[job.source] || 0) + 1 }), {}) });
});

app.post('/api/failures/:id/resolve', (request, response) => {
  resolveFailures({ id: idParameter(request.params.id) });
  if (isHtmx(request)) return sendView(response, 'tracker');
  response.status(204).end();
});

app.get('/api/research', (_request, response) => response.json(listResearch()));

app.post('/api/research', async (request, response) => {
  const body = { ...request.body };
  if (body.jobId === '' || body.jobId === undefined) delete body.jobId;
  const input = researchSchema.parse(body);
  const job = input.jobId ? getJob(input.jobId) : null;
  if (input.jobId && !job) return response.status(404).json({ error: 'Job not found' });
  if (researchRunning) return response.status(429).json({ error: 'Research is already running. Wait for it to finish.' });
  researchRunning = true;
  let run;
  try {
    const result = await runResearch({ goal: input.goal, job, profile: getProfile() });
    run = saveResearch(input.goal, job?.id ?? null, result);
  } finally {
    researchRunning = false;
  }
  if (isHtmx(request) && request.body?.view === 'research') return sendView(response.status(201), 'research');
  if (isHtmx(request)) return response.status(201).type('html').send(renderResearchRun(run));
  response.status(201).json(run);
});

app.post('/api/jobs/:id/prepare', async (request, response) => {
  const job = getJob(idParameter(request.params.id));
  if (!job) return response.status(404).json({ error: 'Job not found' });
  const application = await prepareApplication(job);
  if (isHtmx(request)) return sendView(response.status(201), 'review');
  response.status(201).json(application);
});

app.post('/api/batch/prepare', async (request, response) => {
  const input = z.object({
    limit: z.coerce.number().int().min(1).max(BATCH_LIMIT).default(5),
    minScore: z.coerce.number().int().min(0).max(100).optional(),
  }).parse(request.body || {});
  if (batchRunning) return response.status(429).json({ error: 'A batch is already running. Wait for it to finish.' });
  batchRunning = true;
  let result;
  try {
    const jobs = pickJobsToPrepare(listJobs(), { minScore: input.minScore ?? getProfile().min_match, limit: input.limit });
    result = { considered: jobs.length, ...await prepareBatch(jobs, prepareApplication) };
  } finally {
    batchRunning = false;
  }
  if (isHtmx(request)) return sendView(response, 'review', { ...dashboardState(), batchResult: result });
  response.json(result);
});

app.post('/api/batch/approve', (request, response) => {
  const raw = request.body?.ids;
  const ids = z.array(z.coerce.number().int().positive()).min(1).max(50).parse(Array.isArray(raw) ? raw : raw === undefined ? [] : [raw]);
  const approved = [];
  const skipped = [];
  for (const id of ids) {
    const application = getApplication(id);
    if (application?.status === 'draft') approved.push(setApplicationStatus(id, 'approved').id);
    else skipped.push(id);
  }
  if (isHtmx(request)) return sendView(response, 'applications');
  response.json({ approved, skipped });
});

app.post('/api/batch/assist', async (request, response) => {
  const raw = request.body?.ids;
  const ids = raw === undefined ? null : z.array(z.coerce.number().int().positive()).max(50).parse(Array.isArray(raw) ? raw : [raw]);
  const queue = listApplications().filter((item) => item.status === 'approved' && (!ids || ids.includes(item.id)))
    .sort((a, b) => a.id - b.id);
  if (!queue.length) return response.status(400).json({ error: 'There are no approved applications to open' });
  if (batchRunning) return response.status(429).json({ error: 'A batch is already running. Wait for it to finish.' });
  batchRunning = true;
  let result;
  try {
    result = await assistQueue(queue, runAssist, { hostDelayMs: Number(process.env.ASSIST_HOST_DELAY_MS ?? 15000), lastVisit: hostVisits });
  } finally {
    batchRunning = false;
  }
  if (isHtmx(request)) return response.type('html').send(renderQueueResult(result) + `<div id="activity-list" hx-swap-oob="innerHTML">${renderActivity(listApplicationEvents())}</div>`);
  response.json(result);
});

app.post('/api/jobs/:id/skip', (request, response) => {
  const jobId = idParameter(request.params.id);
  if (!getJob(jobId)) return response.status(404).json({ error: 'Job not found' });
  setJobStatus(jobId, 'skipped');
  if (isHtmx(request)) {
    const state = dashboardState();
    return response.type('html').send(renderJobs(state, request.body) + renderCounts(state));
  }
  response.status(204).end();
});

app.post('/api/jobs/:id/restore', (request, response) => {
  const jobId = idParameter(request.params.id);
  if (!getJob(jobId)) return response.status(404).json({ error: 'Job not found' });
  setJobStatus(jobId, 'new');
  if (isHtmx(request)) {
    const state = dashboardState();
    return response.type('html').send(renderJobs(state, request.body) + renderCounts(state));
  }
  response.status(204).end();
});

app.put('/api/applications/:id', async (request, response) => {
  const id = idParameter(request.params.id);
  const application = getApplication(id);
  if (!application) return response.status(404).json({ error: 'Application not found' });
  if (application.status !== 'draft') return response.status(409).json({ error: 'Only draft applications can be edited' });
  const draft = draftSchema.parse(request.body);
  await saveEditedDraft(application, draft);
  const updated = getApplication(id);
  if (isHtmx(request)) return response.type('html').send(renderDraft(updated));
  response.json(updated);
});

app.post('/api/applications/:id/approve', async (request, response) => {
  const id = idParameter(request.params.id);
  const application = getApplication(id);
  if (!application) return response.status(404).json({ error: 'Application not found' });
  if (application.status !== 'draft') return response.status(409).json({ error: 'Only drafts can be approved' });
  if (isHtmx(request)) {
    await saveEditedDraft(application, draftSchema.parse(request.body));
  }
  const approved = setApplicationStatus(id, 'approved');
  if (isHtmx(request)) return sendView(response, 'applications');
  response.json(approved);
});

app.post('/api/applications/:id/assist', async (request, response) => {
  const id = idParameter(request.params.id);
  const application = getApplication(id);
  if (!application) return response.status(404).json({ error: 'Application not found' });
  if (application.status !== 'approved') return response.status(409).json({ error: 'Approve the application before using assisted apply' });
  const result = await runAssist(application);
  const suggestions = result.paused ? [] : suggestAnswers(getQuestions(id));
  if (isHtmx(request)) return response.type('html').send(renderAssist(result) + renderSuggestions(id, suggestions) + `<div id="activity-list" hx-swap-oob="innerHTML">${renderActivity(listApplicationEvents())}</div>`);
  response.json({ ...result, suggestions });
});

// Fills one saved answer into the open form after the person confirmed it.
app.post('/api/applications/:id/fill-answer', async (request, response) => {
  const id = idParameter(request.params.id);
  const application = getApplication(id);
  if (!application) return response.status(404).json({ error: 'Application not found' });
  if (application.status !== 'approved') return response.status(409).json({ error: 'Approve the application before filling answers' });
  const answer = getAnswer(z.coerce.number().int().positive().parse(request.body?.answerId));
  if (!answer) return response.status(404).json({ error: 'Saved answer not found' });
  const ref = z.string().regex(/^\d{1,4}$/).parse(String(request.body?.ref ?? ''));
  await fillAnswer(id, ref, answer.answer);
  recordApplicationEvent(id, 'assist_opened', 'One saved screening answer filled after your confirmation. Submission remains manual.');
  if (isHtmx(request)) return response.type('html').send(`<p>Filled. Check it in Chrome.</p>`);
  response.json({ filled: true });
});

app.post('/api/setup', async (request, response) => {
  const report = await runSetupChecks();
  if (isHtmx(request)) return response.type('html').send(renderSetup(report));
  response.json(report);
});

app.get('/api/answers', (_request, response) => response.json(listAnswers()));

app.post('/api/answers', (request, response) => {
  const saved = saveAnswer({ question: request.body?.question, answer: request.body?.answer, id: request.body?.id ? Number(request.body.id) : null });
  if (isHtmx(request)) return response.status(201).type('html').send(renderAnswers(listAnswers()));
  response.status(201).json(saved);
});

app.delete('/api/answers/:id', (request, response) => {
  deleteAnswer(idParameter(request.params.id));
  if (isHtmx(request)) return response.type('html').send(renderAnswers(listAnswers()));
  response.status(204).end();
});

app.post('/api/applications/:id/submit', (request, response) => {
  const id = idParameter(request.params.id);
  const application = getApplication(id);
  if (!application) return response.status(404).json({ error: 'Application not found' });
  if (application.status !== 'approved') return response.status(409).json({ error: 'Approve the application before marking it submitted' });
  const submitted = setApplicationStatus(id, 'submitted');
  resolveFailures({ applicationId: id });
  if (isHtmx(request)) return sendView(response, 'applications');
  response.json(submitted);
});

app.post('/api/applications/:id/outcome', (request, response) => {
  const id = idParameter(request.params.id);
  const application = getApplication(id);
  if (!application) return response.status(404).json({ error: 'Application not found' });
  if (application.status !== 'submitted') return response.status(409).json({ error: 'Confirm submission before recording an outcome' });
  const { outcome, detail } = outcomeSchema.parse(request.body);
  const event = recordOutcome(id, outcome, detail);
  if (isHtmx(request)) return sendView(response.status(201), 'applications');
  response.status(201).json(event);
});

// Interview prep from the job, your resume and any research run on this job.
app.post('/api/applications/:id/interview-prep', async (request, response) => {
  const application = requireApplication(request);
  if (application.status === 'draft') throw httpError(409, 'Approve the application before preparing for the interview');
  const job = getJob(application.job_id);
  const run = listResearch(50).find((item) => item.job_id === job.id);
  const research = run ? [run.result.summary, ...run.result.findings.map((item) => `- ${item.point}`)].join('\n') : null;
  const prep = { ...(await prepareInterview(getProfile(), application, job, research)), createdAt: new Date().toISOString() };
  setApplicationExtras(application.id, { interviewPrep: prep });
  if (isHtmx(request)) return response.type('html').send(renderInterviewPrep(prep));
  response.json(prep);
});

// A follow-up note for you to copy and send yourself. ProofLoop never sends it.
app.post('/api/applications/:id/follow-up', async (request, response) => {
  const application = requireApplication(request);
  if (application.status !== 'submitted' || application.outcome) throw httpError(409, 'Follow-ups are for submitted applications with no outcome yet');
  if (!application.submitted_at) throw httpError(409, 'This application has no submitted date, so ProofLoop cannot tell if a follow-up is due');
  if (!isFollowUpDue(application.submitted_at)) throw httpError(409, 'It is too soon to follow up on this application');
  const days = daysSince(application.submitted_at);
  const note = { ...(await draftFollowUp(getProfile(), application, getJob(application.job_id), days)), createdAt: new Date().toISOString() };
  setApplicationExtras(application.id, { followUp: note });
  if (isHtmx(request)) return response.type('html').send(renderFollowUp(note));
  response.json(note);
});

// Asks the model to list each claim and quote the base resume that supports it.
app.post('/api/applications/:id/fact-check', async (request, response) => {
  const application = requireApplication(request);
  if (!application.tailored_cv) throw httpError(409, 'This application has no tailored resume to check');
  const latex = application.cv_format === 'latex';
  const stored = latex ? getResumeProject() : null;
  const master = stored ? latexToText(loadResumeProject(stored).source) : getProfile().cv_text;
  if (String(master).trim().length < 50) throw httpError(400, 'Add your base resume in Profile first');
  const tailored = latex ? latexToText(application.tailored_cv) : application.tailored_cv;
  const result = await factCheck(master, tailored, `${application.cover_letter}\n${application.recruiter_message}`);
  setApplicationExtras(application.id, { factCheck: result });
  if (isHtmx(request)) return response.type('html').send(renderFactCheck(result));
  response.json(result);
});

// Past applications from a CSV file or pasted CSV text.
app.post('/api/import', csvUpload.single('file'), (request, response) => {
  const text = request.file ? request.file.buffer.toString('utf8') : z.string().max(IMPORT_LIMITS.maxBytes).parse(request.body?.csv ?? '');
  if (!text.trim()) throw httpError(400, 'Choose a CSV file or paste CSV text');
  const { rows, skipped } = readImport(text);
  const result = { ...saveImport(rows), skipped };
  if (isHtmx(request)) return response.status(201).type('html').send(renderImportResult(result));
  response.status(201).json(result);
});

app.post('/api/edits/forget', (request, response) => {
  forgetEdits();
  if (isHtmx(request)) return response.type('html').send('<p>Forgotten. New drafts will not use your earlier edits.</p>');
  response.status(204).end();
});

app.get('/api/applications/:id/pdf', async (request, response) => {
  const application = getApplication(idParameter(request.params.id));
  if (!application) return response.status(404).json({ error: 'Application not found' });
  const bytes = await readFile(path.join(dataDirectory, path.basename(application.pdf_path)));
  response.type('application/pdf');
  response.setHeader('Content-Disposition', `attachment; filename="${safeFilename(application.company)}-${safeFilename(application.title)}-cv.pdf"`);
  response.send(bytes);
});

app.get('/api/applications/:id/latex', async (request, response) => {
  const application = getApplication(idParameter(request.params.id));
  if (!application) return response.status(404).json({ error: 'Application not found' });
  if (application.cv_format !== 'latex' || !application.latex_zip_path) return response.status(404).json({ error: 'This application has no LaTeX project' });
  const bytes = await readFile(path.join(dataDirectory, path.basename(application.latex_zip_path)));
  response.type('application/zip');
  response.setHeader('Content-Disposition', `attachment; filename="${safeFilename(application.company)}-${safeFilename(application.title)}-resume.zip"`);
  response.send(bytes);
});

app.use(express.static(path.resolve('public')));

app.use((error, _request, response, _next) => {
  if (error instanceof z.ZodError) {
    return response.status(400).json({ error: error.issues[0]?.message || 'Invalid input' });
  }
  if (error instanceof multer.MulterError) {
    return response.status(400).json({ error: error.code === 'LIMIT_FILE_SIZE' ? ({ project: 'Project ZIPs must be 20 MB or smaller', file: 'Import files must be 2 MB or smaller' }[error.field] || 'CV files must be 8 MB or smaller') : error.message });
  }
  console.error(error);
  const status = [400, 403, 404, 409, 423, 429, 502].includes(error.status) ? error.status : 500;
  response.status(status).json({ error: error.message || 'Unexpected server error', ...(error.applicationId ? { applicationId: error.applicationId } : {}) });
});

const server = app.listen(port, '127.0.0.1', () => {
  console.log(`ProofLoop is running at http://127.0.0.1:${server.address().port}`);
});

if (process.env.PROOFLOOP_VAULT_PASSPHRASE) {
  try { unlockVault(process.env.PROOFLOOP_VAULT_PASSPHRASE, { idleMinutes: 0 }); } catch (error) { console.error(`Saved logins stay locked: ${error.message}`); }
}

// Optional timed scans of connected boards while the app is open.
const scanMinutes = Number(process.env.SCAN_INTERVAL_MINUTES || 0);
if (scanMinutes > 0) {
  const minutes = Math.max(30, scanMinutes);
  const timer = setInterval(async () => {
    if (!listSources().some((source) => source.active)) return;
    try {
      lastScheduledScan = { at: new Date().toISOString(), results: await scanAllSources() };
    } catch (error) {
      lastScheduledScan = { at: new Date().toISOString(), error: error.message };
    }
  }, minutes * 60000);
  timer.unref();
  console.log(`Scanning connected boards every ${minutes} minutes while ProofLoop is running.`);
}

function dashboardState() {
  return {
    profile: getProfile(), sources: listSources(), jobs: annotateDuplicates(listJobs()), applications: listApplications(),
    metrics: getApplicationMetrics(), activity: listApplicationEvents(), resume: resumeProjectSummary(),
    research: listResearch(), searchProvider: searchConfig().provider, failures: listFailures(), vault: vaultStatus(), analytics: responseAnalytics(submittedForAnalytics()), answers: listAnswers(), editExamples: listEditExamples().length,
  };
}

function requireApplication(request) {
  const application = getApplication(idParameter(request.params.id));
  if (!application) throw httpError(404, 'Application not found');
  return application;
}

// Saves your edited draft; the paragraphs you changed teach later drafts your style.
async function saveEditedDraft(application, draft) {
  const { pdfPath, report } = await rebuildCv(application, draft.tailoredCv);
  const atsCheck = await inspectCvPdf(pdfPath, getProfile());
  updateDraft(application.id, draft, path.basename(pdfPath), atsCheck, report);
  learnFromEdit({ tailoredCv: application.tailored_cv, recruiterMessage: application.recruiter_message, coverLetter: application.cover_letter }, draft);
  setApplicationExtras(application.id, { qualityCheck: qualityFor(application, draft), factCheck: null });
}

function isHtmx(request) {
  return request.get('HX-Request') === 'true';
}

function sendView(response, view, state = dashboardState()) {
  response.type('html').send(renderView(view, state) + renderCounts(state));
}

function idParameter(value) {
  const id = Number(value);
  if (!Number.isSafeInteger(id) || id < 1) throw new Error('Invalid ID');
  return id;
}

function safeFilename(value) {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'job';
}

function resumeProjectSummary() {
  const stored = getResumeProject();
  return stored
    ? { uploaded: true, mainFile: stored.main_file, originalName: stored.original_name, uploadedAt: stored.uploaded_at, model: providerLabel(llmConfig()) }
    : { uploaded: false, model: providerLabel(llmConfig()) };
}

function loadResumeProject(stored) {
  const files = readZip(Buffer.from(stored.zip));
  const source = files.get(stored.main_file)?.toString('utf8');
  if (!source) throw new Error('The saved LaTeX project is missing its main file. Upload the ZIP again.');
  return { mainFile: stored.main_file, files, source };
}

// Writes the tailored PDF and ZIP. Without a compiled PDF, a plain-text PDF is
// written so assisted apply still has a file, and the report says so.
async function saveLatexArtifacts(base, tailored, mainFile) {
  const zipPath = path.join(dataDirectory, `${base}.zip`);
  await writeFile(zipPath, tailored.zip);
  let pdfPath = path.join(dataDirectory, `${base}.pdf`);
  if (tailored.pdf) await writeFile(pdfPath, tailored.pdf);
  else pdfPath = await createCvPdf(latexToText(tailored.source), `${base}.pdf`);
  return {
    zipPath, pdfPath,
    report: {
      mainFile,
      summary: tailored.summary || '',
      applied: tailored.applied.map((edit) => ({ reason: edit.reason, find: edit.find.slice(0, 200), replace: edit.replace.slice(0, 200) })),
      rejected: tailored.rejected,
      warnings: tailored.warnings,
      fallback: tailored.fallback,
      repairs: tailored.repairs.length,
      compile: tailored.compile,
      plainPdf: !tailored.pdf,
    },
  };
}

async function rebuildCv(application, tailoredCv) {
  if (application.cv_format !== 'latex') {
    return { pdfPath: await createCvPdf(tailoredCv, application.pdf_path), report: null };
  }
  const previous = parseJson(application.latex_report) || {};
  const zipFile = path.join(dataDirectory, path.basename(application.latex_zip_path));
  const files = readZip(await readFile(zipFile));
  const mainFile = previous.mainFile && files.has(previous.mainFile) ? previous.mainFile : [...files.keys()].find((name) => name.endsWith('.tex'));
  if (!/\\begin\{document\}/.test(tailoredCv)) throw Object.assign(new Error('The LaTeX source must keep \\begin{document}'), { status: 400 });
  files.set(mainFile, Buffer.from(tailoredCv, 'utf8'));
  const result = await compileLatex(files, mainFile);
  await writeFile(zipFile, writeZip(files));
  const pdfTarget = path.join(dataDirectory, path.basename(application.pdf_path));
  let pdfPath = pdfTarget;
  if (result.ok) await writeFile(pdfTarget, result.pdf);
  else pdfPath = await createCvPdf(latexToText(tailoredCv), path.basename(application.pdf_path));
  return {
    pdfPath,
    report: {
      ...previous, mainFile, editedByYou: true, plainPdf: !result.ok,
      compile: { ok: result.ok, engine: result.engine, errors: result.errors || [], missingEngine: Boolean(result.missingEngine) },
    },
  };
}

function parseJson(value) {
  try { return value ? JSON.parse(value) : null; } catch { return null; }
}

// One scan at a time, whether a person or the timer asked for it.
async function scanAllSources() {
  if (scanRunning) return scanRunning;
  scanRunning = (async () => {
    const sources = listSources().filter((source) => source.active);
    const profile = getProfile();
    const settled = await Promise.allSettled(sources.map(async (source) => {
      const jobs = await scanSource(source);
      for (const job of jobs) {
        if (!job.url || !job.description) continue;
        upsertJob(job, rankJob(profile, job));
      }
      return { source: `${source.type}:${source.slug}`, count: jobs.length };
    }));
    const results = settled.map((result, index) => {
      const target = `${sources[index].type}:${sources[index].slug}`;
      if (result.status === 'fulfilled') {
        resolveFailures({ stage: 'scan', target });
        return result.value;
      }
      recordFailure({ stage: 'scan', target, reason: result.reason.message });
      return { source: target, error: result.reason.message };
    });
    const ranking = await rerankOpenJobs();
    if (ranking) results.push(ranking);
    return results;
  })();
  try {
    return await scanRunning;
  } finally {
    scanRunning = null;
  }
}

function httpError(status, message, extra = {}) {
  return Object.assign(new Error(message), { status, ...extra });
}

async function prepareApplication(job) {
  try {
    const application = await prepareApplicationUntracked(job);
    resolveFailures({ stage: 'prepare', jobId: job.id });
    return application;
  } catch (error) {
    if (error.status !== 409 && !error.setup) recordFailure({ stage: 'prepare', target: `${job.company}: ${job.title}`, url: job.url, jobId: job.id, reason: error.message });
    throw error;
  }
}

async function prepareApplicationUntracked(job) {
  if (!job.description.trim()) throw httpError(400, 'This posting has no job description. Review the original posting manually; a draft cannot be prepared.');
  const profile = getProfile();
  if (profile.cv_text.length < 50) throw httpError(400, 'Add your CV in Profile before preparing a draft', { setup: true });
  const existing = getApplicationForJob(job.id);
  if (existing) throw httpError(409, `This job already has a ${existing.status} application`, { applicationId: existing.id });
  const key = duplicateKey(job);
  const twin = listJobs().find((other) => other.id !== job.id && other.application_id && duplicateKey(other) === key);
  if (twin) throw httpError(409, `You already have a ${twin.application_status} application for what looks like the same role (${twin.company}, ${twin.title}, from ${twin.source})`, { applicationId: twin.application_id });
  // Keyed by role, so two listings of the same role can't be drafted at once.
  if (preparing.has(key)) throw httpError(409, 'This job, or the same role from another board, is already being prepared');
  preparing.add(key);
  try {
    const stored = getResumeProject();
    if (stored) {
      const project = loadResumeProject(stored);
      // One model call writes the resume edits and both letters.
      const tailored = await tailorLatexProject(project, profile, job, { withLetters: true, styleGuide: styleGuide() });
      const { letters } = tailored;
      const artifacts = await saveLatexArtifacts(randomUUID(), tailored, project.mainFile);
      const atsCheck = await inspectCvPdf(artifacts.pdfPath, profile);
      const created = createApplication(job.id, { ...letters, tailoredCv: tailored.source }, path.basename(artifacts.pdfPath), atsCheck, {
        zipPath: path.basename(artifacts.zipPath), report: artifacts.report,
      });
      setApplicationExtras(created.id, {
        resumeVersion: `latex:${shortHash(stored.zip)}`,
        qualityCheck: checkResumeQuality(latexToText(project.source), latexToText(tailored.source), job, `${letters.coverLetter}\n${letters.recruiterMessage}`),
      });
      return getApplication(created.id);
    }
    const draft = await createDraft(profile, job, { styleGuide: styleGuide() });
    const pdfPath = await createCvPdf(draft.tailoredCv, `${randomUUID()}.pdf`);
    const atsCheck = await inspectCvPdf(pdfPath, profile);
    const created = createApplication(job.id, draft, path.basename(pdfPath), atsCheck);
    setApplicationExtras(created.id, {
      resumeVersion: `cv:${shortHash(profile.cv_text)}`,
      qualityCheck: checkResumeQuality(profile.cv_text, draft.tailoredCv, job, `${draft.coverLetter}\n${draft.recruiterMessage}`),
    });
    return getApplication(created.id);
  } finally {
    preparing.delete(key);
  }
}

async function runAssist(application) {
  // A job link from a feed must not point Chrome (with your details) at this computer or your network.
  if (process.env.PROOFLOOP_ALLOW_LOCAL_PORTALS !== '1') {
    const host = new URL(application.url).hostname.replace(/^\[|\]$/g, '');
    const addresses = await lookup(host, { all: true }).catch(() => []);
    if (!addresses.length || addresses.some((entry) => isPrivateAddress(entry.address))) {
      throw httpError(400, 'This application link points at this computer or a private network, so ProofLoop will not open it. Open it yourself if you trust it.');
    }
  }
  let result;
  try {
    result = await assistApplication(application, getProfile(), path.join(dataDirectory, path.basename(application.pdf_path)), {
      credentialFor,
      // A CAPTCHA keeps the tab open and waits for you to solve it, then carries on.
      waitForHumanMs: Number(process.env.ASSIST_CHALLENGE_WAIT_MS ?? 120000),
      onChallenge: (challenge) => console.log(`Waiting for you: ${challenge.label} on ${application.company} (${application.title}). Solve it in the Chrome tab.`),
    });
  } catch (error) {
    recordApplicationEvent(application.id, 'assist_failed', 'Browser assistance failed. No submission was recorded.');
    recordFailure({ stage: 'assist', target: `${application.company}: ${application.title}`, url: application.url, applicationId: application.id, reason: `Browser assistance failed: ${error.message}` });
    throw error;
  }
  if (result.paused) {
    recordFailure({ stage: result.paused === 'login-failed' ? 'login' : 'assist', target: `${application.company}: ${application.title}`, url: application.url, applicationId: application.id, reason: `${PAUSE_REASONS[result.paused] || `Paused: ${result.paused}`}${result.challenge && result.challenge !== 'code' ? ` (${result.challenge})` : ''}` });
  } else {
    // A clean run settles earlier pauses and failed sign-ins for this application.
    resolveFailures({ applicationId: application.id });
  }
  recordApplicationEvent(application.id, result.paused ? 'assist_paused' : 'assist_opened', result.paused
    ? `Paused: ${result.paused}${result.challenge ? ` (${result.challenge})` : ''}. No submission was recorded.`
    : `${result.filledFields} fields filled; ${result.cvAttached ? 'CV attached' : 'no new attachment'}. Submission remains manual.`);
  return result;
}

function shortHash(value) {
  return createHash('sha256').update(value || '').digest('hex').slice(0, 8);
}

function qualityFor(application, draft) {
  const job = getJob(application.job_id);
  const letters = `${draft.coverLetter}\n${draft.recruiterMessage}`;
  if (application.cv_format === 'latex') {
    const stored = getResumeProject();
    const base = stored ? loadResumeProject(stored).source : '';
    return checkResumeQuality(base ? latexToText(base) : getProfile().cv_text, latexToText(draft.tailoredCv), job, letters);
  }
  return checkResumeQuality(getProfile().cv_text, draft.tailoredCv, job, letters);
}

// Re-scores open jobs with the local embedding model; quiet when it is off.
async function rerankOpenJobs({ force = false } = {}) {
  const config = semanticConfig();
  if (!config.enabled && !force) return null;
  const jobs = listJobs().filter((job) => job.status === 'new' && String(job.description || '').trim()).slice(0, 500);
  const result = await semanticRank(getProfile(), jobs, { config: force ? { ...config, enabled: true } : config });
  if (!result.ok) return { source: 'Smart ranking', error: result.reason };
  for (const item of result.ranked) setJobScores(item.id, item);
  return { source: 'Smart ranking', count: result.ranked.length };
}
