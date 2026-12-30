import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeGreenhouseJob, normalizeLeverJob } from '../src/connectors.js';

test('normalizes Greenhouse content and strips markup', () => {
  const job = normalizeGreenhouseJob('example', {
    id: 42,
    title: 'Platform Engineer',
    location: { name: 'Remote' },
    absolute_url: 'https://example.test/job',
    content: '&lt;p&gt;Build &lt;strong&gt;APIs&lt;/strong&gt;.&lt;/p&gt;',
    updated_at: '2026-10-25',
  });
  assert.equal(job.sourceJobId, '42');
  assert.equal(job.company, 'example');
  assert.equal(job.description, 'Build APIs.');
});

test('normalizes Lever posting fields', () => {
  const job = normalizeLeverJob('example', {
    id: 'abc',
    text: 'Backend Engineer',
    hostedUrl: 'https://example.test/apply',
    descriptionPlain: 'Build services.',
    categories: { location: 'London', commitment: 'Full-time' },
    workplaceType: 'hybrid',
    createdAt: 1761430000000,
  });
  assert.equal(job.source, 'lever');
  assert.match(job.location, /London/);
  assert.match(job.location, /hybrid/);
  assert.equal(job.description, 'Build services.');
});

test('normalizes Ashby, Workable and SmartRecruiters postings', async () => {
  const { normalizeAshbyJob, normalizeWorkableJob, normalizeSmartRecruitersJob, scanSmartRecruiters } = await import('../src/connectors.js');
  assert.deepEqual(normalizeAshbyJob('acme', {
    id: 'a1', title: 'Engineer', location: 'Berlin', isRemote: true, employmentType: 'FullTime',
    jobUrl: 'https://jobs.ashbyhq.com/acme/a1', descriptionPlain: 'Build things', publishedAt: '2026-12-01T00:00:00Z',
  }), {
    source: 'ashby', sourceJobId: 'a1', company: 'acme', title: 'Engineer', location: 'Berlin · Remote · FullTime',
    url: 'https://jobs.ashbyhq.com/acme/a1', description: 'Build things', postedAt: '2026-12-01T00:00:00Z',
  });
  const workable = normalizeWorkableJob('acme', { shortcode: 'W1', title: 'Analyst', city: 'Pune', country: 'India', url: 'https://apply.workable.com/acme/j/W1/', description: '<p>Analyse <b>data</b></p>', published_on: '2026-12-02' }, 'Acme Ltd');
  assert.equal(workable.company, 'Acme Ltd');
  assert.equal(workable.location, 'Pune, India');
  assert.equal(workable.description, 'Analyse data');
  const calls = [];
  const fetch = async (url) => {
    calls.push(String(url));
    if (String(url).endsWith('?limit=100')) return Response.json({ content: [{ id: '9', name: 'QA', company: { identifier: 'Acme1', name: 'Acme' }, location: { city: 'Delhi', country: 'in' }, releasedDate: '2026-12-03' }] });
    return Response.json({ jobAd: { sections: { jobDescription: { text: '<p>Test apps</p>' }, qualifications: { text: '<ul><li>Selenium</li></ul>' } } }, postingUrl: 'https://jobs.smartrecruiters.com/Acme1/9-qa' });
  };
  const [smart] = await scanSmartRecruiters('Acme1', { fetch });
  assert.equal(calls.length, 2);
  assert.equal(smart.url, 'https://jobs.smartrecruiters.com/Acme1/9-qa');
  assert.match(smart.description, /Test apps[\s\S]*Selenium/);
  assert.equal(normalizeSmartRecruitersJob('x', { id: '1', name: 'A' }, null).description, '');
  await assert.rejects(scanSmartRecruiters('Acme1', { fetch: async () => new Response('', { status: 429 }) }), /rate limiting/);
});
