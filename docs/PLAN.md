# ProofLoop v0.2 plan: local model, LaTeX resumes, research, wider search

This plan covers the work on the `feature/latex-ollama-agent` branch: what was asked, how it is built, the edge cases, and what is deliberately left out.

## Goals

1. Keep the master resume as an Overleaf LaTeX project, and tailor its source for each job instead of a Markdown CV.
2. Run on a locally downloaded model through Ollama, with Gemini CLI still available.
3. Research companies and roles on the web with the local model, then plan.
4. Find more openings and handle many applications at once, with the person still in control.
5. Test every step.

## Architecture

```text
Overleaf ZIP ──► zip.js (safe unpack) ──► latex.js ──► model edits (find/replace, guarded)
                                              │            │
                                              │            └─► llm.js ──► Ollama (local) or Gemini CLI
                                              ▼
                                   compile (tectonic / latexmk / pdflatex, shell escape off)
                                              │ fail ─► model repair (≤2) ─► fallback to original
                                              ▼
                                  tailored PDF + ZIP per application ──► Review ──► Approve
                                                                                     │
connectors.js (Greenhouse, Lever, Ashby, Workable, SmartRecruiters) + JobSpy        ▼
        │                                                         queue.js: assisted apply one by one,
        ▼                                                         pause on login / CAPTCHA / unknown form
  scan (manual or timed) ──► rank ──► dedupe ──► batch prepare (top N)
research.js: model plans searches ──► SearXNG / Ollama web search ──► read public pages ──► cited report + plan
```

## Phases

| Phase | What | Status |
| --- | --- | --- |
| 1 | `llm.js` provider layer: Ollama or Gemini, timeouts, clear errors, JSON retry | Built, tested |
| 1 | Overleaf ZIP import, guarded LaTeX edits, local compile, repair and fallback, ZIP download, editable LaTeX in Review | Built, tested with a fake compiler |
| 2 | Research agent with cited findings, plan and risks | Built, tested with fake search and pages |
| 3 | Ashby, Workable, SmartRecruiters boards; timed scans; cross-board duplicate check | Built, tested with fixtures (not yet against live APIs) |
| 3 | Batch prepare top N, batch approve ticked drafts, assisted-apply queue | Built; queue logic tested, browser step needs Chrome |
| 4 | Tracker: every job found, every failed or paused link with its reason, and a manual-fill kit | Built, tested through the server |
| 4 | Wide discovery: read any company's site for its job platform or schema.org job listings, Workday boards, career-page sources, and web search across job platforms for a role | Built, tested with fake sites (not yet against live sites) |
| 4 | Saved logins, encrypted locally, used by assisted apply on the matching site only | Built; vault tested, the browser sign-in test needs Chrome |

## Edge cases and how each is handled

| Case | Handling |
| --- | --- |
| Ollama not running | Clear message to run `ollama serve`; batch stops instead of failing every job |
| Model not downloaded | Message with the exact `ollama pull <model>` command |
| Slow model | `LLM_TIMEOUT_MS` (default 5 minutes for Ollama); timeout message suggests a smaller model |
| Model returns prose or broken JSON | One retry that tells the model what was wrong; then a clear failure |
| Model invents facts | Prompt forbids it; new numbers not in the original resume are flagged for review |
| Model edit breaks LaTeX | Edits are find/replace on the body only; unsafe commands, unbalanced braces or environments, and duplicate or missing matches are skipped; bare `% & # _ $` in new prose are escaped |
| Compile still fails | The model gets the compiler errors and up to two repair tries; then the original resume is kept and the report says so |
| No LaTeX compiler installed | A plain-text PDF stand-in is made so the flow still works, and the tailored ZIP can be compiled in Overleaf |
| Project uses a package not installed | Tectonic is recommended because it downloads packages itself; compiler errors are shown |
| Malicious or odd ZIP | Path traversal, absolute paths, symlinks, encryption, ZIP64, too many files and oversized content are refused |
| Several main `.tex` files | Asks the person to name the resume `main.tex` |
| Prompt carries the CV | Ollama must be on this computer unless `OLLAMA_ALLOW_REMOTE=1` |
| Web pages try to instruct the model | Pages are wrapped as untrusted data; the research agent only reads and cannot act |
| Research fetches a local address | Local, private and link-local addresses are refused, including after redirects |
| Search provider rate limits | Reported; no retry loop |
| Same role on two boards | Flagged in the Jobs list; preparing a second application for it is refused |
| Double-click or overlapping prepare | Second request is refused while the first runs |
| Board rate limits (429) | Reported per source; scans run one at a time; timed scans no more than every 30 minutes |
| Login wall or CAPTCHA in a portal | Assisted apply pauses on that application and says so; the person handles it in Chrome and selects Continue queue |
| Form changed or not recognised | Pauses as a manual form; ProofLoop never guesses fields |
| Redirect to another site | Pauses; the person continues there |
| Several applications on one portal | The queue waits `ASSIST_HOST_DELAY_MS` (default 15 s) between visits to the same host |

## Phase 4 details

**Tracker.** Every scan, discovery, draft, assisted-apply and sign-in failure is saved with the link and a plain reason, one open row per thing, and refreshed if it fails again. It clears when the step later succeeds, when you confirm the submission, or when you dismiss it. Each application in the list has **Fill manually**: the posting link, your name, email, phone and location, the cover letter and recruiter message with copy buttons, and the tailored CV PDF and LaTeX ZIP. The **All jobs** table shows every job found with its source, match and stage.

**Wide discovery.** Many companies do not use a famous board. For each company site you give it, ProofLoop reads the home page, `/careers`, `/jobs` and up to a few more career-looking links on the same site. It recognises Greenhouse, Lever, Ashby, Workable, SmartRecruiters and Workday links, adds them as sources, and reads schema.org `JobPosting` data (the format Google for Jobs uses) from any career page, adding that page as a source too. With web search set up, it can also search each job platform for a role to find company boards you didn't know about. Paid auto-search tools work from crawled indexes like this; ProofLoop builds yours locally and politely: it obeys robots.txt (including Crawl-delay), waits at least 2 s between requests to one host, reads at most 6 pages per company and 50 companies per run, refuses local and private addresses, and stops on a 429.

**Saved logins.** You create the vault with a passphrase; ProofLoop derives a key with scrypt and encrypts each username and password together with AES-256-GCM. Only the site's host is stored in plain text, so logins can be matched. The key exists only in memory while the vault is unlocked (it locks after 30 idle minutes and on restart), and passwords are never returned by the API, logged or written to the tracker. Assisted apply uses a login only when the page's host is the saved host or a subdomain of it, and only over https. It tries once per tab: a wrong password pauses as a failed sign-in instead of retrying and risking a lockout. CAPTCHAs and one-time codes still pause for you. A forgotten passphrase cannot be recovered; **reset** deletes every saved login.

| Case | Handling |
| --- | --- |
| Look-alike sign-in page | No login is typed: the host must match the saved site exactly or be its subdomain |
| Wrong or changed password | One try per tab, then a "sign-in failed" entry in the tracker |
| Sign-in in two steps (email page, then password page) | Not recognised yet; pauses so you sign in yourself |
| Single sign-on to another site | Pauses as a different site |
| Site disallows crawling | That page is skipped and the reason is shown |
| Site has no job platform or listings ProofLoop can read | Listed in the tracker so you can find its careers page yourself |
| Same company found twice | Sources are added only once |

## Rate limits and CAPTCHAs (phase 5)

**Rate limits.** Every outside request (board APIs, career pages, search, research pages) goes through `src/http.js`:

- a [p-queue](https://github.com/sindresorhus/p-queue) per host: at most 2 requests at once and at least 1 s between starts, so ProofLoop never bursts at one site;
- retries for 429, 502, 503, 504 and network errors, at most 3, with exponential backoff and full jitter (a random wait up to 0.5 s, 1 s, 2 s, … capped at 30 s), which spreads retries out instead of hammering in step;
- `Retry-After` (seconds or a date) is obeyed and holds every request to that host; a wait longer than 2 minutes is reported instead of waited out;
- `RateLimit-Remaining`/`X-RateLimit-Remaining` at 0 pauses the host until the reset time;
- after 3 rate-limit or busy answers in a row, the host cools down for 5 minutes and requests to it fail fast with a clear message (shown in Tracker);
- conditional requests: ETag and Last-Modified are stored in SQLite, so an unchanged board answers 304 and costs almost nothing;
- identical GETs in flight are joined and repeats within 5 minutes come from memory;
- each attempt gets its own timeout, so waiting in a queue never counts against it.

Official JSON APIs (Greenhouse, Lever, Ashby, Workable, SmartRecruiters, Workday) are always preferred to reading pages, and discovery still obeys robots.txt and Crawl-delay.

**CAPTCHAs.** `src/challenge.js` recognises Google reCAPTCHA, hCaptcha, Cloudflare Turnstile and its challenge page, DataDome, HUMAN (PerimeterX), Arkose Labs, GeeTest, AWS WAF and generic "verify you are human" pages, by page markers, headers and titles. Then:

- in assisted apply, the visible Chrome tab is brought forward, a notice appears (dashboard toast, desktop notification if allowed, server log), and ProofLoop waits up to `ASSIST_CHALLENGE_WAIT_MS` (2 minutes) for you to solve it. When it's gone, filling carries on by itself. If not, the application pauses with a Tracker entry naming the check;
- in scans, discovery and research, a bot check is reported once and that site is skipped, never retried.

The honest ways to see fewer checks are built in: fewer and slower requests, APIs and feeds instead of pages, conditional requests, and your own real, signed-in browser profile reused across applications (`.data/chromium-profile`), which sites trust more than a fresh session.

Bypass tools exist (paid solving services, solver libraries, stealth and fingerprint-spoofing browser plugins). ProofLoop does not use them: they break the sites' terms, can get your accounts banned or flagged, and their whole purpose is to evade the checks sites use to tell people from bots.

## Phase 6: quality, smarter matching, answers, analytics, setup

| Feature | How it works | Limits |
| --- | --- | --- |
| Resume quality check | Each tailored resume is compared with your master resume and the job, at drafting and on every save. It flags job keywords and numbers that appear only in the tailored version (possible invented facts), other new names or tools, supported keywords that were dropped, and gaps. Score out of 100 in Review. | Word-level, not meaning-level: a reworded true claim can be flagged, and a false claim in familiar words can pass. Advisory; never blocks approval. |
| Smarter match scores | With Ollama (or `SEMANTIC_MATCH=1`), your resume and each open job are embedded with `EMBED_MODEL` (default `nomic-embed-text`), compared by cosine similarity, and blended 50/50 (`SEMANTIC_WEIGHT`) with the keyword score after each scan or with `POST /api/rerank`. Vectors are cached in SQLite. Hover a score to see both parts. | Falls back to keyword scores, with the reason shown, if the model is missing. |
| Screening answer bank | Save answers in Profile. After assisted apply fills a form, empty questions are matched to saved answers (including different wordings of sponsorship, work authorisation, salary, notice period, relocation, and so on). Each suggestion has its own Fill button and confirmation; nothing is filled without it. Select boxes only take an answer that is one of their options. | Checkboxes and radio buttons are left to you. Suggestions appear for single assisted apply, not the batch queue. |
| Response-rate analytics | Applications shows reply and interview rates by source, resume version (a short fingerprint of the master resume or LaTeX project used) and match band. Only confirmed submissions and outcomes you recorded count; groups under 5 are marked "few". | Applications made before this update show as "(earlier)". |
| Setup check | `bun run setup` (or Profile → Run setup check) checks Bun, the data folder, Ollama and its models, Gemini CLI, a LaTeX compiler, Chrome and web search, and prints the fix command for Windows, macOS or Linux. `bun run setup --pull` downloads missing Ollama models. | It installs nothing else for you. |

## Edge-case review (Dec 30)

Fixed after a full review of this branch:

| Problem | Fix |
| --- | --- |
| A web page could read the local app through DNS rebinding (only Origin was checked) | Requests must use the host 127.0.0.1, localhost or [::1] |
| A saved login could be typed into a create-account form (Workday-style flows) | Forms with two password boxes, `new-password`, or sign-up wording pause for you instead |
| Ollama silently drops the start of a long prompt, losing the instructions | The context window is sized to each prompt (`OLLAMA_MAX_CTX` caps it) |
| A main `.tex` file in a subfolder compiled from the wrong folder | Compiles from the project root, like Overleaf |
| A first Tectonic run can exceed 2 minutes while it downloads packages | `LATEX_TIMEOUT_MS`, default 3 minutes, with a clear message |
| Two listings of one role prepared at the same moment gave two drafts | The in-progress guard is keyed by role, not by listing |
| The vault locked 30 minutes after unlocking, even mid-use | It locks after 30 idle minutes; each use resets the timer |
| A failed sign-in stayed in Tracker after a later clean run | A clean run settles every open entry for that application |
| One odd link during discovery could lose the other boards found | Bad links are skipped one by one |
| A second Scan within 5 minutes could show cached results | The in-memory cache lasts 1 minute; ETags keep refreshes cheap |
| A Chrome profile left locked after a crash gave a raw error | Clear messages for a locked profile or missing Chrome; `PROOFLOOP_BROWSER_CHANNEL` allows Chromium |

Known and accepted for now: the vault passphrase cannot be changed or recovered (reset deletes saved logins); number warnings can flag LaTeX lengths such as `2pt`.

## Security review (Dec 30, after merging #2)

| Severity | Finding | Fix |
| --- | --- | --- |
| Critical / High (Windows) | `cross-spawn` 7.0.6 (via execa): command and argument injection when spawning on Windows | Updated to 7.1.x; `bun audit` is clean |
| High / Moderate | `domutils` 3.x (via html-to-text): CPU and stack exhaustion on deeply nested HTML from untrusted pages | Overridden to 4.1.2 |
| Medium | SSRF: IPv4-mapped IPv6 in hex (`[::ffff:7f00:1]`, which URLs normalise to), NAT64, 6to4 and the full link-local range passed the private-address check | Addresses are fully parsed; embedded IPv4 is checked |
| Medium | LaTeX: `^^5c` escapes could spell a blocked command; file-reading commands (`\includegraphics`, `\lstinputlisting`, `\import`…) were allowed in model edits; TeX Live could read any file | Those are blocked in edits, and TeX runs with `openin_any=p`, `openout_any=p`, `shell_escape=f` |
| Medium | Cross-site GETs (an `<img>` on any site) could trigger side effects such as the setup check | Requests marked cross-site or same-site by the browser are refused; setup is POST only |
| Low | A job link from a feed could point Chrome, with your details, at this computer or your router | Assisted apply refuses loopback and private addresses (`PROOFLOOP_ALLOW_LOCAL_PORTALS=1` for tests) |
| Low | Prompt injection in a job page could steer a draft to include a link or email | Links and emails not in your master resume are flagged in the quality check, in the resume and both letters |
| Low | Vault used scrypt N=2^15 | New vaults use N=2^17 (OWASP); older vaults keep working |
| Hardening | No CSP or frame protection | Strict CSP (`script-src 'self'`), `X-Frame-Options: DENY` |

Checked and fine: binding to 127.0.0.1 with Host and Origin checks; ZIP import (path traversal, symlinks, sizes, lying headers); shell commands use argument arrays, never a shell; HTML output is escaped; model replies are schema-checked and the model has no tools that act. Accepted risk: the crawler checks an address before fetching, and a DNS answer that changes in between could still reach a private address.

## Simplification

- LaTeX drafts now take one model call (resume edits and both letters together) instead of two, so a local model reads the resume and job once.
- Ollama gets the zod schema as a JSON Schema (structured outputs), which cuts invalid replies and retries; older Ollama falls back to plain JSON.
- Removed unused code: the old combined login/CAPTCHA pause, the unused `retryable` flag, an unused HTTP `clear()`, an unused extensions list and the `includeCv` option. Pause messages live in one place.

## Phase 7: interview prep, follow-ups, fact check, style, import

- `src/assistant.js`: three on-demand model calls, each schema-checked. Interview prep and follow-ups use only the resume and job (and research for that job). The fact check keeps a claim as supported only when its quoted evidence is found in the normalised base resume, so a model that says yes without real evidence is caught.
- Follow-ups are drafts to copy. ProofLoop has no way to send them, and offers them only for submitted applications with no outcome after 10 days.
- `src/edits.js`: on save, changed paragraphs are paired with their closest original (word overlap of at least 0.3) and the 8 most recent pairs are kept in SQLite. Drafts include them as style examples, marked as style only and not facts.
- `src/importer.js`: an RFC 4180 CSV reader, header aliases (Employer, Role, Position, Status, Board and more), day-first dates, a 2 MB and 2000-row limit, non-http links dropped, future dates refused. Imports run in one transaction, are keyed by a hash of each row so a second import adds nothing, and record no draft or submit events that did not happen. Without a date the submission date stays empty.
- Edge cases: an edit that rebuilds badly is not learned (learning runs after the save succeeds); a fact check result is cleared when the draft changes; imported rows have no CV link and no match score, and analytics show them as "Imported" and "Not scored".

## Two-step sign-ins

Many sites ask for the email first and the password on the next page. Assisted apply now handles this with a saved login for that site:

- It treats a page as the email step only when a form has one visible text field (email or username), no file uploads, a Next, Continue or Sign in button, and a sign-in heading or title. A heading such as "Create your account" is never treated as a sign-in.
- It types the saved username (or keeps it if you already typed the same one), presses Next once, and waits up to 10 seconds for the password field, then signs in as before.
- It stops for you when: no login is saved for the site, you typed a different account, the next page is on another site (single sign-on), a sign-in code or CAPTCHA shows, no password field appears (for example a sign-in link sent by email, or a passkey), or the password was wrong (tried once, never in a loop).

## Deliberately not built

- **CAPTCHA solving or bot-detection evasion.** These checks exist to stop automated use, and getting around them breaks the sites' terms. ProofLoop detects them and pauses for the person instead.
- **Pressing Submit for the person.** Each application states facts about the person, and LinkedIn and Indeed forbid automated submission. ProofLoop prepares, fills and queues; the person reviews (singly or by ticking several drafts) and submits in the portal. Approval is required before any form is filled.

## Not yet verified here

- Live calls to the Ashby, Workable and SmartRecruiters APIs (this build environment could not reach them). They follow the public API shapes and are covered by fixture tests.
- The Chrome-based tests, which need Google Chrome installed, including the new saved-login sign-in tests. They run on a normal computer with `bun run test`.
- Live discovery against real company sites and Workday boards (blocked here); covered by fake-site tests.
- A real LaTeX compile and a real Ollama model. Both are covered by fakes in the tests; run the app with Tectonic and a pulled model to check end to end.
