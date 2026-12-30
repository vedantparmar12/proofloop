// Batch work: prepare several drafts, and walk approved applications through
// assisted apply one at a time. Both stop at the first thing that needs the
// person (a CAPTCHA, a login, an unknown form, the model being offline) and
// say so, rather than skipping ahead or retrying in a loop.

export const BATCH_LIMIT = 10;

/** Normalized key for spotting the same role listed by two sources. */
export function duplicateKey(job) {
  const clean = (value) => String(value || '').toLowerCase()
    .replace(/\b(inc|ltd|llc|gmbh|pvt|private|limited|corp|corporation|co)\b\.?/g, '')
    .replace(/[^a-z0-9]+/g, ' ').trim();
  const city = clean(String(job.location || '').split(/[,·|/-]/)[0]);
  return `${clean(job.company)}|${clean(job.title)}|${city}`;
}

/** Marks each job with the id of an earlier job that looks like the same role. */
export function annotateDuplicates(jobs) {
  const seen = new Map();
  const ordered = [...jobs].sort((a, b) => a.id - b.id);
  const duplicateOf = new Map();
  for (const job of ordered) {
    const key = duplicateKey(job);
    if (seen.has(key)) duplicateOf.set(job.id, seen.get(key));
    else seen.set(key, job.id);
  }
  return jobs.map((job) => ({ ...job, duplicate_of: duplicateOf.get(job.id) ?? null }));
}

/** Picks open, described, unapplied jobs at or above the score, best first. */
export function pickJobsToPrepare(jobs, { minScore = 0, limit = 5 } = {}) {
  const annotated = annotateDuplicates(jobs);
  const appliedKeys = new Set(annotated.filter((job) => job.application_id).map(duplicateKey));
  return annotated
    .filter((job) => job.status === 'new' && !job.application_id && String(job.description || '').trim())
    .filter((job) => job.match_score >= minScore)
    .filter((job) => !appliedKeys.has(duplicateKey(job)))
    .sort((a, b) => b.match_score - a.match_score)
    .filter((job, index, list) => list.findIndex((other) => duplicateKey(other) === duplicateKey(job)) === index)
    .slice(0, Math.min(limit, BATCH_LIMIT));
}

export async function prepareBatch(jobs, prepareOne) {
  const prepared = [];
  const failed = [];
  for (const job of jobs) {
    try {
      prepared.push({ jobId: job.id, applicationId: (await prepareOne(job)).id });
    } catch (error) {
      failed.push({ jobId: job.id, error: error.message });
      // The model being down or misconfigured will fail every job; stop early.
      if (['unreachable', 'model_missing', 'auth', 'config', 'timeout'].includes(error.code)) {
        return { prepared, failed, stopped: error.message };
      }
    }
  }
  return { prepared, failed, stopped: null };
}

// What each assisted-apply pause means, for the Tracker and the queue.
export const PAUSE_REASONS = {
  login: 'The portal asked you to sign in and no saved login matches this site. Sign in in Chrome, or save a login for it.',
  captcha: 'The portal showed a CAPTCHA or bot check that was not solved in time. Solve it in the Chrome tab, or fill the form yourself.',
  'two-factor': 'The portal asked for a sign-in code. Enter it in Chrome, then continue.',
  'login-failed': 'Signing in with your saved login did not work. Check the saved password, or sign in yourself in Chrome.',
  'manual-form': 'ProofLoop did not recognise this form. Fill it yourself with the manual-fill kit.',
  'different-site': 'The portal moved to a different site. Continue there yourself with the manual-fill kit.',
};

/**
 * Runs assisted apply for each approved application in turn. Waits between
 * two portals on the same host, and stops at the first pause.
 */
export async function assistQueue(applications, assistOne, options = {}) {
  const delayMs = options.hostDelayMs ?? 15000;
  const sleep = options.sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const lastVisit = options.lastVisit || new Map();
  const done = [];
  for (const application of applications) {
    let host = '';
    try { host = new URL(application.url).host; } catch {}
    const waited = lastVisit.has(host) ? Math.max(0, delayMs - (Date.now() - lastVisit.get(host))) : 0;
    if (waited) await sleep(waited);
    lastVisit.set(host, Date.now());
    let result;
    try {
      result = await assistOne(application);
    } catch (error) {
      return { done, stoppedAt: { applicationId: application.id, company: application.company, reason: 'error', message: `Browser assistance failed: ${error.message}` } };
    }
    if (result.paused) {
      return {
        done,
        stoppedAt: {
          applicationId: application.id, company: application.company, title: application.title, reason: result.paused,
          message: `${application.company} (${application.title}): ${PAUSE_REASONS[result.paused] || 'needs you.'} Then select Continue queue.`,
        },
      };
    }
    done.push({ applicationId: application.id, filledFields: result.filledFields, cvAttached: result.cvAttached });
  }
  return { done, stoppedAt: null };
}
