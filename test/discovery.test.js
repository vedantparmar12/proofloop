import { test } from 'bun:test';
import assert from 'node:assert/strict';
import { createPoliteClient, detectAts, discoverCompany, extractJsonLdJobs, findBoardsBySearch, parseRobots } from '../src/discovery.js';
import { normaliseSourceSlug, scanWorkday } from '../src/connectors.js';

const publicLookup = async () => [{ address: '93.184.216.34' }];

test('detects job platforms from links on a page', () => {
  const html = `<a href="https://boards.greenhouse.io/acme">Jobs</a> <a href="https://jobs.lever.co/acme-labs/123">x</a>
    <iframe src="https://boards.greenhouse.io/embed/job_board?for=acme"></iframe> <a href="https://jobs.ashbyhq.com/acme.ai">a</a>
    <a href="https://acme.wd5.myworkdayjobs.com/en-US/External">w</a> <a href="https://apply.workable.com/acme/">w</a>
    <a href="https://jobs.smartrecruiters.com/AcmeCorp/744">s</a> <a href="https://boards.greenhouse.io/embed/x">skip</a>`;
  assert.deepEqual(detectAts(html).map((board) => `${board.type}:${board.slug}`).sort(), [
    'ashby:acme.ai', 'greenhouse:acme', 'lever:acme-labs', 'smartrecruiters:AcmeCorp', 'workable:acme', 'workday:acme|wd5|External',
  ]);
});

test('reads schema.org JobPosting data, including @graph, and skips expired postings', () => {
  const html = `<script type="application/ld+json">{"@graph":[{"@type":"Organization"},{"@type":"JobPosting","title":"Backend Engineer",
    "description":"<p>Build <b>APIs</b></p>","identifier":{"value":"BE-1"},"hiringOrganization":{"name":"Acme"},
    "jobLocation":[{"address":{"addressLocality":"Pune","addressCountry":"IN"}}],"url":"/jobs/be-1","datePosted":"2026-12-01"}]}</script>
    <script type="application/ld+json">[{"@type":"JobPosting","title":"Old","validThrough":"2020-01-01"},{"@type":["JobPosting"],"title":"Remote QA","jobLocationType":"TELECOMMUTE"}]</script>
    <script type="application/ld+json">not json</script>`;
  const jobs = extractJsonLdJobs(html, 'https://acme.example/careers', new Date('2026-12-30'));
  assert.equal(jobs.length, 2);
  assert.deepEqual(jobs[0], {
    source: 'careers', sourceJobId: 'BE-1', company: 'Acme', title: 'Backend Engineer', location: 'Pune, IN',
    url: 'https://acme.example/jobs/be-1', description: 'Build APIs', postedAt: '2026-12-01',
  });
  assert.equal(jobs[1].location, 'Remote');
  assert.equal(jobs[1].company, 'acme.example');
});

test('follows robots.txt rules, longest match first', () => {
  const rules = parseRobots('User-agent: *\nDisallow: /private\nAllow: /private/jobs\nDisallow: /*.pdf$\nCrawl-delay: 5\n\nUser-agent: Googlebot\nDisallow: /');
  assert.equal(rules.allows('/careers'), true);
  assert.equal(rules.allows('/private/team'), false);
  assert.equal(rules.allows('/private/jobs/1'), true);
  assert.equal(rules.allows('/files/a.pdf'), false);
  assert.equal(rules.crawlDelay, 5);
  assert.equal(parseRobots('User-agent: ProofLoopBot\nDisallow: /\n\nUser-agent: *\nAllow: /').allows('/careers'), false);
});

function site(pages, robots = '') {
  const visited = [];
  const fetch = async (url) => {
    const href = String(url);
    visited.push(href);
    if (href.endsWith('/robots.txt')) return new Response(robots, { status: robots ? 200 : 404 });
    const body = pages[href];
    if (body === undefined) return new Response('missing', { status: 404, headers: { 'content-type': 'text/html' } });
    if (body === 429) return new Response('slow down', { status: 429 });
    return new Response(body, { headers: { 'content-type': 'text/html' } });
  };
  return { visited, client: createPoliteClient({ fetch, lookup: publicLookup, minDelayMs: 0 }) };
}

test('discovers boards and listings from a company site, staying on that site', async () => {
  const { client, visited } = site({
    'https://acme.example/': '<a href="/about">About</a><a href="/life/join-us">Join us</a><a href="https://other.example/careers">x</a>',
    'https://acme.example/careers': '<a href="https://jobs.lever.co/acme">All openings</a>',
    'https://acme.example/life/join-us': '<script type="application/ld+json">{"@type":"JobPosting","title":"SRE","description":"Run things","url":"https://acme.example/jobs/sre"}</script>',
  });
  const result = await discoverCompany('acme.example', { client });
  assert.deepEqual(result.sources, [{ type: 'lever', slug: 'acme' }]);
  assert.deepEqual(result.jobs.map((job) => job.title), ['SRE']);
  assert.deepEqual(result.careerPages, ['https://acme.example/life/join-us']);
  assert.ok(!visited.some((url) => url.includes('other.example')), 'other sites are not crawled');
  assert.ok(visited.filter((url) => !url.endsWith('robots.txt')).length <= 6, 'page count is capped');
});

test('skips pages robots.txt disallows and stops when a site rate limits', async () => {
  const blocked = site({ 'https://acme.example/': '<a href="https://jobs.lever.co/acme">x</a>' }, 'User-agent: *\nDisallow: /');
  const result = await discoverCompany('https://acme.example/', { client: blocked.client });
  assert.equal(result.sources.length, 0);
  assert.match(result.notes[0], /robots\.txt/);
  assert.equal(blocked.visited.filter((url) => !url.endsWith('robots.txt')).length, 0);
  const limited = site({ 'https://acme.example/': 429 });
  assert.match((await discoverCompany('acme.example', { client: limited.client })).notes[0], /rate limiting/);
  await assert.rejects(discoverCompany('not-a-site'), /not a website address/);
});

test('finds boards for a role through web search on each platform', async () => {
  const queries = [];
  const result = await findBoardsBySearch('Backend Engineer', 'Pune', {
    searchWeb: async (query) => {
      queries.push(query);
      return query.includes('lever') ? [{ url: 'https://jobs.lever.co/acme/1' }, { url: 'https://example.com' }] : [];
    },
  });
  assert.equal(queries.length, 6);
  assert.equal(queries[0], 'site:boards.greenhouse.io "Backend Engineer" Pune');
  assert.deepEqual(result.boards, [{ type: 'lever', slug: 'acme' }]);
});

test('normalises Workday and career-page sources and reads Workday jobs', async () => {
  assert.equal(normaliseSourceSlug('workday', 'https://acme.wd5.myworkdayjobs.com/en-US/External/job/x'), 'acme|wd5|External');
  assert.equal(normaliseSourceSlug('careers', 'acme.example/careers'), 'https://acme.example/careers');
  assert.throws(() => normaliseSourceSlug('careers', 'http://acme.example/careers'), /https/);
  assert.throws(() => normaliseSourceSlug('lever', 'https://jobs.lever.co/acme'), /slug/);
  const calls = [];
  const fetch = async (url, init = {}) => {
    calls.push([String(url), init.method || 'GET']);
    if (String(url).endsWith('/jobs')) return Response.json({ total: 1, jobPostings: [{ title: 'Analyst', externalPath: '/job/Pune/Analyst_R1', locationsText: 'Pune' }] });
    return Response.json({ jobPostingInfo: { title: 'Analyst', jobDescription: '<p>Analyse</p>', jobReqId: 'R1', externalUrl: 'https://acme.wd5.myworkdayjobs.com/External/job/Pune/Analyst_R1' } });
  };
  const [job] = await scanWorkday('acme|wd5|External', { fetch });
  assert.deepEqual(calls.map(([url, method]) => `${method} ${url}`), [
    'POST https://acme.wd5.myworkdayjobs.com/wday/cxs/acme/External/jobs',
    'GET https://acme.wd5.myworkdayjobs.com/wday/cxs/acme/External/job/Pune/Analyst_R1',
  ]);
  assert.equal(job.sourceJobId, 'R1');
  assert.equal(job.description, 'Analyse');
  assert.equal(job.url, 'https://acme.wd5.myworkdayjobs.com/External/job/Pune/Analyst_R1');
});
