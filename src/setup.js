import { execa } from 'execa';
import { access, constants } from 'node:fs/promises';
import { chromium } from 'playwright-core';
import { dataDirectory } from './db.js';
import { llmConfig } from './llm.js';
import { semanticConfig } from './semantic.js';
import { searchConfig } from './research.js';

// One-step setup check: what ProofLoop needs on this computer, what is
// missing, and the exact command to fix each item for your system.
// Run with: bun run setup   (add --pull to download missing Ollama models)

const FIXES = {
  ollama: {
    windows: 'winget install Ollama.Ollama', mac: 'brew install ollama', linux: 'curl -fsSL https://ollama.com/install.sh | sh',
  },
  latex: {
    windows: 'Download Tectonic from https://tectonic-typesetting.github.io/ and put tectonic.exe on your PATH',
    mac: 'brew install tectonic',
    linux: "curl --proto '=https' --tlsv1.2 -fsSL https://drop-sh.fullyjustified.net | sh",
  },
  chrome: {
    windows: 'winget install Google.Chrome', mac: 'brew install --cask google-chrome', linux: 'Install Google Chrome from https://www.google.com/chrome/',
  },
  gemini: { all: 'bun add --global @google/gemini-cli, then run gemini once to sign in' },
  searxng: { all: 'Optional: run SearXNG (https://docs.searxng.org), enable the json format, and set SEARXNG_URL' },
};

export function platformName(platform = process.platform) {
  return platform === 'win32' ? 'windows' : platform === 'darwin' ? 'mac' : 'linux';
}

function fixFor(name, platform) {
  const fix = FIXES[name];
  return fix.all || fix[platform];
}

export async function runSetupChecks(options = {}) {
  const run = options.run || ((command, args) => execa(command, args, { timeout: 15000, windowsHide: true }));
  const fetchImpl = options.fetch || fetch;
  const launch = options.launchBrowser || (async (channel) => {
    const browser = await chromium.launch({ channel, headless: true, timeout: 20000 });
    await browser.close();
  });
  const env = options.env || process.env;
  const platform = platformName(options.platform);
  const checks = [];
  const add = (check) => checks.push(check);

  const bun = options.bunVersion ?? process.versions.bun;
  add(bun && compareVersions(bun, '1.4.4') >= 0
    ? { id: 'bun', label: 'Bun', status: 'ok', detail: `Bun ${bun}` }
    : { id: 'bun', label: 'Bun', status: 'missing', detail: `ProofLoop needs Bun 1.4.4 or newer${bun ? `; you have ${bun}` : ''}.`, fix: 'See https://bun.sh' });

  try {
    await (options.access || access)(dataDirectory, constants.W_OK);
    add({ id: 'data', label: 'Data folder', status: 'ok', detail: dataDirectory });
  } catch {
    add({ id: 'data', label: 'Data folder', status: 'missing', detail: `ProofLoop can't write to ${dataDirectory}.`, fix: 'Set DATA_DIRECTORY to a folder you can write to.' });
  }

  const model = llmConfig(env);
  const semantic = semanticConfig(env);
  if (model.provider === 'ollama' || semantic.enabled) {
    try {
      const response = await fetchImpl(`${model.ollamaUrl}/api/tags`, { signal: AbortSignal.timeout(5000) });
      const tags = (await response.json()).models || [];
      const have = (name) => tags.some((item) => item.name === name || item.name === `${name}:latest` || item.model === name);
      add({ id: 'ollama', label: 'Ollama', status: 'ok', detail: `Running at ${model.ollamaUrl} with ${tags.length} models` });
      const wanted = [...new Set([model.provider === 'ollama' ? model.ollamaModel : null, semantic.enabled ? semantic.model : null].filter(Boolean))];
      for (const name of wanted) {
        add(have(name)
          ? { id: `model:${name}`, label: `Model ${name}`, status: 'ok', detail: 'Downloaded' }
          : { id: `model:${name}`, label: `Model ${name}`, status: 'missing', detail: 'Not downloaded yet.', fix: `ollama pull ${name}`, pull: name });
      }
    } catch {
      add({ id: 'ollama', label: 'Ollama', status: 'missing', detail: `Not reachable at ${model.ollamaUrl}. Install it, then start it (it runs as an app, or "ollama serve").`, fix: fixFor('ollama', platform) });
    }
  }
  if (model.provider === 'gemini') {
    try {
      const { stdout } = await run('gemini', ['--version']);
      add({ id: 'gemini', label: 'Gemini CLI', status: 'ok', detail: stdout.trim().split('\n')[0] });
    } catch {
      add({ id: 'gemini', label: 'Gemini CLI', status: 'missing', detail: 'Not found. Install it, or use a local model with LLM_PROVIDER=ollama.', fix: fixFor('gemini', platform) });
    }
  }

  let latex = null;
  for (const engine of ['tectonic', 'latexmk', 'pdflatex']) {
    try {
      const { stdout } = await run(engine, ['--version']);
      latex = `${engine}: ${stdout.trim().split('\n')[0]}`;
      break;
    } catch {}
  }
  add(latex
    ? { id: 'latex', label: 'LaTeX compiler', status: 'ok', detail: latex }
    : { id: 'latex', label: 'LaTeX compiler', status: 'warn', detail: 'None found. Only needed for LaTeX resumes; without it you get a plain PDF stand-in.', fix: fixFor('latex', platform) });

  const channel = env.PROOFLOOP_BROWSER_CHANNEL || 'chrome';
  try {
    await launch(channel);
    add({ id: 'chrome', label: 'Browser for assisted apply', status: 'ok', detail: `${channel} starts` });
  } catch (error) {
    add({ id: 'chrome', label: 'Browser for assisted apply', status: 'missing', detail: `${channel} could not start: ${String(error.message).split('\n')[0].slice(0, 160)}`, fix: fixFor('chrome', platform) });
  }

  const search = searchConfig(env);
  if (search.provider === 'searxng') {
    try {
      const response = await fetchImpl(`${search.searxngUrl}/search?q=jobs&format=json`, { signal: AbortSignal.timeout(5000) });
      add(response.ok
        ? { id: 'search', label: 'Web search', status: 'ok', detail: `SearXNG at ${search.searxngUrl}` }
        : { id: 'search', label: 'Web search', status: 'warn', detail: `SearXNG answered ${response.status}. Enable the json format in its settings.`, fix: fixFor('searxng', platform) });
    } catch {
      add({ id: 'search', label: 'Web search', status: 'warn', detail: `SearXNG is not reachable at ${search.searxngUrl}.`, fix: fixFor('searxng', platform) });
    }
  } else if (search.provider === 'none') {
    add({ id: 'search', label: 'Web search', status: 'warn', detail: 'Off. Research and platform search need it.', fix: fixFor('searxng', platform) });
  } else {
    add({ id: 'search', label: 'Web search', status: search.ollamaApiKey ? 'ok' : 'missing', detail: search.ollamaApiKey ? 'Ollama web search' : 'SEARCH_PROVIDER=ollama needs OLLAMA_API_KEY.' });
  }

  const ready = checks.every((check) => check.status !== 'missing');
  return { ready, platform, checks };
}

export function compareVersions(a, b) {
  const left = String(a).split('.').map(Number);
  const right = String(b).split('.').map(Number);
  for (let index = 0; index < 3; index += 1) {
    if ((left[index] || 0) !== (right[index] || 0)) return (left[index] || 0) - (right[index] || 0);
  }
  return 0;
}

export function formatReport(report) {
  const mark = { ok: '✔', warn: '!', missing: '✘' };
  const lines = report.checks.map((check) => `${mark[check.status]} ${check.label}: ${check.detail}${check.fix ? `\n    Fix: ${check.fix}` : ''}`);
  lines.push('', report.ready ? 'Ready. Start ProofLoop with: bun run dev' : 'Fix the ✘ items above, then run bun run setup again.');
  return lines.join('\n');
}

if (import.meta.main) {
  const report = await runSetupChecks();
  console.log(formatReport(report));
  const pulls = report.checks.filter((check) => check.pull);
  if (process.argv.includes('--pull') && pulls.length) {
    for (const check of pulls) {
      console.log(`\nDownloading ${check.pull} with Ollama…`);
      await execa('ollama', ['pull', check.pull], { stdio: 'inherit' });
    }
  } else if (pulls.length) {
    console.log('\nRun bun run setup --pull to download the missing models.');
  }
  process.exitCode = report.ready ? 0 : 1;
}
