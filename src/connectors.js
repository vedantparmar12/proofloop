import { convert } from 'html-to-text';

export const SOURCE_TYPES = ['greenhouse', 'lever', 'ashby', 'workable', 'smartrecruiters', 'workday', 'careers'];

/** Checks and tidies a source identifier for its platform. */
export function normaliseSourceSlug(type, value) {
  const slug = String(value || '').trim();
  if (type === 'careers') {
    const url = new URL(/^https?:\/\//i.test(slug) ? slug : `https://${slug}`);
    if (url.protocol !== 'https:' || url.username || url.password || !url.hostname.includes('.')) throw new Error('A career page must be an https address');
    return url.href;
  }
  if (type === 'workday') {
    const match = slug.match(/^([a-z0-9-]+)\|(wd\d{1,3})\|([A-Za-z0-9_-]+)$/i) || slug.match(/^https?:\/\/([a-z0-9-]+)\.(wd\d{1,3})\.myworkdayjobs\.com\/(?:[a-z]{2}-[A-Z]{2}\/)?([A-Za-z0-9_-]+)/i);
    if (!match) throw new Error('A Workday source is its careers address, like https://acme.wd5.myworkdayjobs.com/External');
    return `${match[1].toLowerCase()}|${match[2].toLowerCase()}|${match[3]}`;
  }
  if (!/^[a-zA-Z0-9_.-]{1,100}$/.test(slug)) throw new Error('Use the board slug from its address, like "acme"');
  return slug;
}

export async function scanSource(source, options = {}) {
  if (source.type === 'greenhouse') return scanGreenhouse(source.slug);
  if (source.type === 'lever') return scanLever(source.slug);
  if (source.type === 'ashby') return scanAshby(source.slug, options);
  if (source.type === 'workable') return scanWorkable(source.slug, options);
  if (source.type === 'smartrecruiters') return scanSmartRecruiters(source.slug, options);
  if (source.type === 'workday') return scanWorkday(source.slug, options);
  if (source.type === 'careers') {
    const { scanCareerPage } = await import('./discovery.js');
    return scanCareerPage(source.slug, options);
  }
  throw new Error(`Unsupported source: ${source.type}`);
}

// Public job-board APIs. Each call is bounded; a 429 is reported, never retried in a loop.
async function getJson(url, label, slug, options, init = {}) {
  const response = await (options.fetch || fetch)(url, { signal: AbortSignal.timeout(20000), ...init, headers: { accept: 'application/json', ...init.headers } });
  if (response.status === 429) throw new Error(`${label} is rate limiting requests for ${slug}. Try again later.`);
  if (!response.ok) throw new Error(`${label} returned ${response.status} for ${slug}`);
  return response.json();
}

export async function scanAshby(slug, options = {}) {
  const payload = await getJson(`https://api.ashbyhq.com/posting-api/job-board/${encodeURIComponent(slug)}`, 'Ashby', slug, options);
  if (!Array.isArray(payload.jobs)) throw new Error(`Unexpected Ashby response for ${slug}`);
  return payload.jobs.filter((job) => job.isListed !== false).map((job) => normalizeAshbyJob(slug, job));
}

export function normalizeAshbyJob(slug, job) {
  const location = [job.location, job.isRemote ? 'Remote' : '', job.employmentType].filter(Boolean).join(' · ');
  return {
    source: 'ashby',
    sourceJobId: String(job.id),
    company: slug,
    title: String(job.title || 'Untitled role'),
    location,
    url: job.jobUrl || job.applyUrl,
    description: job.descriptionPlain || htmlToText(job.descriptionHtml || ''),
    postedAt: job.publishedAt || null,
  };
}

export async function scanWorkable(slug, options = {}) {
  const payload = await getJson(`https://apply.workable.com/api/v1/widget/accounts/${encodeURIComponent(slug)}?details=true`, 'Workable', slug, options);
  if (!Array.isArray(payload.jobs)) throw new Error(`Unexpected Workable response for ${slug}`);
  return payload.jobs.map((job) => normalizeWorkableJob(slug, job, payload.name));
}

export function normalizeWorkableJob(slug, job, companyName) {
  const location = [job.city, job.state, job.country, job.telecommuting ? 'Remote' : ''].filter(Boolean).join(', ');
  return {
    source: 'workable',
    sourceJobId: String(job.shortcode || job.code || job.id),
    company: companyName || slug,
    title: String(job.title || 'Untitled role'),
    location,
    url: job.url || job.application_url || job.shortlink,
    description: htmlToText(job.description || ''),
    postedAt: job.published_on || job.created_at || null,
  };
}

export async function scanSmartRecruiters(slug, options = {}) {
  const base = `https://api.smartrecruiters.com/v1/companies/${encodeURIComponent(slug)}/postings`;
  const payload = await getJson(`${base}?limit=100`, 'SmartRecruiters', slug, options);
  if (!Array.isArray(payload.content)) throw new Error(`Unexpected SmartRecruiters response for ${slug}`);
  const postings = payload.content.slice(0, options.detailLimit ?? 40);
  const jobs = [];
  // The list has no descriptions; read details a few at a time to stay polite.
  for (let index = 0; index < postings.length; index += 4) {
    const batch = await Promise.all(postings.slice(index, index + 4).map(async (posting) => {
      const detail = await getJson(`${base}/${encodeURIComponent(posting.id)}`, 'SmartRecruiters', slug, options).catch(() => null);
      return normalizeSmartRecruitersJob(slug, posting, detail);
    }));
    jobs.push(...batch);
  }
  return jobs;
}

export function normalizeSmartRecruitersJob(slug, posting, detail) {
  const sections = detail?.jobAd?.sections || {};
  const description = ['companyDescription', 'jobDescription', 'qualifications', 'additionalInformation']
    .map((key) => sections[key]?.text || '').filter(Boolean).map(htmlToText).join('\n\n');
  const place = posting.location || {};
  return {
    source: 'smartrecruiters',
    sourceJobId: String(posting.id),
    company: posting.company?.name || slug,
    title: String(posting.name || 'Untitled role'),
    location: [place.city, place.region, place.country, place.remote ? 'Remote' : ''].filter(Boolean).join(', '),
    url: detail?.postingUrl || `https://jobs.smartrecruiters.com/${encodeURIComponent(posting.company?.identifier || slug)}/${encodeURIComponent(posting.id)}`,
    description,
    postedAt: posting.releasedDate || null,
  };
}

export async function scanGreenhouse(slug) {
  const url = `https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(slug)}/jobs?content=true`;
  const response = await fetch(url, { signal: AbortSignal.timeout(20000) });
  if (!response.ok) throw new Error(`Greenhouse returned ${response.status} for ${slug}`);
  const payload = await response.json();
  if (!Array.isArray(payload.jobs)) throw new Error(`Unexpected Greenhouse response for ${slug}`);
  return payload.jobs.map((job) => normalizeGreenhouseJob(slug, job));
}

export async function scanLever(slug) {
  const url = `https://api.lever.co/v0/postings/${encodeURIComponent(slug)}?mode=json`;
  const response = await fetch(url, { signal: AbortSignal.timeout(20000) });
  if (!response.ok) throw new Error(`Lever returned ${response.status} for ${slug}`);
  const payload = await response.json();
  if (!Array.isArray(payload)) throw new Error(`Unexpected Lever response for ${slug}`);
  return payload.map((job) => normalizeLeverJob(slug, job));
}

export function normalizeGreenhouseJob(slug, job) {
  return {
    source: 'greenhouse',
    sourceJobId: String(job.id),
    company: slug,
    title: String(job.title || 'Untitled role'),
    location: job.location?.name || '',
    url: job.absolute_url,
    description: htmlToText(job.content || ''),
    postedAt: job.updated_at || null,
  };
}

export function normalizeLeverJob(slug, job) {
  const categories = [job.categories?.location, job.categories?.commitment, job.workplaceType]
    .filter(Boolean).join(' · ');
  return {
    source: 'lever',
    sourceJobId: String(job.id),
    company: slug,
    title: String(job.text || 'Untitled role'),
    location: categories,
    url: job.hostedUrl,
    description: job.descriptionPlain || htmlToText(job.description || ''),
    postedAt: job.createdAt ? new Date(job.createdAt).toISOString() : null,
  };
}

export function htmlToText(value) {
  const options = {
    wordwrap: false,
    selectors: [
      { selector: 'a', options: { ignoreHref: true } },
      { selector: 'img', format: 'skip' },
    ],
  };
  let text = convert(value, options);
  if (/<\/?[a-z][^>]*>/i.test(text)) text = convert(text, options);
  return text.slice(0, 60000);
}

// Workday career sites expose a public JSON endpoint behind each careers page.
export async function scanWorkday(slug, options = {}) {
  const [tenant, pod, site] = slug.split('|');
  if (!tenant || !pod || !site) throw new Error(`Invalid Workday source ${slug}`);
  const host = `https://${tenant}.${pod}.myworkdayjobs.com`;
  const base = `${host}/wday/cxs/${encodeURIComponent(tenant)}/${encodeURIComponent(site)}`;
  const postings = [];
  const pages = options.workdayPages ?? 5;
  for (let page = 0; page < pages; page += 1) {
    const payload = await getJson(`${base}/jobs`, 'Workday', slug, options, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ appliedFacets: {}, limit: 20, offset: page * 20, searchText: options.searchText || '' }),
    });
    if (!Array.isArray(payload.jobPostings)) throw new Error(`Unexpected Workday response for ${slug}`);
    postings.push(...payload.jobPostings);
    if (payload.jobPostings.length < 20 || postings.length >= (payload.total ?? Infinity)) break;
  }
  const limited = postings.filter((posting) => posting.externalPath).slice(0, options.detailLimit ?? 40);
  const jobs = [];
  for (let index = 0; index < limited.length; index += 4) {
    jobs.push(...await Promise.all(limited.slice(index, index + 4).map(async (posting) => {
      const detail = await getJson(`${base}${posting.externalPath}`, 'Workday', slug, options).catch(() => null);
      return normalizeWorkdayJob(slug, posting, detail, host, site);
    })));
  }
  return jobs;
}

export function normalizeWorkdayJob(slug, posting, detail, host, site) {
  const info = detail?.jobPostingInfo || {};
  return {
    source: 'workday',
    sourceJobId: String(info.jobReqId || info.id || posting.bulletFields?.[0] || posting.externalPath),
    company: detail?.hiringOrganization?.name || slug.split('|')[0],
    title: String(info.title || posting.title || 'Untitled role'),
    location: String(info.location || posting.locationsText || ''),
    url: info.externalUrl || `${host}/${site}${posting.externalPath}`,
    description: htmlToText(info.jobDescription || ''),
    postedAt: info.startDate || null,
  };
}
