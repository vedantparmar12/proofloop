// Resume quality check: compares a tailored resume with your master resume
// and the job. It flags terms and numbers that appear only in the tailored
// version (possible invented facts), job keywords your resume supports but
// the tailored version dropped, and job keywords your resume does not have.
// Advisory only; it never blocks approval.

const STOP = new Set(`a an and are as at be been but by can for from has have he her his i in into is it its
 me my of on or our she so than that the their them they this to was we were will with you your
 years year experience experienced work working worked team teams role roles job jobs candidate ability strong
 skills skill requirements required preferred plus including include across other more most who what how when where why
 also about over under within using use used new built build building lead led help helped make made
 responsibilities responsible opportunity company join looking etc per via well good great excellent
 must should need needs needed want wants like ideal ideally nice bonus any all some each every both one two three day days
 we're you'll you're they're it's not just only very really able know knowledge understanding familiarity`.split(/\s+/));

const PHRASE = /(?:[A-Za-z][A-Za-z0-9+#.]*[A-Za-z0-9+#]|[A-Za-z])/g;

/** Map of lowercase term -> { word, fact } where fact marks name-like or technical use. */
export function terms(text) {
  const value = String(text);
  const output = new Map();
  for (const match of value.matchAll(PHRASE)) {
    const word = match[0].replace(/\.+$/, '');
    // Light plural folding so "payments" matches "payment".
    const key = word.toLowerCase().replace(/(?<=[a-z]{3}[^s])s$/, '');
    if (key.length < 2 || STOP.has(key) || /^\d/.test(key)) continue;
    const before = value.slice(0, match.index).replace(/\s+$/, '');
    const sentenceStart = !before || /[.!?:;•\-*\n]$/.test(before) || /\n\s*$/.test(value.slice(0, match.index));
    const fact = /[A-Z]/.test(word.slice(1)) || /[+#.]/.test(word) || (/^[A-Z]/.test(word) && !sentenceStart);
    const previous = output.get(key);
    output.set(key, { word: previous?.word || word, fact: Boolean(previous?.fact || fact) });
  }
  return output;
}

function numbers(text) {
  return new Set((String(text).match(/\d[\d.,]*%?/g) || []).map((value) => value.replace(/[.,]+$/, '')));
}

/**
 * original: your master resume as text; tailored: the tailored resume as
 * text; job: { title, description }; letters: cover letter and message text.
 */
export function checkResumeQuality(original, tailored, job = {}, letters = '') {
  const base = terms(original);
  const next = terms(tailored);
  const jobText = `${job.title || ''} ${job.title || ''} ${job.description || ''}`;
  const jobTerms = terms(jobText);
  const counts = new Map();
  for (const raw of jobText.match(PHRASE) || []) {
    const key = raw.replace(/\.+$/, '').toLowerCase().replace(/(?<=[a-z]{3}[^s])s$/, '');
    if (jobTerms.has(key)) counts.set(key, (counts.get(key) || 0) + 1);
  }
  const keywords = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 25).map(([key]) => key);

  // Only name-like or technical terms count as possible facts, not ordinary words.
  const added = [...next.entries()].filter(([key, entry]) => !base.has(key) && entry.fact);
  const addedFromJob = added.filter(([key]) => jobTerms.has(key)).map(([, entry]) => entry.word);
  const addedOther = added.filter(([key]) => !jobTerms.has(key)).map(([, entry]) => entry.word);
  const baseNumbers = numbers(original);
  const newNumbers = [...numbers(tailored)].filter((value) => !baseNumbers.has(value));
  const supported = keywords.filter((key) => base.has(key));
  const kept = supported.filter((key) => next.has(key));
  const dropped = supported.filter((key) => !next.has(key)).map((key) => jobTerms.get(key).word);
  const gaps = keywords.filter((key) => !base.has(key)).map((key) => jobTerms.get(key).word);

  // Links and emails are a common way injected job text tries to steer a draft.
  const contacts = (text) => new Set((String(text).match(/https?:\/\/[^\s)<>\]]+|[\w.+-]+@[\w-]+\.[\w.]+/gi) || []).map((value) => value.replace(/[.,]+$/, '').toLowerCase()));
  const baseContacts = contacts(original);
  // The cover letter and recruiter message are checked for this too.
  const newContacts = [...contacts(`${tailored}\n${letters}`)].filter((value) => !baseContacts.has(value));
  const coverage = supported.length ? Math.round((kept.length / supported.length) * 100) : 100;
  const penalty = newContacts.length * 25 + addedFromJob.length * 12 + newNumbers.length * 10 + addedOther.length * 4 + dropped.length * 3;
  const score = Math.max(0, Math.min(100, 100 - penalty));
  const status = newContacts.length || addedFromJob.length || newNumbers.length ? 'fail' : addedOther.length || dropped.length ? 'warn' : 'pass';
  const checks = [
    {
      label: 'Links and emails', status: newContacts.length ? 'fail' : 'pass',
      detail: newContacts.length ? `${newContacts.slice(0, 5).join(', ')}: not in your master resume. Remove unless they are yours.` : 'Only ones from your resume.',
    },
    {
      label: 'Job keywords added without evidence', status: addedFromJob.length ? 'fail' : 'pass',
      detail: addedFromJob.length ? `${addedFromJob.slice(0, 8).join(', ')}: in the job but not in your master resume. Remove them unless they are true.` : 'None.',
    },
    {
      label: 'New numbers', status: newNumbers.length ? 'fail' : 'pass',
      detail: newNumbers.length ? `${newNumbers.slice(0, 8).join(', ')}: not in your master resume. Check each one.` : 'None.',
    },
    {
      label: 'Other new names or terms', status: addedOther.length ? 'warn' : 'pass',
      detail: addedOther.length ? `${addedOther.slice(0, 8).join(', ')}: new wording; make sure it is accurate.` : 'None.',
    },
    {
      label: 'Supported keywords kept', status: dropped.length ? 'warn' : 'pass',
      detail: dropped.length ? `${coverage}% kept. Dropped: ${dropped.slice(0, 8).join(', ')}.` : `${coverage}% of the job keywords your resume supports are included.`,
    },
    {
      label: 'Gaps', status: 'pass',
      detail: gaps.length ? `The job mentions ${gaps.slice(0, 8).join(', ')}, which your resume does not. Add them only if true.` : 'None.',
    },
  ];
  return { status, score, coverage, newContacts, addedFromJob, addedOther, newNumbers, dropped, gaps, checks };
}
