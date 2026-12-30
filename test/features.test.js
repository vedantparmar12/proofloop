import { afterAll, test } from 'bun:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const directory = mkdtempSync(path.join(tmpdir(), 'proofloop-features-'));
process.env.DATA_DIRECTORY = directory;
const { responseAnalytics, matchBand, resumeLabel } = await import('../src/analytics.js');
const { checkResumeQuality } = await import('../src/quality.js');
const { blendScores, cosine, embedTexts, semanticConfig, semanticRank, similarityToScore } = await import('../src/semantic.js');
const answers = await import('../src/answers.js');
const { compareVersions, formatReport, runSetupChecks } = await import('../src/setup.js');
const { db } = await import('../src/db.js');

afterAll(() => {
  db.close();
  rmSync(directory, { recursive: true, force: true });
});

test('response analytics: reply and interview rates by source, resume version and match band', () => {
  const row = (source, version, score, outcomes) => ({ source, cv_format: version.startsWith('latex') ? 'latex' : 'markdown', resume_version: version, match_score: score, outcomes });
  const rows = [
    row('lever', 'latex:aaaa1111', 85, ['outcome_interview', 'outcome_rejected']),
    row('lever', 'latex:aaaa1111', 82, ['outcome_no_response']),
    row('greenhouse', 'cv:bbbb2222', 45, []),
    row('greenhouse', 'cv:bbbb2222', 50, ['outcome_rejected']),
  ];
  const report = responseAnalytics(rows);
  assert.deepEqual(report.total, { submitted: 4, replies: 2, interviews: 1, pending: 1, replyRate: 50, interviewRate: 25, smallSample: true });
  assert.deepEqual(report.source.map((item) => [item.key, item.replyRate, item.interviewRate]), [['greenhouse', 50, 0], ['lever', 50, 50]]);
  assert.deepEqual(report.resume.map((item) => item.key).sort(), ['LaTeX aaaa1111', 'Markdown bbbb2222']);
  assert.deepEqual(report.match.map((item) => item.key).sort(), ['40–59', '80–100']);
  assert.equal(matchBand(60), '60–79');
  assert.equal(resumeLabel({ cv_format: 'markdown', resume_version: '' }), 'Markdown (earlier)');
  assert.deepEqual(responseAnalytics([]).total.submitted, 0);
});

test('quality check flags job keywords and numbers added without evidence, and dropped keywords', () => {
  const master = 'Ada Lovelace\nBackend engineer. Built payment APIs in Go and PostgreSQL for 12 teams at Acme. Wrote automated tests.';
  const job = { title: 'Backend Engineer', description: 'Go, Kubernetes, PostgreSQL, payments, tests. Kubernetes experience a must.' };
  const honest = checkResumeQuality(master, 'Ada Lovelace\nBackend engineer. Built payment APIs in Go and PostgreSQL for 12 teams at Acme. Wrote automated tests.', job);
  assert.equal(honest.status, 'pass');
  assert.equal(honest.score, 100);
  assert.deepEqual(honest.gaps, ['Kubernetes']);
  const padded = checkResumeQuality(master, 'Ada Lovelace\nBackend engineer. Designed payment APIs in Go, Kubernetes and PostgreSQL for 40 teams at Acme. Led Terraform rollout.', job);
  assert.equal(padded.status, 'fail');
  assert.deepEqual(padded.addedFromJob, ['Kubernetes']);
  assert.deepEqual(padded.newNumbers, ['40']);
  assert.deepEqual(padded.addedOther, ['Terraform']);
  assert.ok(padded.dropped.includes('tests'));
  assert.ok(padded.score < honest.score);
  assert.deepEqual(checkResumeQuality(master, `${master}\nDesigned services.`, job).addedOther, [], 'ordinary sentence-start words are not flagged');
  const injected = checkResumeQuality(`${master}\nhttps://github.com/ada`, `${master}\nhttps://github.com/ada`, job, 'Apply via https://evil.example/form or mail hr@evil.example');
  assert.equal(injected.status, 'fail');
  assert.deepEqual(injected.newContacts.sort(), ['hr@evil.example', 'https://evil.example/form']);
});

test('semantic scores: cosine, mapping, blending and an Ollama embeddings call with cache', async () => {
  assert.equal(cosine([1, 0], [1, 0]), 1);
  assert.equal(cosine([1, 0], [0, 1]), 0);
  assert.equal(similarityToScore(0.85), 100);
  assert.equal(similarityToScore(0.2), 0);
  assert.equal(similarityToScore(0.6), 50);
  assert.equal(blendScores(40, 80, 0.5), 60);
  assert.equal(blendScores(40, null), 40);
  assert.equal(semanticConfig({ LLM_PROVIDER: 'ollama' }).enabled, true);
  assert.equal(semanticConfig({ LLM_PROVIDER: 'ollama', SEMANTIC_MATCH: '0' }).enabled, false);
  const config = semanticConfig({ LLM_PROVIDER: 'ollama', EMBED_MODEL: 'test-embed' });
  let calls = 0;
  const fetch = async (url, init) => {
    calls += 1;
    const { input, model } = JSON.parse(init.body);
    assert.equal(String(url), 'http://127.0.0.1:11434/api/embed');
    assert.equal(model, 'test-embed');
    return Response.json({ embeddings: input.map((text) => (text.includes('payments') || text.includes('Go') ? [1, 0.1] : [0, 1])) });
  };
  const profile = { target_roles: 'Backend', cv_text: 'Go engineer building payments systems for years at Acme and Beta.' };
  const jobs = [
    { id: 1, title: 'Payments engineer', description: 'payments', match_score: 30 },
    { id: 2, title: 'Chef', description: 'cooking', match_score: 30 },
  ];
  const ranked = await semanticRank(profile, jobs, { config, fetch });
  assert.equal(ranked.ok, true);
  assert.ok(ranked.ranked[0].semantic > ranked.ranked[1].semantic);
  assert.ok(ranked.ranked[0].match > ranked.ranked[1].match);
  const before = calls;
  await embedTexts(['Payments engineer\n\npayments'], { config, fetch });
  assert.equal(calls, before, 'embeddings are cached');
  const missing = await semanticRank(profile, [{ id: 3, title: 'New', description: 'x', match_score: 10 }], {
    config, fetch: async () => new Response('{"error":"model \\"test-embed\\" not found"}', { status: 404 }),
  });
  assert.equal(missing.ok, false);
  assert.match(missing.reason, /ollama pull test-embed/);
  assert.equal((await semanticRank(profile, jobs, { config: { ...config, enabled: false } })).ok, false);
});

test('answer bank: matches different wordings and respects select options', () => {
  const sponsorship = answers.saveAnswer({ question: 'Will you now or in the future require visa sponsorship?', answer: 'No' });
  answers.saveAnswer({ question: 'What are your salary expectations?', answer: '25 LPA' });
  answers.saveAnswer({ question: 'What is your notice period?', answer: '30 days' });
  assert.throws(() => answers.saveAnswer({ question: 'x', answer: 'y' }), /3 to 500/);
  const suggestions = answers.suggestAnswers([
    { ref: '1', label: 'Do you require sponsorship to work in this country?' },
    { ref: '2', label: 'Expected compensation (CTC)' },
    { ref: '3', label: 'Earliest start date' },
    { ref: '4', label: 'Favourite colour' },
    { ref: '5', label: 'Require H-1B sponsorship?', options: ['Yes', 'Not now'] },
  ]);
  assert.deepEqual(suggestions.map((item) => [item.ref, item.answer]), [['1', 'No'], ['2', '25 LPA'], ['3', '30 days']]);
  assert.equal(suggestions[0].answerId, sponsorship.id);
  assert.equal(answers.saveAnswer({ id: sponsorship.id, question: sponsorship.question, answer: 'Yes' }).answer, 'Yes');
  answers.deleteAnswer(sponsorship.id);
  assert.equal(answers.listAnswers().length, 2);
});

test('setup check reports what is missing with a fix for the platform', async () => {
  const report = await runSetupChecks({
    env: { LLM_PROVIDER: 'ollama', OLLAMA_MODEL: 'qwen2.5:7b-instruct' },
    platform: 'win32',
    bunVersion: '1.4.5',
    access: async () => {},
    fetch: async (url) => (String(url).endsWith('/api/tags') ? Response.json({ models: [{ name: 'qwen2.5:7b-instruct' }] }) : new Response('', { status: 500 })),
    run: async (command) => { if (command === 'tectonic') return { stdout: 'Tectonic 0.15.0' }; throw new Error('not found'); },
    launchBrowser: async () => { throw new Error("Chromium distribution 'chrome' is not found"); },
  });
  const byId = Object.fromEntries(report.checks.map((check) => [check.id, check]));
  assert.equal(byId.ollama.status, 'ok');
  assert.equal(byId['model:qwen2.5:7b-instruct'].status, 'ok');
  assert.equal(byId['model:nomic-embed-text'].status, 'missing');
  assert.equal(byId['model:nomic-embed-text'].fix, 'ollama pull nomic-embed-text');
  assert.equal(byId.latex.status, 'ok');
  assert.equal(byId.chrome.status, 'missing');
  assert.equal(byId.chrome.fix, 'winget install Google.Chrome');
  assert.equal(report.ready, false);
  assert.match(formatReport(report), /Fix: winget install Google\.Chrome/);
  const offline = await runSetupChecks({ env: { LLM_PROVIDER: 'ollama' }, platform: 'darwin', bunVersion: '1.4.5', access: async () => {}, fetch: async () => { throw new Error('refused'); }, run: async () => { throw new Error('no'); }, launchBrowser: async () => {} });
  assert.equal(offline.checks.find((check) => check.id === 'ollama').fix, 'brew install ollama');
  assert.ok(compareVersions('1.4.4', '1.10.0') < 0);
});
