import { outcomeStageFromKind } from './outcomes.js';

// Which sources, resume versions and match levels get replies. Only
// confirmed submissions count, and only outcomes you recorded yourself.

export const MIN_SAMPLE = 5;
const REPLIES = new Set(['interview', 'offer', 'hired', 'rejected']);
const INTERVIEWS = new Set(['interview', 'offer', 'hired']);

export function matchBand(score) {
  const value = Number(score) || 0;
  if (value >= 80) return '80–100';
  if (value >= 60) return '60–79';
  if (value >= 40) return '40–59';
  return '0–39';
}

/**
 * rows: submitted applications with source, cv_format, resume_version,
 * match_score and the outcome events recorded for each.
 */
export function responseAnalytics(rows) {
  // Imported rows keep the board you named in the file and were never scored.
  const imported = (row) => String(row.resume_version || '').startsWith('imported:');
  const dimensions = {
    source: (row) => (imported(row) ? row.resume_version.slice(9) : row.source) || 'unknown',
    resume: (row) => resumeLabel(row),
    match: (row) => (imported(row) ? 'Not scored' : matchBand(row.match_score)),
  };
  const result = { total: summarise(rows), minSample: MIN_SAMPLE };
  for (const [name, keyOf] of Object.entries(dimensions)) {
    const groups = new Map();
    for (const row of rows) {
      const key = keyOf(row);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(row);
    }
    result[name] = [...groups.entries()]
      .map(([key, items]) => ({ key, ...summarise(items) }))
      .sort((a, b) => b.submitted - a.submitted || a.key.localeCompare(b.key));
  }
  return result;
}

export function resumeLabel(row) {
  if (String(row.resume_version || '').startsWith('imported:')) return 'Imported';
  const format = row.cv_format === 'latex' ? 'LaTeX' : 'Markdown';
  return row.resume_version ? `${format} ${row.resume_version.split(':').pop()}` : `${format} (earlier)`;
}

function summarise(rows) {
  let replies = 0;
  let interviews = 0;
  let pending = 0;
  for (const row of rows) {
    const stages = new Set((row.outcomes || []).map(outcomeStageFromKind).filter(Boolean));
    if (!stages.size) pending += 1;
    if ([...stages].some((stage) => REPLIES.has(stage))) replies += 1;
    if ([...stages].some((stage) => INTERVIEWS.has(stage))) interviews += 1;
  }
  const submitted = rows.length;
  return {
    submitted, replies, interviews, pending,
    replyRate: submitted ? Math.round((replies / submitted) * 100) : 0,
    interviewRate: submitted ? Math.round((interviews / submitted) * 100) : 0,
    smallSample: submitted < MIN_SAMPLE,
  };
}
