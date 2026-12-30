import { test } from 'bun:test';
import assert from 'node:assert/strict';
import { annotateDuplicates, assistQueue, duplicateKey, pickJobsToPrepare, prepareBatch } from '../src/queue.js';

const job = (id, extra = {}) => ({ id, company: 'Acme', title: 'Backend Engineer', location: 'Bengaluru, India', status: 'new', description: 'Go', match_score: 70, application_id: null, ...extra });

test('treats the same role on two boards as one, ignoring case and company suffixes', () => {
  assert.equal(duplicateKey(job(1)), duplicateKey(job(2, { company: 'ACME Pvt Ltd', location: 'Bengaluru' })));
  assert.notEqual(duplicateKey(job(1)), duplicateKey(job(3, { title: 'Frontend Engineer' })));
  const marked = annotateDuplicates([job(2), job(1), job(3, { title: 'Data Engineer' })]);
  assert.deepEqual(marked.map((item) => [item.id, item.duplicate_of]), [[2, 1], [1, null], [3, null]]);
});

test('picks the best open matches, skipping applied roles, duplicates, skipped and undescribed jobs', () => {
  const jobs = [
    job(1, { match_score: 90, application_id: 7 }),
    job(2, { match_score: 95 }), // duplicate of an applied role
    job(3, { title: 'SRE', match_score: 80 }),
    job(4, { title: 'SRE', match_score: 60, source: 'other' }), // duplicate of 3, lower score
    job(5, { title: 'Data', match_score: 85, status: 'skipped' }),
    job(6, { title: 'ML', match_score: 75, description: ' ' }),
    job(7, { title: 'QA', match_score: 40 }),
  ];
  assert.deepEqual(pickJobsToPrepare(jobs, { minScore: 50, limit: 5 }).map((item) => item.id), [3]);
  assert.equal(pickJobsToPrepare(Array.from({ length: 30 }, (_, index) => job(index + 1, { title: `Role ${index}` })), { limit: 50 }).length, 10);
});

test('batch prepare keeps going after one bad job but stops when the model is down', async () => {
  const flaky = await prepareBatch([job(1), job(2), job(3)], async (item) => {
    if (item.id === 2) throw new Error('incomplete reply');
    return { id: item.id * 10 };
  });
  assert.deepEqual(flaky.prepared.map((item) => item.applicationId), [10, 30]);
  assert.equal(flaky.stopped, null);
  const offline = await prepareBatch([job(1), job(2)], async () => { throw Object.assign(new Error('Ollama is not reachable'), { code: 'unreachable' }); });
  assert.equal(offline.failed.length, 1);
  assert.match(offline.stopped, /not reachable/);
});

test('assist queue waits between portals on one host and stops at a CAPTCHA', async () => {
  const waits = [];
  const opened = [];
  const apps = [
    { id: 1, company: 'A', title: 'X', url: 'https://jobs.example.com/1' },
    { id: 2, company: 'B', title: 'Y', url: 'https://jobs.example.com/2' },
    { id: 3, company: 'C', title: 'Z', url: 'https://other.example.com/3' },
    { id: 4, company: 'D', title: 'W', url: 'https://more.example.com/4' },
  ];
  const result = await assistQueue(apps, async (application) => {
    opened.push(application.id);
    return application.id === 3 ? { paused: 'login-or-captcha' } : { filledFields: 3, cvAttached: true };
  }, { hostDelayMs: 5000, sleep: async (ms) => { waits.push(ms); } });
  assert.deepEqual(opened, [1, 2, 3], 'nothing after the CAPTCHA is opened');
  assert.equal(waits.length, 1);
  assert.ok(waits[0] > 4000);
  assert.equal(result.done.length, 2);
  assert.equal(result.stoppedAt.applicationId, 3);
  assert.match(result.stoppedAt.message, /complete a CAPTCHA in the Chrome tab\. Then select Continue queue/);
});
