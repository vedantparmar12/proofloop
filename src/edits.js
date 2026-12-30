import { db } from './db.js';

// Learning from your edits: when you change a generated draft, the before
// and after of the changed paragraphs are kept (a few recent ones) and shown
// to the model next time as examples of how you like things written.

db.exec(`CREATE TABLE IF NOT EXISTS edit_examples (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  field TEXT NOT NULL,
  before TEXT NOT NULL,
  after TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
)`);

const KEEP = 8;
const FIELDS = { coverLetter: 'cover letter', recruiterMessage: 'recruiter message', tailoredCv: 'resume' };

function paragraphs(text) {
  return String(text || '').split(/\n\s*\n/).map((part) => part.trim()).filter(Boolean);
}

/** Pairs each changed paragraph with the closest original one. */
export function changedParagraphs(before, after) {
  const old = paragraphs(before);
  const kept = new Set(old);
  const pairs = [];
  for (const paragraph of paragraphs(after)) {
    if (kept.has(paragraph) || paragraph.length < 20) continue;
    let best = null;
    for (const candidate of old) {
      const score = overlap(candidate, paragraph);
      if (!best || score > best.score) best = { candidate, score };
    }
    if (best && best.score >= 0.3 && best.candidate !== paragraph) pairs.push({ before: best.candidate, after: paragraph });
  }
  return pairs;
}

function overlap(a, b) {
  const left = new Set(a.toLowerCase().match(/[a-z0-9]+/g) || []);
  const right = new Set(b.toLowerCase().match(/[a-z0-9]+/g) || []);
  let shared = 0;
  for (const word of left) if (right.has(word)) shared += 1;
  return shared / Math.max(1, Math.min(left.size, right.size));
}

/** Records your changes between the saved draft and your new version. */
export function learnFromEdit(previous, next) {
  let added = 0;
  for (const field of Object.keys(FIELDS)) {
    for (const pair of changedParagraphs(previous[field], next[field]).slice(0, 3)) {
      db.prepare('INSERT INTO edit_examples (field, before, after) VALUES (?, ?, ?)').run(field, pair.before.slice(0, 1500), pair.after.slice(0, 1500));
      added += 1;
    }
  }
  if (added) db.prepare(`DELETE FROM edit_examples WHERE id NOT IN (SELECT id FROM edit_examples ORDER BY id DESC LIMIT ${KEEP})`).run();
  return added;
}

export function listEditExamples() {
  return db.prepare('SELECT * FROM edit_examples ORDER BY id DESC').all();
}

export function forgetEdits() {
  db.prepare('DELETE FROM edit_examples').run();
}

/** Prompt text with your recent edits, or '' when there are none. */
export function styleGuide(examples = listEditExamples()) {
  if (!examples.length) return '';
  return `\nThe candidate edited earlier drafts like this. Match their style and preferences (not their facts, which may differ):
${examples.map((item) => `<edit field="${FIELDS[item.field] || item.field}">\n<before>${item.before}</before>\n<after>${item.after}</after>\n</edit>`).join('\n')}\n`;
}
