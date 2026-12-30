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

## Deliberately not built

- **CAPTCHA solving or bot-detection evasion.** These checks exist to stop automated use, and getting around them breaks the sites' terms. ProofLoop detects them and pauses for the person instead.
- **Pressing Submit for the person.** Each application states facts about the person, and LinkedIn and Indeed forbid automated submission. ProofLoop prepares, fills and queues; the person reviews (singly or by ticking several drafts) and submits in the portal. Approval is required before any form is filled.

## Not yet verified here

- Live calls to the Ashby, Workable and SmartRecruiters APIs (this build environment could not reach them). They follow the public API shapes and are covered by fixture tests.
- The Chrome-based tests, which need Google Chrome installed, including the new saved-login sign-in tests. They run on a normal computer with `bun run test`.
- Live discovery against real company sites and Workday boards (blocked here); covered by fake-site tests.
- A real LaTeX compile and a real Ollama model. Both are covered by fakes in the tests; run the app with Tectonic and a pulled model to check end to end.
