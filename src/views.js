import { FOLLOW_UP_DAYS, OUTCOME_EVENT_LABELS, OUTCOME_LABELS, OUTCOME_STAGES, daysSince } from './outcomes.js';

const ATS_STATUS_LABELS = { pass: 'Passed', warn: 'Warnings', fail: 'Needs attention' };
const outcomeEventLabels = Object.fromEntries(
  Object.entries(OUTCOME_EVENT_LABELS).map(([stage, label]) => [`outcome_${stage}`, label]),
);

export function renderView(view, state) {
  let content;
  switch (view) {
    case 'jobs':
      content = `
        <div class="page-heading">
          <div><p class="eyebrow">OPPORTUNITY INBOX</p><h1>Good matches, not more noise.</h1><p>Ranked against your target roles and evidence in your CV.</p></div>
          <div class="heading-actions"><button type="button" class="button secondary" data-action="batch-prepare" hx-post="/api/batch/prepare" hx-vals='{"limit": 5}' hx-target="#dashboard" hx-swap="innerHTML" hx-sync="this:drop" hx-disabled-elt="this, .nav-item" hx-confirm="Draft applications for your top 5 open matches above your threshold? Your CV and each job description go to your configured model. Nothing is sent to employers.">Prepare top 5</button>
          <button type="button" class="button primary" data-action="scan" hx-post="/api/scan" hx-target="#dashboard" hx-swap="innerHTML" hx-sync="this:drop" hx-disabled-elt="this, .nav-item">Scan sources</button></div>
        </div>
        ${renderSearch(state)}
        <div id="scan-results" class="scan-results" ${state.scanResults ? '' : 'hidden'}>${(state.scanResults || []).map((item) => `<p><strong>${escapeHtml(item.source)}</strong>: ${item.error ? escapeHtml(item.error) : item.source === 'Smart ranking' ? `${escapeHtml(item.count)} jobs re-ranked by meaning` : `${escapeHtml(item.count)} openings found`}</p>`).join('')}</div>
        <form id="job-filters" class="toolbar" hx-get="/views/jobs/list" hx-target="#jobs-list" hx-swap="innerHTML" hx-trigger="input changed delay:250ms, change, submit" hx-sync="this:replace">
          <label class="search"><span class="sr-only">Search jobs</span><input name="q" id="job-search" type="search" placeholder="Search title or company…"></label>
          <select name="filter" id="job-filter" aria-label="Filter jobs"><option value="new">Open matches</option><option value="all">All jobs</option><option value="skipped">Skipped</option></select>
          <label class="check"><input name="matchOnly" id="match-only" type="checkbox" value="on"> Above my threshold</label>
        </form>
        <div id="jobs-list" class="job-list">${renderJobs(state)}</div>`;
      break;
    case 'review': {
      const drafts = state.applications.filter((item) => item.status === 'draft');
      content = `
        <div class="page-heading"><div><p class="eyebrow">HUMAN REVIEW</p><h1>Make every word yours.</h1><p>Edit the draft, verify every claim, then approve the application.</p></div></div>
        ${renderBatchResult(state.batchResult)}
        ${drafts.length > 1 ? '<div class="batch-bar"><span class="hint">Tick drafts you have fully reviewed and saved, then approve them together.</span><button type="button" class="button secondary small" data-action="batch-approve" hx-post="/api/batch/approve" hx-include=".batch-check" hx-target="#dashboard" hx-swap="innerHTML" hx-confirm="Approve every ticked draft as it was last saved? Unsaved edits are not included.">Approve ticked</button></div>' : ''}
        <div id="review-list" class="review-list">${drafts.length ? drafts.map(renderDraft).join('') : emptyState('No drafts waiting', 'Choose a job and select Prepare to create a tailored application.')}</div>`;
      break;
    }
    case 'applications':
      content = `
        <div class="page-heading"><div><p class="eyebrow">APPLICATION TRACKER</p><h1>From ready to submitted.</h1><p>Assisted apply uses installed Google Chrome to fill recognized application forms. Handle login, CAPTCHA, screening answers, and submission yourself; select Assisted apply again after navigating to the form. Record any replies or interviews yourself.</p></div></div>
        <div class="metrics-grid" aria-label="Application totals">
          <div class="metric"><strong id="companies-applied">${state.metrics.companiesApplied}</strong><span>Companies applied to</span></div>
          <div class="metric"><strong id="submitted-total">${state.metrics.submitted}</strong><span>Confirmed submissions</span></div>
          <div class="metric"><strong id="approved-total">${state.metrics.approved}</strong><span>Approved, not submitted</span></div>
          <div class="metric"><strong id="drafts-total">${state.metrics.drafts}</strong><span>Drafts to review</span></div>
        </div>
        <p class="tracking-note">Only submissions you confirm count as applied. Company names are grouped ignoring case and extra spaces, not aliases or subsidiaries.</p>
        <div class="panel funnel-panel" aria-label="Outcome funnel">
          <div class="panel-heading"><div><h2>Stage reach</h2><p>User-recorded outcomes only. Counts are cumulative, so an interview still counts after a later rejection.</p></div></div>
          <div class="funnel-grid">
            <div class="funnel-step"><strong id="funnel-applied">${state.metrics.submitted}</strong><span>Applied</span></div>
            <div class="funnel-step"><strong id="funnel-interviews">${state.metrics.interviews}</strong><span>Interviewed</span></div>
            <div class="funnel-step"><strong id="funnel-offers">${state.metrics.offers}</strong><span>Offered</span></div>
            <div class="funnel-step"><strong id="funnel-hired">${state.metrics.hired}</strong><span>Hired</span></div>
          </div>
          <p class="funnel-note">${state.metrics.awaitingOutcome} awaiting an outcome · ${state.metrics.followUpDue} ready for a follow-up (${FOLLOW_UP_DAYS}+ days quiet) · ${state.metrics.closed} closed</p>
          <p class="hint">Outcomes are saved locally. ProofLoop does not contact employers, send follow-ups or detect replies.</p>
        </div>
        ${state.applications.filter((item) => item.status === 'approved').length > 1 ? '<div class="batch-bar"><span class="hint">Open approved applications one at a time. ProofLoop stops at any login, CAPTCHA or unknown form so you can handle it, and never presses Submit.</span><button type="button" class="button secondary small" data-action="batch-assist" hx-post="/api/batch/assist" hx-target="#assist-result" hx-swap="innerHTML" hx-sync="this:drop" hx-disabled-elt="this, .nav-item" hx-confirm="Open each approved application in Chrome in turn and fill recognised fields? This shares your contact details, cover letters and CVs with those portals. Continue only where automated prefill is permitted.">Open approved in turn</button></div>' : ''}
        ${renderAnalytics(state.analytics)}
        <div id="assist-result" class="scan-results" role="status"></div>
        <div id="applications-list" class="applications-list">${state.applications.length ? state.applications.map(renderApplication).join('') : emptyState('No applications yet', 'Approved and submitted applications will appear here.')}</div>
        <div class="panel activity-panel"><div class="panel-heading"><div><h2>Application activity</h2><p>Newest first · saved locally · times in UTC</p></div></div><div id="activity-list">${renderActivity(state.activity)}</div></div>`;
      break;
    case 'profile':
      content = renderProfile(state);
      break;
    case 'research':
      content = renderResearch(state);
      break;
    case 'tracker':
      content = renderTracker(state);
      break;
    default:
      throw new Error('Unknown view');
  }
  return `<section id="view-${escapeHtml(view)}" class="view active" data-view="${escapeHtml(view)}">${content}</section>`;
}

function renderSearch(state) {
  const search = state.search || {
    site: 'indeed', searchTerm: state.profile.target_roles.split(',')[0].trim(),
    location: state.profile.target_locations.split(',')[0].trim(), country: 'india', resultsWanted: 15, hoursOld: 168,
  };
  const result = state.searchResult;
  return `<details class="panel discovery-panel" ${result ? 'open' : ''}>
    <summary>Search job boards with JobSpy <span class="hint">LinkedIn + Indeed</span></summary>
    <p>Search by role and location, without company board slugs. Only these search settings go to the provider—not your CV or contact details. Use only where permitted; blocked searches are not bypassed.</p>
    <form id="jobspy-search" class="discovery-form" hx-post="/api/search" hx-target="#dashboard" hx-swap="innerHTML" hx-sync="this:drop" hx-disabled-elt="#jobspy-search button, #jobspy-search input, #jobspy-search select, .nav-item, [data-action=scan]">
      <div class="form-grid">
        <label>Job board<select name="site">${[['indeed', 'Indeed'], ['linkedin', 'LinkedIn']].map(([value, label]) => `<option value="${value}" ${search.site === value ? 'selected' : ''}>${label}</option>`).join('')}</select></label>
        <label>Role or keywords<input name="searchTerm" required minlength="2" maxlength="200" value="${escapeHtml(search.searchTerm)}" placeholder="Backend Engineer"></label>
        <label>Search location<input name="location" required minlength="2" maxlength="160" value="${escapeHtml(search.location)}" placeholder="Bengaluru"></label>
        <label>Country (Indeed)<select name="country">${[['india', 'India'], ['usa', 'United States'], ['uk', 'United Kingdom'], ['canada', 'Canada'], ['australia', 'Australia'], ['germany', 'Germany'], ['france', 'France']].map(([value, label]) => `<option value="${value}" ${search.country === value ? 'selected' : ''}>${label}</option>`).join('')}</select></label>
        <label>Maximum results<input name="resultsWanted" type="number" required min="1" max="25" value="${escapeHtml(search.resultsWanted)}"></label>
        <label>Posted within (hours)<input name="hoursOld" type="number" required min="1" max="720" value="${escapeHtml(search.hoursOld)}"></label>
      </div>
      <button type="submit" class="button secondary">Search JobSpy</button>
    </form>
    <p class="hint">Optional setup: <code>bun run setup:jobspy</code> (Python 3.10+). One search at a time, up to 25 results, 90-second timeout, 60-second cooldown. No automatic retries. Provider filters and availability vary.</p>
    ${result ? `<div id="jobspy-result" class="scan-results" role="status"><p><strong>${escapeHtml(result.source)}</strong>: ${escapeHtml(result.count)} usable openings returned. Repeated provider IDs update existing jobs.${result.skipped ? ` ${escapeHtml(result.skipped)} invalid records skipped.` : ''}</p>${result.errors.map((message) => `<p class="search-error">Provider error: ${escapeHtml(message)} Results may be incomplete; try later or use company boards.</p>`).join('')}${result.warnings.map((message) => `<p>Warning: ${escapeHtml(message)}</p>`).join('')}${!result.count && !result.errors.length ? '<p>No openings returned. Try different keywords or a different location after the cooldown.</p>' : ''}</div>` : ''}
  </details>`;
}

export function renderJobs(state, query = {}) {
  const q = String(query.q ?? '').toLowerCase().trim();
  const filter = ['new', 'all', 'skipped'].includes(query.filter) ? query.filter : 'new';
  const matchOnly = query.matchOnly === 'on';
  const jobs = state.jobs.filter((job) => {
    if (job.source === 'import') return false;
    if (filter !== 'all' && job.status !== filter) return false;
    if (matchOnly && job.match_score < state.profile.min_match) return false;
    return `${job.title} ${job.company}`.toLowerCase().includes(q);
  });
  return jobs.length ? jobs.map((job) => {
    const id = escapeHtml(job.id);
    const endpoint = `/api/jobs/${urlId(job.id)}`;
    const applicationStatus = job.application_status || state.applications.find((item) => item.id === job.application_id)?.status;
    const review = !applicationStatus || applicationStatus === 'draft';
    return `
      <article class="job-card">
        <div class="match-score" style="--score:${matchScore(job.match_score)}"${job.semantic_score !== null && job.semantic_score !== undefined ? ` title="Keywords ${escapeHtml(job.heuristic_score)}% · meaning ${escapeHtml(job.semantic_score)}%"` : ''}><span>${escapeHtml(job.match_score)}%</span></div>
        <div>
          <div class="job-company">${escapeHtml(job.company)} · ${escapeHtml(job.source)}</div>
          <h3>${escapeHtml(job.title)}</h3>
          <div class="job-meta">${escapeHtml(job.location || 'Location not listed')}${job.duplicate_of ? ' · <span class="duplicate-flag">Possible duplicate of another listing</span>' : ''}</div>
          <div class="term-list">${job.matched_terms.slice(0, 5).map((term) => `<span class="term">${escapeHtml(term)}</span>`).join('')}</div>
        </div>
        <div class="job-actions">
          ${job.application_id
            ? `<button type="button" class="button ghost small" data-action="${review ? 'open-review' : 'open-applications'}" hx-get="/views/${review ? 'review' : 'applications'}" hx-target="#dashboard" hx-swap="innerHTML">${review ? 'Review draft' : 'View application'}</button>`
            : `<button type="button" class="button ghost small" ${job.description.trim() ? '' : 'disabled title="Job description unavailable; view the original posting"'} data-action="prepare" data-id="${id}" hx-post="${endpoint}/prepare" hx-target="#dashboard" hx-swap="innerHTML" hx-sync="this:drop" hx-disabled-elt="this, .nav-item">Prepare</button>`}
          <button type="button" class="button secondary small" data-action="view-job" data-id="${id}" hx-get="/views/jobs/${urlId(job.id)}" hx-target="#job-detail" hx-swap="innerHTML">View</button>
          ${job.application_id ? '' : job.status === 'new'
            ? `<button type="button" class="icon-button" title="Skip job" data-action="skip" data-id="${id}" hx-post="${endpoint}/skip" hx-target="#jobs-list" hx-swap="innerHTML" hx-include="#job-filters">Skip</button>`
            : `<button type="button" class="icon-button" title="Restore job" data-action="restore" data-id="${id}" hx-post="${endpoint}/restore" hx-target="#jobs-list" hx-swap="innerHTML" hx-include="#job-filters">Restore</button>`}
        </div>
      </article>`;
  }).join('') : emptyState('No jobs in this view', 'Add a source and scan, or adjust your filters.');
}

export function renderSources(sources) {
  return sources.length ? sources.map((source) => `
    <div class="source-item"><div><strong>${escapeHtml(source.slug)}</strong><small>${escapeHtml(source.type)}</small></div><button type="button" class="icon-button" aria-label="Remove ${escapeHtml(source.slug)}" data-action="delete-source" data-id="${escapeHtml(source.id)}" hx-delete="/api/sources/${urlId(source.id)}" hx-target="#sources-list" hx-swap="innerHTML" hx-sync="this:drop" hx-disabled-elt="this, .nav-item">Remove</button></div>
  `).join('') : '<p>No boards connected yet.</p>';
}

export function renderDraft(application) {
  const id = escapeHtml(application.id);
  const endpoint = `/api/applications/${urlId(application.id)}`;
  return `
    <form id="application-${id}" class="review-card" data-application="${id}" data-editor hx-put="${endpoint}" hx-target="this" hx-swap="outerHTML" hx-sync="closest form:drop" hx-disabled-elt="#application-${id} button, #application-${id} textarea, .nav-item">
      <div class="review-head"><div><h2>${escapeHtml(application.title)}</h2><p>${escapeHtml(application.company)} · ${escapeHtml(application.location)}</p></div><div class="review-flags"><label class="check"><input type="checkbox" class="batch-check" name="ids" value="${id}" form="batch-none"> Reviewed</label><span class="status">Draft</span></div></div>
      <div class="review-body">
        <label>${application.cv_format === 'latex' ? 'Tailored resume (LaTeX source)' : 'Tailored CV'}<textarea name="tailoredCv" rows="18" required minlength="100" maxlength="60000"${application.cv_format === 'latex' ? ' spellcheck="false" class="code"' : ''}>${escapeHtml(application.tailored_cv)}</textarea></label>
        <label>Recruiter message<textarea name="recruiterMessage" rows="4" required minlength="20" maxlength="4000">${escapeHtml(application.recruiter_message)}</textarea></label>
        <label>Cover letter<textarea name="coverLetter" rows="9" required minlength="100" maxlength="12000">${escapeHtml(application.cover_letter)}</textarea></label>
      </div>
      ${application.cv_format === 'latex' ? renderLatexReport(application.latex_report) : ''}
      ${renderQualityCheck(application.quality_check)}
      <div class="fact-check"><div id="facts-${id}">${renderFactCheck(parseStored(application.fact_check))}</div><button type="button" class="button ghost small" hx-post="${endpoint}/fact-check" hx-target="#facts-${id}" hx-swap="innerHTML" hx-sync="this:drop" hx-disabled-elt="this">Check facts with model</button><span class="hint">Checks the saved version. Save edits first.</span></div>
      ${renderAtsCheck(application.ats_check)}
      <div class="review-actions"><a class="text-link" href="${endpoint}/pdf">Download ATS PDF</a>${application.cv_format === 'latex' ? ` <a class="text-link" href="${endpoint}/latex">Download LaTeX ZIP</a>` : ''}<div><button type="submit" class="button ghost" data-action="save-draft" data-id="${id}">Save edits</button><button type="button" class="button primary" data-action="approve" data-id="${id}" hx-post="${endpoint}/approve" hx-include="closest form" hx-target="#dashboard" hx-swap="innerHTML" hx-validate="true" hx-confirm="Approve this reviewed application?">Approve application</button></div></div>
    </form>`;
}

export function renderJob(job) {
  return `
    <p class="eyebrow">${escapeHtml(job.company)} · ${escapeHtml(job.match_score)}% heuristic match</p>
    <h2>${escapeHtml(job.title)}</h2>
    <p>${escapeHtml(job.location)}</p>
    <div class="job-description">${escapeHtml(job.description || 'Description unavailable. Review the original posting manually; a draft cannot be prepared.')}</div>
    <div class="detail-actions"><a class="button ghost" href="${safeUrl(job.url)}" target="_blank" rel="noopener noreferrer">Original posting</a>${job.application_id || !job.description.trim() ? '' : `<button type="button" class="button primary" data-action="prepare" data-id="${escapeHtml(job.id)}" hx-post="/api/jobs/${urlId(job.id)}/prepare" hx-target="#dashboard" hx-swap="innerHTML" hx-sync="this:drop" hx-disabled-elt="this, .nav-item">Prepare application</button>`}<button type="button" class="button secondary" data-action="research" data-id="${escapeHtml(job.id)}" hx-post="/api/research" hx-vals="${escapeHtml(JSON.stringify({ jobId: job.id, goal: `Research ${job.company} and the ${job.title} role, and plan how I should apply`, view: 'research' }))}" hx-target="#dashboard" hx-swap="innerHTML" hx-sync="this:drop" hx-disabled-elt="this, .nav-item">Research</button></div>`;
}

export function renderCvText(text) {
  return `<textarea id="cv-text" name="cvText" rows="15" placeholder="Paste your complete CV here, or upload a file below." required maxlength="100000">${escapeHtml(text)}</textarea>`;
}

export function renderAssist(result) {
  let message;
  switch (result.paused) {
    case 'login':
      message = 'Paused at a sign-in page. Sign in yourself in Chrome, or save a login for this site, then select Assisted apply again.';
      break;
    case 'login-failed':
      message = 'Your saved login did not work on this site. Sign in yourself in Chrome and check the saved password.';
      break;
    case 'two-factor':
      message = 'The site asked for a sign-in code. Enter it in Chrome, then select Assisted apply again.';
      break;
    case 'captcha':
      message = 'Paused at a CAPTCHA or bot check that was not solved in time. Solve it in the Chrome tab, then select Assisted apply again. It is listed in Tracker.';
      break;
    case 'manual-form':
      message = 'Open the application form in Chrome, then select Assisted apply again. Unrecognized forms require manual completion.';
      break;
    case 'different-site':
      message = 'The tab moved to another site. Complete that portal manually; no information was filled.';
      break;
    default:
      message = `${result.filledFields} fields filled. ${result.cvAttached ? 'CV attached.' : 'No new attachment added; check the CV in Chrome.'} Review every field and submit yourself.`;
  }
  return `<p${result.paused ? ` data-paused="${escapeHtml(result.paused)}"` : ''}>${escapeHtml(message)}</p>`;
}

export function renderCounts(state) {
  return `<span class="count" id="jobs-count" hx-swap-oob="outerHTML">${state.jobs.filter((job) => job.status === 'new' && job.source !== 'import').length}</span>
    <span class="count" id="review-count" hx-swap-oob="outerHTML">${state.applications.filter((item) => item.status === 'draft').length}</span>
    <span class="count" id="applications-count" hx-swap-oob="outerHTML">${state.applications.length}</span>
    <span class="count" id="tracker-count" hx-swap-oob="outerHTML">${(state.failures || []).length}</span>`;
}

export function renderActivity({ events, nextBefore }) {
  const labels = {
    baseline: 'Existing record', draft_created: 'Draft created', draft_updated: 'Draft edited',
    approved: 'Application approved', submitted: 'Submission confirmed by you',
    assist_opened: 'Browser assistance opened', assist_paused: 'Browser assistance paused', assist_failed: 'Browser assistance failed',
    ...outcomeEventLabels,
  };
  return (events.length ? events.map((event) => `<div class="activity-item">
    <div><strong>${escapeHtml(labels[event.kind])}</strong><span class="hint">Application #${escapeHtml(event.application_id)}</span></div>
    <p>${escapeHtml(event.company)} · ${escapeHtml(event.title)}</p>
    ${event.detail ? `<p>${escapeHtml(event.detail)}</p>` : ''}
    <time datetime="${escapeHtml(event.occurred_at)}">${escapeHtml(event.occurred_at)}</time>
  </div>`).join('') : '<p>No application activity yet.</p>')
    + (nextBefore ? `<button type="button" class="button ghost" hx-get="/api/activity?before=${urlId(nextBefore)}" hx-target="this" hx-swap="outerHTML" hx-sync="this:drop" hx-disabled-elt="this">Load older activity</button>` : '');
}

function renderApplication(application) {
  const id = escapeHtml(application.id);
  const endpoint = `/api/applications/${urlId(application.id)}`;
  const ats = parseAtsCheck(application.ats_check);
  return `
    <article class="application-card" id="application-${id}">
      <div class="application-summary">
        <div class="status-row"><span class="status ${escapeHtml(application.status)}">${escapeHtml(application.status)}</span>${ats ? `<span class="ats-chip ats-${ats.status}">ATS: ${ATS_STATUS_LABELS[ats.status]}</span>` : ''}</div>
        <h3>${escapeHtml(application.title)}</h3><p>${escapeHtml(application.company)} · ${escapeHtml(application.location)}</p>${application.submitted_at ? `<p class="submitted-date">Confirmed <time datetime="${escapeHtml(application.submitted_at)}">${escapeHtml(application.submitted_at)}</time> (UTC)</p>` : ''}
      </div>
      <div class="application-actions">
        ${application.pdf_path ? `<a class="text-link" href="${endpoint}/pdf">CV PDF</a>` : '<span class="hint">Imported</span>'}
        ${application.cv_format === 'latex' && application.latex_zip_path ? `<a class="text-link" href="${endpoint}/latex">LaTeX ZIP</a>` : ''}
        <a class="button ghost small" href="${safeUrl(application.url)}" target="_blank" rel="noopener noreferrer">Open job</a>
        ${application.status !== 'draft' ? `<button type="button" class="button ghost small" hx-post="${endpoint}/interview-prep" hx-target="#prep-${id}" hx-swap="innerHTML" hx-sync="this:drop" hx-disabled-elt="this">${application.interview_prep ? 'Redo interview prep' : 'Interview prep'}</button>` : ''}
        ${application.status === 'approved' ? `<button type="button" class="button secondary small" data-action="assist" data-id="${id}" hx-post="${endpoint}/assist" hx-target="#assist-result" hx-swap="innerHTML" hx-sync="this:drop" hx-disabled-elt="this, .nav-item" hx-confirm="Open or reuse this application’s Chrome tab and fill its current form? This shares your contact details, approved cover letter and CV with the portal; attachments may upload immediately. Continue only where automated prefill is permitted.">Assisted apply</button><button type="button" class="button primary small" data-action="submitted" data-id="${id}" hx-post="${endpoint}/submit" hx-target="#dashboard" hx-swap="innerHTML" hx-confirm="Did you complete and verify the final submission in the job portal?">Confirm submitted</button>` : ''}
        ${application.status === 'draft' ? '<button type="button" class="button secondary small" data-action="open-review" hx-get="/views/review" hx-target="#dashboard" hx-swap="innerHTML">Review</button>' : ''}
      </div>
      ${application.status === 'submitted' ? renderOutcome(application) : ''}
      <div id="prep-${id}">${renderInterviewPrep(parseStored(application.interview_prep))}</div>
    </article>`;
}

function renderOutcome(application) {
  const stage = OUTCOME_STAGES.includes(application.outcome) ? application.outcome : null;
  const endpoint = `/api/applications/${urlId(application.id)}/outcome`;
  const days = daysSince(application.submitted_at);
  const quiet = !stage && days !== null && days >= FOLLOW_UP_DAYS;
  return `<div class="application-extra">
    <div class="outcome-summary">
      ${stage
        ? `<span class="outcome-badge ${escapeHtml(stage)}">${escapeHtml(OUTCOME_LABELS[stage])}</span><span class="outcome-date">Recorded <time datetime="${escapeHtml(application.outcome_at)}">${escapeHtml(application.outcome_at)}</time> (UTC)</span>${application.outcome_detail ? `<p class="outcome-detail">${escapeHtml(application.outcome_detail)}</p>` : ''}`
        : '<span class="status">Awaiting outcome</span>'}
      ${quiet ? `<span class="follow-up-due">No outcome recorded ${escapeHtml(days)} days after submission. Follow up with the employer yourself.</span><button type="button" class="button ghost small" hx-post="/api/applications/${urlId(application.id)}/follow-up" hx-target="#follow-up-${escapeHtml(application.id)}" hx-swap="innerHTML" hx-sync="this:drop" hx-disabled-elt="this">Draft follow-up</button>` : ''}
    </div>
    <div id="follow-up-${escapeHtml(application.id)}">${quiet ? renderFollowUp(parseStored(application.follow_up)) : ''}</div>
    <details class="outcome-editor">
      <summary>${stage ? 'Update outcome' : 'Record outcome'}</summary>
      <form class="outcome-form" hx-post="${endpoint}" hx-target="#dashboard" hx-swap="innerHTML" hx-sync="this:drop" hx-disabled-elt="this button, .nav-item">
        <select name="outcome" required aria-label="Outcome">${OUTCOME_STAGES.map((value) => `<option value="${value}" ${stage === value ? 'selected' : ''}>${escapeHtml(OUTCOME_LABELS[value])}</option>`).join('')}</select>
        <input name="detail" maxlength="500" placeholder="Optional private note">
        <button type="submit" class="button ghost small">Save outcome</button>
      </form>
      <p class="hint">Saved locally. Recording an outcome does not contact the employer, change the confirmed submission or edit your application.</p>
    </details>
  </div>`;
}

function parseAtsCheck(stored) {
  try {
    const check = typeof stored === 'string' && stored ? JSON.parse(stored) : null;
    return check && ATS_STATUS_LABELS[check.status] && Array.isArray(check.checks) ? check : null;
  } catch {
    return null;
  }
}

function renderAtsCheck(stored) {
  const check = parseAtsCheck(stored);
  if (!check) {
    return '<div class="ats-panel ats-pending"><div class="ats-heading"><strong>ATS parse check</strong><span class="ats-status">Not run</span></div><p>Save edits or approve to run a mechanical text-layer check on this PDF.</p></div>';
  }
  return `<div class="ats-panel ats-${check.status}">
    <div class="ats-heading"><strong>ATS parse check</strong><span class="ats-status ats-${check.status}">${ATS_STATUS_LABELS[check.status]}</span></div>
    <p>${escapeHtml(Number(check.characters) || 0)} characters across ${escapeHtml(Number(check.pages) || 0)} page(s). Mechanical check only; not an ATS guarantee.</p>
    <ul class="ats-checks">${check.checks.map((item) => `<li class="ats-${['pass', 'warn', 'fail'].includes(item.status) ? item.status : 'warn'}"><strong>${escapeHtml(item.label)}</strong><span>${escapeHtml(item.detail)}</span></li>`).join('')}</ul>
  </div>`;
}

function renderProfile(state) {
  const profile = state.profile;
  return `
    <div class="page-heading"><div><p class="eyebrow">YOUR CAREER RECORD</p><h1>One profile. Truthful tailoring.</h1><p>Files and the separate Chrome session are stored locally in <code>.data</code>. Drafting sends your CV to Gemini; assisted apply shares approved details and documents with the job portal.</p></div></div>
    <div class="profile-grid">
      <div>
        <form id="profile-form" class="panel profile-form" data-editor hx-put="/api/profile" hx-target="#profile-result" hx-swap="innerHTML" hx-sync="this:drop" hx-disabled-elt="#profile-form button, #profile-form input, #profile-form textarea, .nav-item">
          <div class="panel-heading"><div><h2>Profile</h2><p>Used for matching and application documents.</p></div></div>
          <div class="form-grid">
            <label>Full name<input name="name" autocomplete="name" maxlength="120" value="${escapeHtml(profile.name)}"></label>
            <label>Email<input name="email" type="email" autocomplete="email" maxlength="200" value="${escapeHtml(profile.email)}"></label>
            <label>Phone<input name="phone" autocomplete="tel" maxlength="80" value="${escapeHtml(profile.phone)}"></label>
            <label>Location<input name="location" autocomplete="address-level2" maxlength="160" value="${escapeHtml(profile.location)}"></label>
          </div>
          <label>Target roles <span class="hint">Comma-separated</span><input name="targetRoles" placeholder="Backend Engineer, Software Engineer" required maxlength="1000" value="${escapeHtml(profile.target_roles)}"></label>
          <label>Target locations <span class="hint">Comma-separated</span><input name="targetLocations" placeholder="Remote, London, Bengaluru" maxlength="1000" value="${escapeHtml(profile.target_locations)}"></label>
          <label>Minimum match <span id="match-value" class="hint">${escapeHtml(profile.min_match)}%</span><input name="minMatch" type="range" min="0" max="100" value="${escapeHtml(profile.min_match)}"></label>
          <label>Master CV${renderCvText(profile.cv_text)}</label>
          <button class="button primary" type="submit">Save profile</button>
          <div id="profile-result" role="status"></div>
        </form>
        <form class="panel upload-row" enctype="multipart/form-data">
          <label class="file-button">Upload CV<input name="cv" id="cv-file" type="file" accept=".pdf,.docx,.txt,.md" hx-post="/api/profile/cv" hx-trigger="change" hx-encoding="multipart/form-data" hx-params="cv" hx-target="#cv-text" hx-swap="outerHTML"></label>
          <span id="upload-status" class="hint">PDF, DOCX, TXT or MD · max 8 MB</span>
        </form>
        <form class="panel upload-row latex-upload" enctype="multipart/form-data">
          <div class="panel-heading"><div><h2>LaTeX resume</h2><p>Upload your Overleaf project ZIP. Each job gets its own edited copy, compiled locally.</p></div></div>
          <label class="file-button">Upload Overleaf ZIP<input name="project" id="latex-file" type="file" accept=".zip,application/zip" hx-post="/api/profile/latex" hx-trigger="change" hx-encoding="multipart/form-data" hx-params="project" hx-target="#latex-status" hx-swap="outerHTML"></label>
          ${renderLatexStatus(state.resume || { uploaded: false })}
        </form>
      </div>
      <div>
        <form id="source-form" class="panel source-form" hx-post="/api/sources" hx-target="#sources-list" hx-swap="innerHTML" hx-sync="this:drop" hx-disabled-elt="#source-form button, .nav-item">
          <div class="panel-heading"><div><h2>Job sources</h2><p>Use public company board slugs.</p></div></div>
          <label>Platform<select name="type"><option value="greenhouse">Greenhouse</option><option value="lever">Lever</option><option value="ashby">Ashby</option><option value="workable">Workable</option><option value="smartrecruiters">SmartRecruiters</option></select></label>
          <label>Company board slug<input name="slug" placeholder="company-name" pattern="[A-Za-z0-9_-]+" required maxlength="100"></label>
          <button class="button secondary" type="submit">Add source</button>
        </form>
        <div class="panel" id="setup-panel"><div class="panel-heading"><div><h2>Setup check</h2><p>Checks the model, LaTeX compiler, browser and search ProofLoop uses, and shows the command to fix anything missing.</p></div></div><div id="setup-result"><button type="button" class="button secondary" hx-post="/api/setup" hx-target="#setup-result" hx-swap="innerHTML" hx-disabled-elt="this">Run setup check</button></div></div>
        <div class="panel" id="answers-panel"><div class="panel-heading"><div><h2>Screening answers</h2><p>Write answers to common questions once. When a form asks something similar, ProofLoop suggests your answer and fills it only after you confirm that one answer.</p></div></div>${renderAnswers(state.answers || [])}</div>
        <form id="import-form" class="panel" enctype="multipart/form-data" hx-post="/api/import" hx-encoding="multipart/form-data" hx-target="#import-result" hx-swap="innerHTML" hx-disabled-elt="#import-form button">
          <div class="panel-heading"><div><h2>Import past applications</h2><p>A CSV from your spreadsheet, so reply rates include what you sent before. The first row names the columns: Company and Title are needed; Date applied, Status, Link and Source are used when present. Dates like 31/12/2026 are read day first.</p></div></div>
          <label class="file-button">Choose CSV<input name="file" type="file" accept=".csv,text/csv" required></label>
          <button class="button secondary" type="submit">Import</button>
          <div id="import-result" role="status"></div>
        </form>
        <div class="panel" id="edits-panel"><div class="panel-heading"><div><h2>Learning from your edits</h2><p>When you change a draft, ProofLoop keeps the last few paragraphs you rewrote and shows them to the model as examples of your style. They stay on this computer.</p></div></div><div id="edits-result"><p>${escapeHtml(state.editExamples || 0)} saved example(s).</p>${state.editExamples ? '<button type="button" class="button ghost small" hx-post="/api/edits/forget" hx-target="#edits-result" hx-swap="innerHTML" hx-confirm="Forget your saved edits?">Forget my edits</button>' : ''}</div></div>
        <div class="panel" id="vault-panel"><div class="panel-heading"><div><h2>Saved logins</h2><p>Job-site logins for assisted apply, encrypted on this computer with your passphrase. ProofLoop types a login only into that exact site over https, tries once per tab, and still stops for CAPTCHAs and sign-in codes.</p></div></div>${renderVault(state.vault || { initialized: false, unlocked: false, sites: [] })}</div>
        <form id="discover-form" class="panel" hx-post="/api/discover" hx-target="#discover-result" hx-swap="innerHTML" hx-sync="this:drop" hx-disabled-elt="#discover-form button, .nav-item">
          <div class="panel-heading"><div><h2>Discover career sites</h2><p>ProofLoop reads each company's own site, finds its job platform (Greenhouse, Lever, Ashby, Workable, SmartRecruiters, Workday) or job listings, and adds them as sources. It follows robots.txt and pauses between requests.</p></div></div>
          <label>Company websites <span class="hint">One per line, up to 50</span><textarea name="companies" rows="4" maxlength="20000" placeholder="razorpay.com&#10;https://www.zerodha.com/careers"></textarea></label>
          <label>Or search job platforms for a role <span class="hint">Needs web search set up</span><input name="role" maxlength="200" placeholder="Backend Engineer"></label>
          <label>Location for that search<input name="location" maxlength="200" placeholder="Bengaluru"></label>
          <button class="button secondary" type="submit">Discover</button>
          <div id="discover-result" role="status"></div>
        </form>
        <div class="panel"><div class="panel-heading"><div><h2>Connected boards</h2><p>Duplicates are removed automatically.</p></div></div><div id="sources-list" class="sources-list">${renderSources(state.sources)}</div></div>
        <div class="panel setup-note"><h2>Gemini CLI</h2><p>Drafting uses your existing local Gemini CLI login. Install and authenticate <code>gemini</code> before selecting “Prepare application”.</p></div>
      </div>
    </div>`;
}

function emptyState(title, message) {
  return `<div class="empty"><h3>${escapeHtml(title)}</h3><p>${escapeHtml(message)}</p></div>`;
}

function matchScore(value) {
  const score = Number(value);
  return Number.isFinite(score) ? Math.min(100, Math.max(0, score)) : 0;
}

function urlId(value) {
  return escapeHtml(encodeURIComponent(String(value ?? '')));
}

function safeUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password ? escapeHtml(url.href) : '#';
  } catch {
    return '#';
  }
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>'"]/g, (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' })[character]);
}

export function renderLatexStatus(summary) {
  if (!summary?.uploaded) {
    return '<div id="latex-status" class="hint">No LaTeX project yet. Without one, drafts use the plain Markdown CV.</div>';
  }
  const compile = summary.compile;
  const compileLine = !compile ? ''
    : compile.ok ? `<p class="ats-pass">Compiles here with ${escapeHtml(compile.engine)}.</p>`
      : compile.missingEngine ? '<p class="ats-warn">No LaTeX compiler found. Install Tectonic or TeX Live to get compiled PDFs; you can still download each tailored ZIP for Overleaf.</p>'
        : `<p class="ats-fail">Your project does not compile here: ${escapeHtml((compile.errors || [])[0] || 'unknown error')}</p>`;
  return `<div id="latex-status" class="latex-status"><p>Using <strong>${escapeHtml(summary.mainFile)}</strong> from ${escapeHtml(summary.originalName)}. Model: ${escapeHtml(summary.model)}.</p>${compileLine}<button type="button" class="button ghost small" hx-delete="/api/profile/latex" hx-target="#latex-status" hx-swap="outerHTML" hx-confirm="Stop using this LaTeX project for new drafts?">Remove</button></div>`;
}

function renderLatexReport(stored) {
  let report;
  try { report = stored ? JSON.parse(stored) : null; } catch { report = null; }
  if (!report) return '';
  const compile = report.compile || {};
  const status = compile.ok ? 'pass' : 'warn';
  const lines = [];
  if (report.summary) lines.push(`<li><strong>Changes</strong><span>${escapeHtml(report.summary)}</span></li>`);
  lines.push(`<li class="ats-${status}"><strong>Compile</strong><span>${compile.ok ? `Compiled with ${escapeHtml(compile.engine)}` : compile.missingEngine ? 'No LaTeX compiler here. The PDF is a plain-text stand-in; compile the ZIP in Overleaf.' : `Failed: ${escapeHtml((compile.errors || [])[0] || '')}. The PDF is a plain-text stand-in.`}</span></li>`);
  if (report.fallback) lines.push('<li class="ats-warn"><strong>Fallback</strong><span>The tailored version would not compile, so your original resume was kept.</span></li>');
  if (report.applied?.length) lines.push(`<li><strong>Edits applied</strong><span>${report.applied.length}</span></li>`);
  if (report.rejected?.length) lines.push(`<li class="ats-warn"><strong>Edits skipped</strong><span>${report.rejected.length} unsafe or unmatched edits were skipped.</span></li>`);
  for (const warning of report.warnings || []) lines.push(`<li class="ats-warn"><strong>Check</strong><span>${escapeHtml(warning)}</span></li>`);
  return `<div class="ats-panel ats-${status} latex-report"><div class="ats-heading"><strong>LaTeX tailoring</strong><span class="ats-status ats-${status}">${compile.ok ? 'Compiled' : 'Needs attention'}</span></div><ul class="ats-checks">${lines.join('')}</ul></div>`;
}

function renderResearch(state) {
  const provider = state.searchProvider || 'none';
  const runs = state.research || [];
  return `
    <div class="page-heading"><div><p class="eyebrow">RESEARCH AGENT</p><h1>Know the company before you apply.</h1><p>Your model plans searches, ProofLoop reads the pages, and the model writes cited findings and a plan. It only reads; it never applies or contacts anyone.</p></div></div>
    <form id="research-form" class="panel" hx-post="/api/research" hx-target="#research-list" hx-swap="afterbegin" hx-sync="this:drop" hx-disabled-elt="#research-form button, .nav-item">
      <label>What should I find out?<textarea name="goal" rows="3" required minlength="5" maxlength="500" placeholder="Which Bengaluru fintech companies hire backend engineers with Go, and what do they ask in interviews?"></textarea></label>
      <p class="hint">Search: ${provider === 'none' ? 'off. Run a local SearXNG and set SEARXNG_URL, or set SEARCH_PROVIDER=ollama with OLLAMA_API_KEY.' : escapeHtml(provider)}. Searches send only your question's search terms, not your CV.</p>
      <button class="button primary" type="submit"${provider === 'none' ? ' disabled' : ''}>Research</button>
    </form>
    <div id="research-list" class="research-list">${runs.map(renderResearchRun).join('') || ''}</div>`;
}

export function renderResearchRun(run) {
  const result = run.result || {};
  const sources = result.sources || [];
  const cite = (numbers) => (numbers || []).map((n) => {
    const source = sources.find((item) => item.n === n);
    return source ? `<a class="cite" href="${safeUrl(source.url)}" target="_blank" rel="noopener noreferrer">[${escapeHtml(n)}]</a>` : '';
  }).join('');
  return `
    <article class="panel research-run" id="research-${escapeHtml(run.id)}">
      <p class="eyebrow">${escapeHtml(run.created_at)} (UTC)</p>
      <h2>${escapeHtml(run.goal)}</h2>
      <p>${escapeHtml(result.summary)}</p>
      ${result.findings?.length ? `<h3>Findings</h3><ul>${result.findings.map((item) => `<li>${escapeHtml(item.point)} ${cite(item.sources)}</li>`).join('')}</ul>` : ''}
      ${result.plan?.length ? `<h3>Plan</h3><ol>${result.plan.map((item) => `<li><strong>${escapeHtml(item.step)}</strong>${item.why ? ` <span class="hint">${escapeHtml(item.why)}</span>` : ''}</li>`).join('')}</ol>` : ''}
      ${result.risks?.length ? `<h3>Double-check</h3><ul>${result.risks.map((item) => `<li>${escapeHtml(item)}</li>`).join('')}</ul>` : ''}
      ${sources.length ? `<details><summary>Sources (${sources.length})</summary><ol>${sources.map((item) => `<li><a href="${safeUrl(item.url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(item.title || item.url)}</a></li>`).join('')}</ol></details>` : ''}
      ${result.notes?.length ? `<p class="hint">${result.notes.map(escapeHtml).join(' · ')}</p>` : ''}
    </article>`;
}

function renderBatchResult(result) {
  if (!result) return '';
  const lines = [`<p><strong>${escapeHtml(result.prepared.length)}</strong> of ${escapeHtml(result.considered)} matches drafted.</p>`];
  if (!result.considered) lines.push('<p>No open matches above your threshold without an application. Scan, or lower your minimum match.</p>');
  for (const item of result.failed) lines.push(`<p>Job ${escapeHtml(item.jobId)}: ${escapeHtml(item.error)}</p>`);
  if (result.stopped) lines.push(`<p><strong>Stopped early:</strong> ${escapeHtml(result.stopped)}</p>`);
  return `<div class="scan-results batch-result" role="status">${lines.join('')}</div>`;
}

export function renderQueueResult(result) {
  const lines = result.done.map((item) => `<p>Application ${escapeHtml(item.applicationId)}: ${escapeHtml(item.filledFields)} fields filled${item.cvAttached ? ', CV attached' : ''}. Check it in Chrome and submit it yourself.</p>`);
  if (result.stoppedAt) {
    lines.push(`<p><strong>Paused:</strong> ${escapeHtml(result.stoppedAt.message)}</p><button type="button" class="button secondary small" data-action="batch-assist" hx-post="/api/batch/assist" hx-target="#assist-result" hx-swap="innerHTML" hx-sync="this:drop" hx-disabled-elt="this, .nav-item">Continue queue</button>`);
  } else {
    lines.push('<p>Every approved application has been opened. Confirm each one in ProofLoop after you submit it in the portal.</p>');
  }
  return lines.join('');
}

const STAGE_LABELS = { scan: 'Board scan', discover: 'Career site', prepare: 'Drafting', assist: 'Assisted apply', login: 'Sign-in' };

function jobStage(job, applications) {
  const application = applications.find((item) => item.id === job.application_id);
  if (application?.outcome) return OUTCOME_LABELS[application.outcome] || application.outcome;
  if (application) return { draft: 'Draft', approved: 'Approved', submitted: 'Submitted' }[application.status] || application.status;
  return job.status === 'skipped' ? 'Skipped' : 'Found';
}

function renderTracker(state) {
  const failures = state.failures || [];
  const jobs = (state.jobs || []).filter((job) => job.source !== 'import');
  const bySource = {};
  for (const job of jobs) bySource[job.source] = (bySource[job.source] || 0) + 1;
  const shown = jobs.slice(0, 300);
  return `
    <div class="page-heading"><div><p class="eyebrow">TRACKER</p><h1>Every job, every step, every snag.</h1><p>Everything ProofLoop found or tried, and each link that needs you, with what you need to finish it by hand.</p></div></div>
    <div class="metrics-grid" aria-label="Tracker totals">
      <div class="metric"><strong id="tracker-jobs">${jobs.length}</strong><span>Jobs found</span></div>
      <div class="metric"><strong>${state.metrics.drafts + state.metrics.approved}</strong><span>Drafted or approved</span></div>
      <div class="metric"><strong>${state.metrics.submitted}</strong><span>Confirmed submitted</span></div>
      <div class="metric"><strong id="tracker-failures">${failures.length}</strong><span>Need you</span></div>
    </div>
    <p class="tracking-note">${Object.entries(bySource).map(([source, count]) => `${escapeHtml(source)}: ${count}`).join(' · ') || 'No jobs yet. Add sources or discover career sites in Profile & sources.'}</p>
    <div class="panel"><div class="panel-heading"><div><h2>Needs you</h2><p>Failed or paused links, newest first. Each stays here until it succeeds, you confirm the submission, or you dismiss it.</p></div></div>
      <div id="failure-list" class="failure-list">${failures.length ? failures.map(renderFailure).join('') : '<p>Nothing needs you right now.</p>'}</div>
    </div>
    <div class="panel"><div class="panel-heading"><div><h2>All jobs</h2><p>${jobs.length > shown.length ? `Showing the top ${shown.length} of ${jobs.length} by match.` : 'Sorted by match.'}</p></div></div>
      <div class="table-wrap"><table class="tracker-table"><thead><tr><th>Company</th><th>Role</th><th>Source</th><th>Match</th><th>Stage</th><th></th></tr></thead><tbody>
      ${shown.map((job) => `<tr><td>${escapeHtml(job.company)}</td><td>${escapeHtml(job.title)}${job.duplicate_of ? ' <span class="duplicate-flag">duplicate?</span>' : ''}</td><td>${escapeHtml(job.source)}</td><td>${escapeHtml(job.match_score)}%</td><td>${escapeHtml(jobStage(job, state.applications))}</td><td><a class="text-link" href="${safeUrl(job.url)}" target="_blank" rel="noopener noreferrer">Open</a></td></tr>`).join('')}
      </tbody></table></div>
    </div>`;
}

function renderFailure(failure) {
  const id = urlId(failure.id);
  const actions = [];
  if (failure.url) actions.push(`<a class="button ghost small" href="${safeUrl(failure.url)}" target="_blank" rel="noopener noreferrer">Open link</a>`);
  if (failure.application_id && failure.application_status !== 'submitted') {
    actions.push(`<button type="button" class="button secondary small" data-action="manual-kit" hx-get="/views/applications/${urlId(failure.application_id)}/manual" hx-target="#job-detail" hx-swap="innerHTML">Fill manually</button>`);
  }
  if (failure.stage === 'prepare' && failure.job_id) {
    actions.push(`<button type="button" class="button secondary small" data-action="retry-prepare" hx-post="/api/jobs/${urlId(failure.job_id)}/prepare" hx-target="#dashboard" hx-swap="innerHTML" hx-sync="this:drop" hx-disabled-elt="this, .nav-item">Retry draft</button>`);
  }
  actions.push(`<button type="button" class="icon-button" data-action="dismiss-failure" hx-post="/api/failures/${id}/resolve" hx-target="#dashboard" hx-swap="innerHTML">Dismiss</button>`);
  return `<article class="failure-item" id="failure-${escapeHtml(failure.id)}">
    <div><p class="eyebrow">${escapeHtml(STAGE_LABELS[failure.stage] || failure.stage)} · <time datetime="${escapeHtml(failure.occurred_at)}">${escapeHtml(failure.occurred_at)}</time> (UTC)</p>
    <h3>${escapeHtml(failure.company && failure.title ? `${failure.company}: ${failure.title}` : failure.target)}</h3>
    <p>${escapeHtml(failure.reason)}</p>${failure.url ? `<p class="hint failure-url">${escapeHtml(failure.url)}</p>` : ''}</div>
    <div class="failure-actions">${actions.join('')}</div>
  </article>`;
}

/** Everything needed to finish an application by hand, with copy buttons. */
export function renderManualKit(application, profile) {
  const endpoint = `/api/applications/${urlId(application.id)}`;
  const field = (key, label, value, multiline = false) => value ? `<div class="kit-field"><label for="kit-${key}">${escapeHtml(label)}</label>${multiline
    ? `<textarea id="kit-${key}" rows="8" readonly>${escapeHtml(value)}</textarea>`
    : `<input id="kit-${key}" readonly value="${escapeHtml(value)}">`}<button type="button" class="button ghost small" data-copy="#kit-${key}">Copy</button></div>` : '';
  return `
    <p class="eyebrow">MANUAL-FILL KIT · ${escapeHtml(application.status)}</p>
    <h2>${escapeHtml(application.company)}: ${escapeHtml(application.title)}</h2>
    <p>Open the posting, then copy each value into the form. Answer screening questions yourself and check everything before you submit.</p>
    <div class="detail-actions"><a class="button primary" href="${safeUrl(application.url)}" target="_blank" rel="noopener noreferrer">Open application page</a><a class="button ghost" href="${endpoint}/pdf">Download CV PDF</a>${application.cv_format === 'latex' ? `<a class="button ghost" href="${endpoint}/latex">Download LaTeX ZIP</a>` : ''}</div>
    <div class="kit">
      ${field('name', 'Full name', profile.name)}
      ${field('email', 'Email', profile.email)}
      ${field('phone', 'Phone', profile.phone)}
      ${field('location', 'Location', profile.location)}
      ${field('cover', 'Cover letter', application.cover_letter, true)}
      ${field('message', 'Recruiter message', application.recruiter_message, true)}
    </div>
    ${application.status === 'approved' ? `<div class="detail-actions"><button type="button" class="button primary" data-action="submitted" hx-post="${endpoint}/submit" hx-target="#dashboard" hx-swap="innerHTML" hx-confirm="Did you complete and verify the final submission in the job portal?">Confirm submitted</button></div>` : application.status === 'draft' ? '<p class="hint">This is still a draft. Review and approve it before you submit.</p>' : ''}`;
}

export function renderDiscoverResult(report) {
  const lines = report.companies.map((item) => item.error
    ? `<p><strong>${escapeHtml(item.company)}</strong>: ${escapeHtml(item.error)}</p>`
    : `<p><strong>${escapeHtml(item.company)}</strong>: ${escapeHtml(item.boards)} boards, ${escapeHtml(item.jobs)} listings from ${escapeHtml(item.pagesRead)} pages${item.notes?.length ? ` · ${escapeHtml(item.notes[0])}` : ''}</p>`);
  if (report.search) lines.push(`<p><strong>Platform search</strong>: ${escapeHtml(report.search.boards)} boards found${report.search.notes?.length ? ` · ${escapeHtml(report.search.notes[0])}` : ''}</p>`);
  lines.push(`<p>${report.added.length ? `Added ${escapeHtml(report.added.length)} new sources. Select Scan sources on Jobs to load their openings.` : 'No new sources added.'} Sites with nothing found are listed in Tracker.</p>`);
  return lines.join('');
}

export function renderVault(status) {
  if (!status.unlocked) {
    return `<div id="vault"><form id="vault-unlock" hx-post="/api/vault/unlock" hx-target="#vault" hx-swap="outerHTML" hx-disabled-elt="#vault-unlock button">
      <label>${status.initialized ? 'Passphrase' : 'Choose a passphrase'} <span class="hint">${status.initialized ? `${status.sites.length} saved logins` : 'At least 10 characters. It cannot be recovered.'}</span><input name="passphrase" type="password" autocomplete="${status.initialized ? 'current-password' : 'new-password'}" minlength="10" required></label>
      <button class="button secondary" type="submit">${status.initialized ? 'Unlock' : 'Create vault'}</button></form></div>`;
  }
  return `<div id="vault">
    <div class="sources-list">${status.sites.length ? status.sites.map((site) => `<div class="source-item"><div><strong>${escapeHtml(site.host)}</strong><small>${escapeHtml(site.username)}</small></div><button type="button" class="icon-button" hx-delete="/api/vault/credentials/${urlId(site.id)}" hx-target="#vault" hx-swap="outerHTML" hx-confirm="Delete the saved login for ${escapeHtml(site.host)}?">Delete</button></div>`).join('') : '<p>No saved logins yet.</p>'}</div>
    <form id="vault-add" hx-post="/api/vault/credentials" hx-target="#vault" hx-swap="outerHTML" hx-disabled-elt="#vault-add button">
      <label>Site <span class="hint">The sign-in page's site, like careers.example.com</span><input name="site" required maxlength="300" autocomplete="off"></label>
      <label>Username or email<input name="username" required maxlength="320" autocomplete="off"></label>
      <label>Password<input name="password" type="password" required maxlength="1000" autocomplete="new-password"></label>
      <button class="button secondary" type="submit">Save login</button>
      <button class="button ghost" type="button" hx-post="/api/vault/lock" hx-target="#vault" hx-swap="outerHTML">Lock</button>
    </form></div>`;
}

const QUALITY_LABELS = { pass: 'Looks faithful', warn: 'Check wording', fail: 'Check facts' };

function renderQualityCheck(stored) {
  let check;
  try { check = stored ? JSON.parse(stored) : null; } catch { check = null; }
  if (!check?.checks) return '';
  return `<div class="ats-panel ats-${escapeHtml(check.status)} quality-panel">
    <div class="ats-heading"><strong>Resume quality check · ${escapeHtml(check.score)}/100</strong><span class="ats-status ats-${escapeHtml(check.status)}">${QUALITY_LABELS[check.status] || ''}</span></div>
    <p>Compares this version with your master resume and the job. It is a guide, not proof; you decide what is true.</p>
    <ul class="ats-checks">${check.checks.map((item) => `<li class="ats-${['pass', 'warn', 'fail'].includes(item.status) ? item.status : 'warn'}"><strong>${escapeHtml(item.label)}</strong><span>${escapeHtml(item.detail)}</span></li>`).join('')}</ul>
  </div>`;
}

function renderAnalytics(analytics) {
  if (!analytics || !analytics.total?.submitted) return '';
  const table = (title, rows) => `<div><h3>${escapeHtml(title)}</h3><table class="tracker-table"><thead><tr><th></th><th>Sent</th><th>Replies</th><th>Interviews</th></tr></thead><tbody>${rows.map((row) => `<tr><td>${escapeHtml(row.key)}</td><td>${escapeHtml(row.submitted)}</td><td>${escapeHtml(row.replyRate)}%</td><td>${escapeHtml(row.interviewRate)}%${row.smallSample ? ' <span class="hint">few</span>' : ''}</td></tr>`).join('')}</tbody></table></div>`;
  return `<div class="panel analytics-panel" aria-label="Response rates"><div class="panel-heading"><div><h2>What gets replies</h2><p>${escapeHtml(analytics.total.replyRate)}% of ${escapeHtml(analytics.total.submitted)} confirmed applications got a reply, and ${escapeHtml(analytics.total.interviewRate)}% an interview. Rows marked "few" have under ${escapeHtml(analytics.minSample)} applications, so treat them as early signs.</p></div></div>
    <div class="analytics-grid">${table('By source', analytics.source)}${table('By resume version', analytics.resume)}${table('By match score', analytics.match)}</div></div>`;
}

export function renderAnswers(answers) {
  return `<div id="answers">
    <div class="sources-list">${answers.length ? answers.map((item) => `<div class="source-item"><div><strong>${escapeHtml(item.question)}</strong><small>${escapeHtml(item.answer.length > 120 ? `${item.answer.slice(0, 120)}…` : item.answer)}</small></div><button type="button" class="icon-button" hx-delete="/api/answers/${urlId(item.id)}" hx-target="#answers" hx-swap="outerHTML" hx-confirm="Delete this saved answer?">Delete</button></div>`).join('') : '<p>No saved answers yet.</p>'}</div>
    <form id="answer-add" hx-post="/api/answers" hx-target="#answers" hx-swap="outerHTML" hx-disabled-elt="#answer-add button">
      <label>Question<input name="question" required minlength="3" maxlength="500" placeholder="Will you now or in the future require visa sponsorship?"></label>
      <label>Your answer<textarea name="answer" rows="2" required maxlength="4000"></textarea></label>
      <button class="button secondary" type="submit">Save answer</button>
    </form></div>`;
}

export function renderSuggestions(applicationId, suggestions) {
  if (!suggestions.length) return '';
  return `<div class="suggestions"><p><strong>Saved answers that may fit this form.</strong> Check each one is true for this job before you fill it.</p>${suggestions.map((item) => `<div class="suggestion"><div><strong>${escapeHtml(item.label)}</strong><span class="hint">Your answer: ${escapeHtml(item.answer)} · ${escapeHtml(item.confidence)}% match</span></div><button type="button" class="button secondary small" hx-post="/api/applications/${urlId(applicationId)}/fill-answer" hx-vals="${escapeHtml(JSON.stringify({ ref: item.ref, answerId: item.answerId }))}" hx-target="this" hx-swap="outerHTML" hx-confirm="${escapeHtml(`Fill “${item.label}” with “${item.answer}”?`)}">Fill</button></div>`).join('')}</div>`;
}

export function renderSetup(report) {
  const label = { ok: 'Ready', warn: 'Optional', missing: 'Missing' };
  const tone = { ok: 'pass', warn: 'warn', missing: 'fail' };
  return `<p><strong>${report.ready ? 'Everything needed is ready.' : 'Some things are missing.'}</strong></p>
    <ul class="ats-checks">${report.checks.map((check) => `<li class="ats-${tone[check.status]}"><strong>${escapeHtml(check.label)} · ${label[check.status]}</strong><span>${escapeHtml(check.detail)}${check.fix ? `<br><code>${escapeHtml(check.fix)}</code>` : ''}</span></li>`).join('')}</ul>
    <button type="button" class="button ghost small" hx-post="/api/setup" hx-target="#setup-result" hx-swap="innerHTML" hx-disabled-elt="this">Check again</button>`;
}

function parseStored(stored) {
  try { return stored ? JSON.parse(stored) : null; } catch { return null; }
}

export function renderInterviewPrep(prep) {
  if (!prep?.questions?.length) return '';
  return `<details class="application-extra interview-prep"><summary>Interview prep (${escapeHtml(prep.questions.length)} questions)</summary>
    <p class="hint">Built from your resume and the job. Check every answer is true for you before you use it.</p>
    <ol>${prep.questions.map((item) => `<li><strong>${escapeHtml(item.question)}</strong>${item.why ? `<br><span class="hint">${escapeHtml(item.why)}</span>` : ''}<p>${escapeHtml(item.outline)}</p></li>`).join('')}</ol>
    ${prep.askThem?.length ? `<h4>Questions you can ask them</h4><ul>${prep.askThem.map((item) => `<li>${escapeHtml(item)}</li>`).join('')}</ul>` : ''}
    ${prep.review?.length ? `<h4>Worth brushing up on</h4><ul>${prep.review.map((item) => `<li>${escapeHtml(item)}</li>`).join('')}</ul>` : ''}
  </details>`;
}

export function renderFollowUp(note) {
  if (!note?.body) return '';
  const key = `follow-${Math.random().toString(36).slice(2, 10)}`;
  return `<div class="follow-up-draft"><p><strong>Follow-up draft.</strong> ProofLoop never sends it. Copy it and send it yourself if you want to.</p>
    <div class="kit-row"><label>Subject<input id="${key}-subject" readonly value="${escapeHtml(note.subject)}"></label><button type="button" class="button ghost small" data-copy="#${key}-subject">Copy</button></div>
    <div class="kit-row"><label>Message<textarea id="${key}-body" readonly rows="6">${escapeHtml(note.body)}</textarea></label><button type="button" class="button ghost small" data-copy="#${key}-body">Copy</button></div></div>`;
}

const FACT_LABELS = { pass: 'All supported', warn: 'Check these', fail: 'Several unsupported' };

export function renderFactCheck(result) {
  if (!result?.claims) return '';
  const unsupported = result.claims.filter((item) => !item.supported);
  return `<div class="ats-panel ats-${escapeHtml(result.status)}"><div class="ats-heading"><strong>Model fact check · ${escapeHtml(result.claims.length)} claims</strong><span class="ats-status ats-${escapeHtml(result.status)}">${FACT_LABELS[result.status] || ''}</span></div>
    <p>A claim counts as supported only when its quote is really in your base resume. The model can still miss things, so you decide what is true.</p>
    ${unsupported.length ? `<ul class="ats-checks">${unsupported.map((item) => `<li class="ats-warn"><strong>${escapeHtml(item.claim)}</strong><span>${escapeHtml(item.note || 'Not found in your base resume.')}</span></li>`).join('')}</ul>` : '<p>Every claim it found has a matching quote in your base resume.</p>'}
  </div>`;
}

export function renderImportResult(result) {
  const skipped = result.skipped || [];
  return `<p><strong>Imported ${escapeHtml(result.imported)} application(s).</strong>${result.duplicates ? ` ${escapeHtml(result.duplicates)} were already imported.` : ''}</p>
    ${skipped.length ? `<ul class="hint">${skipped.slice(0, 20).map((item) => `<li>Line ${escapeHtml(item.line)}: ${escapeHtml(item.reason)}</li>`).join('')}</ul>${skipped.length > 20 ? `<p class="hint">and ${escapeHtml(skipped.length - 20)} more.</p>` : ''}` : ''}`;
}
