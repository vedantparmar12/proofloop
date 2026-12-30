import { createHash } from 'node:crypto';
import { db } from './db.js';
import { OUTCOME_STAGES } from './outcomes.js';

// Import past applications from a CSV (for example a spreadsheet export),
// so reply rates start from your real history. Imported rows are marked as
// such and never invent a submission date.

export const IMPORT_LIMITS = { maxRows: 2000, maxBytes: 2 * 1024 * 1024 };

/** Minimal RFC 4180 CSV parser: quotes, escaped quotes, commas and newlines in fields. */
export function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  const input = String(text).replace(/^\uFEFF/, '');
  for (let index = 0; index < input.length; index += 1) {
    const character = input[index];
    if (quoted) {
      if (character === '"' && input[index + 1] === '"') { field += '"'; index += 1; }
      else if (character === '"') quoted = false;
      else field += character;
    } else if (character === '"' && field === '') quoted = true;
    else if (character === ',') { row.push(field); field = ''; }
    else if (character === '\n' || character === '\r') {
      if (character === '\r' && input[index + 1] === '\n') index += 1;
      row.push(field); rows.push(row); row = []; field = '';
    } else field += character;
  }
  if (field || row.length) { row.push(field); rows.push(row); }
  return rows.filter((cells) => cells.some((cell) => cell.trim()));
}

const HEADERS = {
  company: /^(company|employer|organi[sz]ation)$/i,
  title: /^(title|role|position|job( title)?)$/i,
  url: /^(url|link|job (url|link)|posting)$/i,
  appliedAt: /^(applied|applied (at|on|date)|date( applied)?|submitted( at| on)?)$/i,
  outcome: /^(outcome|status|result|stage)$/i,
  source: /^(source|board|site|platform)$/i,
  location: /^(location|city)$/i,
};

const OUTCOME_WORDS = [
  [/hired|accepted|joined/i, 'hired'],
  [/offer/i, 'offer'],
  [/interview|screen|onsite|assessment/i, 'interview'],
  [/reject|declin|not selected|unsuccessful/i, 'rejected'],
  [/withdr/i, 'withdrawn'],
  [/no (response|reply)|ghost/i, 'no_response'],
];

export function mapOutcome(value) {
  const text = String(value || '').trim();
  if (!text) return null;
  if (OUTCOME_STAGES.includes(text.toLowerCase())) return text.toLowerCase();
  return OUTCOME_WORDS.find(([pattern]) => pattern.test(text))?.[1] || null;
}

function isoDate(value) {
  const text = String(value || '').trim();
  if (!text) return null;
  // Day-first dates (31/12/2026) are common outside the US; ISO dates are unambiguous.
  const dayFirst = text.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/);
  const parsed = dayFirst ? Date.UTC(Number(dayFirst[3]), Number(dayFirst[2]) - 1, Number(dayFirst[1])) : Date.parse(text);
  if (!Number.isFinite(parsed)) return null;
  const date = new Date(parsed);
  if (date.getTime() > Date.now() + 86400000 || date.getUTCFullYear() < 1990) return null;
  return date.toISOString();
}

/** Turns CSV text into rows ready to import, with a list of skipped lines and why. */
export function readImport(text) {
  if (Buffer.byteLength(String(text)) > IMPORT_LIMITS.maxBytes) throw Object.assign(new Error('The file is larger than 2 MB'), { status: 400 });
  const [header, ...lines] = parseCsv(text);
  if (!header) throw Object.assign(new Error('The file is empty'), { status: 400 });
  const columns = {};
  header.forEach((name, index) => {
    for (const [key, pattern] of Object.entries(HEADERS)) if (pattern.test(name.trim()) && columns[key] === undefined) columns[key] = index;
  });
  if (columns.company === undefined || columns.title === undefined) {
    throw Object.assign(new Error('The first row must name the columns, including Company and Title (also accepted: Role, Position)'), { status: 400 });
  }
  if (lines.length > IMPORT_LIMITS.maxRows) throw Object.assign(new Error(`Import at most ${IMPORT_LIMITS.maxRows} rows at a time`), { status: 400 });
  const rows = [];
  const skipped = [];
  lines.forEach((cells, index) => {
    const get = (key) => (columns[key] === undefined ? '' : String(cells[columns[key]] || '').trim());
    const line = index + 2;
    const row = {
      company: get('company').slice(0, 200), title: get('title').slice(0, 300), location: get('location').slice(0, 200),
      url: get('url'), source: get('source').slice(0, 50) || 'import',
      appliedAt: isoDate(get('appliedAt')), outcome: mapOutcome(get('outcome')),
    };
    if (!row.company || !row.title) return skipped.push({ line, reason: 'Company or title is empty' });
    if (row.url && !/^https?:\/\/[^\s]+$/i.test(row.url)) row.url = '';
    if (get('appliedAt') && !row.appliedAt) return skipped.push({ line, reason: `Could not read the date "${get('appliedAt')}"` });
    if (get('outcome') && !row.outcome && !/applied|submitted|pending|waiting|open/i.test(get('outcome'))) {
      skipped.push({ line, reason: `Unknown outcome "${get('outcome')}"; imported without one` });
    }
    rows.push(row);
  });
  return { rows, skipped };
}

/** Saves imported rows as submitted applications; repeats of the same row are skipped. */
export function saveImport(rows) {
  let imported = 0;
  let duplicates = 0;
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const row of rows) {
      const key = createHash('sha256').update([row.company, row.title, row.appliedAt || '', row.url].join('\n').toLowerCase()).digest('hex').slice(0, 24);
      const existing = db.prepare("SELECT id FROM jobs WHERE source = 'import' AND source_job_id = ?").get(key);
      if (existing) { duplicates += 1; continue; }
      const jobId = db.prepare(`INSERT INTO jobs (source, source_job_id, company, title, location, url, description, status, match_score)
        VALUES ('import', ?, ?, ?, ?, ?, '', 'new', 0)`).run(key, row.company, row.title, row.location, row.url || '').lastInsertRowid;
      const applicationId = db.prepare(`INSERT INTO applications (job_id, tailored_cv, recruiter_message, cover_letter, pdf_path, status, submitted_at, resume_version)
        VALUES (?, '', '', '', '', 'submitted', ?, ?)`).run(jobId, row.appliedAt, `imported:${row.source}`).lastInsertRowid;
      db.prepare("INSERT INTO application_events (application_id, kind, detail) VALUES (?, 'baseline', ?)")
        .run(applicationId, `Imported from a file${row.appliedAt ? `; applied ${row.appliedAt.slice(0, 10)}` : '; applied date unknown'}.`);
      if (row.outcome) {
        db.prepare('INSERT INTO application_events (application_id, kind, detail) VALUES (?, ?, ?)').run(applicationId, `outcome_${row.outcome}`, 'Imported outcome.');
      }
      imported += 1;
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  return { imported, duplicates };
}
