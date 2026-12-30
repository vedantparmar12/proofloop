import { htmlToText } from './connectors.js';
import { safeGet, searchConfig, searchWeb } from './research.js';
import { BotCheckError, classifyChallenge } from './challenge.js';

// Wide discovery: find which job platform a company uses from its own site,
// read schema.org JobPosting data from any career page, and find company
// boards through web search. Polite by design: robots.txt is obeyed, each
// host gets a pause between requests, and page counts are capped.

export const USER_AGENT = 'ProofLoopBot/0.2 (personal job search; respects robots.txt)';
const CAREER_WORDS = /career|jobs?\b|join[-\s]?us|openings|positions|vacanc|work[-\s]?with[-\s]?us|hiring/i;
const MAX_PAGES_PER_COMPANY = 6;
const MAX_HTML = 3 * 1024 * 1024;

const ATS_PATTERNS = [
  { type: 'greenhouse', pattern: /https?:\/\/(?:boards|job-boards)(?:\.eu)?\.greenhouse\.io\/(?:embed\/job_board\?for=)?([a-z0-9_-]+)/gi },
  { type: 'greenhouse', pattern: /https?:\/\/boards-api\.greenhouse\.io\/v1\/boards\/([a-z0-9_-]+)/gi },
  { type: 'lever', pattern: /https?:\/\/jobs\.(?:eu\.)?lever\.co\/([a-z0-9_-]+)/gi },
  { type: 'ashby', pattern: /https?:\/\/jobs\.ashbyhq\.com\/([a-z0-9_.-]+)/gi },
  { type: 'workable', pattern: /https?:\/\/apply\.workable\.com\/([a-z0-9_-]+)/gi },
  { type: 'smartrecruiters', pattern: /https?:\/\/(?:jobs|careers)\.smartrecruiters\.com\/([a-z0-9_-]+)/gi },
  { type: 'workday', pattern: /https?:\/\/([a-z0-9-]+)\.(wd\d{1,3})\.myworkdayjobs\.com\/(?:[a-z]{2}-[A-Z]{2}\/)?([A-Za-z0-9_-]+)/g },
];
const NOT_SLUGS = new Set(['embed', 'api', 'v1', 'jobs', 'j', 'careers', 'search', 'login', 'wday']);

/** Finds job-platform boards linked from a page or listed in search results. */
export function detectAts(text) {
  const found = new Map();
  for (const { type, pattern } of ATS_PATTERNS) {
    for (const match of String(text).matchAll(pattern)) {
      // Greenhouse and Lever slugs are lowercase; other platforms can be case-sensitive.
      const slug = type === 'workday' ? `${match[1].toLowerCase()}|${match[2].toLowerCase()}|${match[3]}`
        : ['greenhouse', 'lever'].includes(type) ? match[1].toLowerCase() : match[1];
      if (type !== 'workday' && NOT_SLUGS.has(slug.toLowerCase())) continue;
      if (type === 'workday' && ['wday', 'login'].includes(match[3].toLowerCase())) continue;
      found.set(`${type}:${slug}`, { type, slug });
    }
  }
  return [...found.values()];
}

/** Reads schema.org JobPosting entries, the format Google for Jobs uses. */
export function extractJsonLdJobs(html, pageUrl, now = new Date()) {
  const jobs = [];
  const blocks = String(html).matchAll(/<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi);
  for (const [, raw] of blocks) {
    let data;
    try { data = JSON.parse(raw.trim().replace(/^<!--|-->$/g, '')); } catch { continue; }
    const queue = Array.isArray(data) ? [...data] : [data];
    while (queue.length) {
      const item = queue.shift();
      if (!item || typeof item !== 'object') continue;
      if (Array.isArray(item['@graph'])) queue.push(...item['@graph']);
      const types = [].concat(item['@type'] || []);
      if (!types.includes('JobPosting')) continue;
      if (item.validThrough && Date.parse(item.validThrough) < now.getTime()) continue;
      const url = absolute(item.url || item.sameAs, pageUrl) || pageUrl;
      const places = [].concat(item.jobLocation || []).map((place) => {
        const address = place?.address || {};
        return [address.addressLocality, address.addressRegion, typeof address.addressCountry === 'object' ? address.addressCountry?.name : address.addressCountry].filter(Boolean).join(', ');
      }).filter(Boolean);
      if (item.jobLocationType === 'TELECOMMUTE') places.push('Remote');
      const identifier = typeof item.identifier === 'object' ? item.identifier?.value : item.identifier;
      jobs.push({
        source: 'careers',
        sourceJobId: String(identifier || url).slice(0, 300),
        company: String(item.hiringOrganization?.name || new URL(pageUrl).hostname.replace(/^www\./, '')),
        title: String(item.title || 'Untitled role').slice(0, 300),
        location: [...new Set(places)].join(' · '),
        url,
        description: htmlToText(String(item.description || '')),
        postedAt: item.datePosted || null,
      });
    }
  }
  return jobs;
}

function absolute(value, base) {
  if (!value || typeof value !== 'string') return null;
  try {
    const url = new URL(value, base);
    return ['http:', 'https:'].includes(url.protocol) ? url.href : null;
  } catch {
    return null;
  }
}

/** robots.txt rules for our user agent (or *), longest match wins. */
export function parseRobots(text) {
  const groups = [];
  let current = null;
  let lastWasAgent = false;
  for (const rawLine of String(text).split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '').trim();
    const match = line.match(/^([a-z-]+)\s*:\s*(.*)$/i);
    if (!match) continue;
    const key = match[1].toLowerCase();
    const value = match[2].trim();
    if (key === 'user-agent') {
      if (!lastWasAgent) { current = { agents: [], rules: [] }; groups.push(current); }
      current.agents.push(value.toLowerCase());
      lastWasAgent = true;
    } else {
      lastWasAgent = false;
      if (current && (key === 'allow' || key === 'disallow')) current.rules.push({ allow: key === 'allow', path: value });
      if (current && key === 'crawl-delay' && Number(value) > 0) current.crawlDelay = Number(value);
    }
  }
  const mine = groups.filter((group) => group.agents.some((agent) => agent !== '*' && 'proofloopbot'.includes(agent)));
  const chosen = mine.length ? mine : groups.filter((group) => group.agents.includes('*'));
  const rules = chosen.flatMap((group) => group.rules).filter((rule) => rule.path);
  const crawlDelay = Math.max(0, ...chosen.map((group) => group.crawlDelay || 0));
  return {
    crawlDelay,
    allows(pathname) {
      let best = null;
      for (const rule of rules) {
        const regex = new RegExp(`^${rule.path.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\\\$$/, '$')}`);
        if (regex.test(pathname) && (!best || rule.path.length > best.path.length || (rule.path.length === best.path.length && rule.allow))) best = rule;
      }
      return !best || best.allow;
    },
  };
}

/** Fetch helper shared by discovery: robots.txt, a per-host pause, size cap. */
export function createPoliteClient(options = {}) {
  const robots = new Map();
  const lastHit = new Map();
  const minDelayMs = options.minDelayMs ?? 2000;
  const sleep = options.sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const get = (url, accept) => safeGet(url, { ...options, userAgent: USER_AGENT, accept });

  async function wait(host, crawlDelay = 0) {
    const gap = Math.max(minDelayMs, Math.min(crawlDelay, 30) * 1000);
    const since = Date.now() - (lastHit.get(host) || 0);
    if (lastHit.has(host) && since < gap) await sleep(gap - since);
    lastHit.set(host, Date.now());
  }

  async function rulesFor(url) {
    if (!robots.has(url.origin)) {
      robots.set(url.origin, (async () => {
        try {
          await wait(url.host);
          const { response } = await get(`${url.origin}/robots.txt`, 'text/plain');
          if (response.status >= 400 && response.status < 500) return parseRobots('');
          if (!response.ok) return parseRobots('User-agent: *\nDisallow: /');
          return parseRobots((await response.text()).slice(0, 500000));
        } catch {
          return parseRobots('');
        }
      })());
    }
    return robots.get(url.origin);
  }

  return {
    async html(rawUrl) {
      const url = new URL(rawUrl);
      const rules = await rulesFor(url);
      if (!rules.allows(url.pathname + url.search)) throw Object.assign(new Error('robots.txt asks crawlers not to read this page'), { code: 'robots' });
      await wait(url.host, rules.crawlDelay);
      const { response, url: finalUrl } = await get(url.href, 'text/html');
      if (response.status === 429) throw Object.assign(new Error('The site is rate limiting requests'), { code: 'rate_limited' });
      if (!response.ok) throw new Error(`The page returned ${response.status}`);
      if (!/html/i.test(response.headers.get('content-type') || '')) throw new Error('Not an HTML page');
      const html = (await response.text()).slice(0, MAX_HTML);
      // Some bot checks answer 200 with a challenge page instead of content.
      const challenge = classifyChallenge({ html, status: response.status });
      if (challenge && !/<script[^>]+application\/ld\+json/i.test(html)) throw new BotCheckError(finalUrl.href, challenge);
      return { url: finalUrl.href, html };
    },
  };
}

function careerLinks(html, pageUrl) {
  const links = [];
  for (const match of String(html).matchAll(/<a\b[^>]*href=["']([^"'#]+)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
    const href = absolute(match[1], pageUrl);
    if (!href) continue;
    const text = match[2].replace(/<[^>]+>/g, ' ');
    if (CAREER_WORDS.test(href) || CAREER_WORDS.test(text)) links.push(href);
  }
  return [...new Set(links)];
}

/**
 * Reads a company's own site: the given page, common career paths, and
 * career-looking links on the same site. Returns boards and any jobs found.
 */
export async function discoverCompany(input, options = {}) {
  const client = options.client || createPoliteClient(options);
  const start = normaliseStart(input);
  const site = new URL(start);
  const queue = [start, `${site.origin}/careers`, `${site.origin}/jobs`];
  const seen = new Set();
  const sources = new Map();
  const jobs = new Map();
  const careerPages = new Set();
  const notes = [];
  while (queue.length && seen.size < MAX_PAGES_PER_COMPANY) {
    const next = queue.shift();
    const key = next.replace(/\/+$/, '');
    if (seen.has(key)) continue;
    seen.add(key);
    let page;
    try {
      page = await client.html(next);
    } catch (error) {
      if (error.code === 'rate_limited') { notes.push(`${new URL(next).host} is rate limiting; stopped early.`); break; }
      if (error.code === 'bot_check') { notes.push(error.message); break; }
      if (next === start || error.code === 'robots') notes.push(`${next}: ${error.message}`);
      continue;
    }
    for (const board of detectAts(page.html)) sources.set(`${board.type}:${board.slug}`, board);
    const found = extractJsonLdJobs(page.html, page.url);
    if (found.length) careerPages.add(page.url);
    for (const job of found) jobs.set(job.sourceJobId, job);
    for (const link of careerLinks(page.html, page.url)) {
      const url = new URL(link);
      if (detectAts(link).length) continue;
      if (sameSite(url.hostname, site.hostname)) queue.push(link);
    }
  }
  return { input, sources: [...sources.values()], careerPages: [...careerPages], jobs: [...jobs.values()], pagesRead: seen.size, notes };
}

function normaliseStart(input) {
  const value = String(input || '').trim();
  if (!value) throw new Error('Enter a company website');
  const withScheme = /^https?:\/\//i.test(value) ? value : `https://${value}`;
  const url = new URL(withScheme);
  if (!url.hostname.includes('.')) throw new Error(`"${value}" is not a website address`);
  return url.href;
}

function sameSite(host, base) {
  const strip = (value) => value.toLowerCase().replace(/^www\./, '');
  const a = strip(host);
  const b = strip(base);
  return a === b || a.endsWith(`.${b}`) || b.endsWith(`.${a}`);
}

/** Scans a career page source for schema.org postings. */
export async function scanCareerPage(pageUrl, options = {}) {
  const client = options.client || createPoliteClient(options);
  const page = await client.html(pageUrl);
  return extractJsonLdJobs(page.html, page.url);
}

const SEARCH_SITES = ['boards.greenhouse.io', 'jobs.lever.co', 'jobs.ashbyhq.com', 'apply.workable.com', 'jobs.smartrecruiters.com', 'myworkdayjobs.com'];

/** Uses web search to find company boards on each job platform for a role. */
export async function findBoardsBySearch(role, location = '', options = {}) {
  const search = options.searchWeb || ((query) => searchWeb(query, options));
  if (!options.searchWeb && (options.searchConfig || searchConfig()).provider === 'none') await searchWeb('', options);
  const boards = new Map();
  const notes = [];
  for (const site of SEARCH_SITES) {
    try {
      const results = await search(`site:${site} "${role}" ${location}`.trim());
      for (const result of results) {
        for (const board of detectAts(result.url)) boards.set(`${board.type}:${board.slug}`, board);
      }
    } catch (error) {
      if (error.status === 400) throw error;
      notes.push(`${site}: ${error.message}`);
      if (error.status === 429) break;
    }
  }
  return { boards: [...boards.values()], notes };
}
