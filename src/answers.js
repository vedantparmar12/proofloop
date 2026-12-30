import { db } from './db.js';

// Screening answer bank: you write an answer once; when a form asks a
// similar question, ProofLoop suggests it and fills it only after you
// confirm that one answer. Answers state facts about you, so nothing is
// filled automatically.

db.exec(`CREATE TABLE IF NOT EXISTS answers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  question TEXT NOT NULL,
  answer TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
)`);

const STOP = new Set('a an and are as at be by can do does for from have how if in is it of on or our please the this to us we what when where which who will with would you your yes no'.split(' '));
// Different wordings of common screening questions map to shared concepts.
const CONCEPTS = [
  [/sponsor\w*|visa|h-?1b/g, ' _sponsorship '],
  [/authori[sz]\w*|eligible|legally|right to work|work permit/g, ' _work_authorization '],
  [/salary|compensation|ctc|pay expectation\w*|expected pay|remuneration/g, ' _salary '],
  [/notice period|start date|earliest start|available to start|join(?:ing)? date/g, ' _start '],
  [/relocat\w*|move to|willing to move/g, ' _relocation '],
  [/remote|hybrid|on-?site|in office/g, ' _work_mode '],
  [/years of experience|how many years|experience in years/g, ' _years '],
  [/linkedin/g, ' _linkedin '],
  [/github|portfolio|website/g, ' _portfolio '],
  [/hear about|how did you find|referr\w*/g, ' _source '],
  [/gender|pronoun\w*|ethnicity|race|veteran|disabilit\w*/g, ' _demographic '],
];

export function questionTokens(text) {
  let value = ` ${String(text || '').toLowerCase()} `;
  for (const [pattern, concept] of CONCEPTS) value = value.replace(pattern, concept);
  return new Set((value.match(/[a-z0-9_]+/g) || []).filter((word) => word.length > 1 && !STOP.has(word)));
}

export function similarity(a, b) {
  const left = questionTokens(a);
  const right = questionTokens(b);
  if (!left.size || !right.size) return 0;
  let shared = 0;
  let conceptShared = 0;
  for (const token of left) if (right.has(token)) { shared += 1; if (token.startsWith('_')) conceptShared += 1; }
  const jaccard = shared / (left.size + right.size - shared);
  // A shared concept (like sponsorship) is strong evidence on its own.
  return Math.min(1, jaccard + conceptShared * 0.35);
}

export function suggestAnswers(questions, answers = listAnswers(), threshold = 0.5) {
  const suggestions = [];
  for (const question of questions) {
    let best = null;
    for (const item of answers) {
      const score = similarity(question.label, item.question);
      if (score >= threshold && (!best || score > best.score)) best = { item, score };
    }
    if (!best) continue;
    // A select can only take one of its own options.
    if (question.options?.length && !question.options.some((option) => option.trim().toLowerCase() === best.item.answer.trim().toLowerCase())) continue;
    suggestions.push({ ref: question.ref, label: question.label, answerId: best.item.id, answer: best.item.answer, confidence: Math.round(best.score * 100) });
  }
  return suggestions;
}

export function listAnswers() {
  return db.prepare('SELECT * FROM answers ORDER BY question').all();
}

export function getAnswer(id) {
  return db.prepare('SELECT * FROM answers WHERE id = ?').get(id) || null;
}

export function saveAnswer({ id = null, question, answer }) {
  const q = String(question || '').trim();
  const a = String(answer || '').trim();
  if (q.length < 3 || q.length > 500) throw Object.assign(new Error('Write the question in 3 to 500 characters'), { status: 400 });
  if (!a || a.length > 4000) throw Object.assign(new Error('Write an answer of up to 4,000 characters'), { status: 400 });
  if (id) {
    db.prepare("UPDATE answers SET question = ?, answer = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?").run(q, a, id);
    return getAnswer(id);
  }
  return getAnswer(db.prepare('INSERT INTO answers (question, answer) VALUES (?, ?)').run(q, a).lastInsertRowid);
}

export function deleteAnswer(id) {
  db.prepare('DELETE FROM answers WHERE id = ?').run(id);
}
