import { execa } from 'execa';
import { z } from 'zod';
import { dataDirectory } from './db.js';

// One place for model calls so drafting, LaTeX tailoring and research share
// the same provider choice, timeouts, and error messages.

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
let structuredOutputs = true;

function jsonSchemaFor(schema) {
  try {
    return z.toJSONSchema(schema, { io: 'input' });
  } catch {
    return 'json';
  }
}

export function llmConfig(env = process.env) {
  const provider = (env.LLM_PROVIDER || 'gemini').toLowerCase();
  if (!['gemini', 'ollama'].includes(provider)) {
    throw new Error(`LLM_PROVIDER must be "gemini" or "ollama", not "${provider}"`);
  }
  const timeoutMs = Number(env.LLM_TIMEOUT_MS || (provider === 'ollama' ? 300000 : 120000));
  return {
    provider,
    timeoutMs: Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 120000,
    ollamaUrl: (env.OLLAMA_URL || 'http://127.0.0.1:11434').replace(/\/+$/, ''),
    ollamaModel: env.OLLAMA_MODEL || 'qwen2.5:7b-instruct',
    allowRemote: env.OLLAMA_ALLOW_REMOTE === '1',
  };
}

export function providerLabel(config = llmConfig()) {
  return config.provider === 'ollama' ? `Ollama (${config.ollamaModel})` : 'Gemini CLI';
}

export class ModelError extends Error {
  constructor(message, { code = 'model_error' } = {}) {
    super(message);
    this.name = 'ModelError';
    this.code = code;
  }
}

/** Plain text completion from the configured provider. */
export async function generateText(prompt, options = {}) {
  const config = options.config || llmConfig();
  if (config.provider === 'ollama') return ollamaGenerate(prompt, config, options);
  return geminiGenerate(prompt, config);
}

/**
 * JSON completion validated against a zod schema. A malformed or incomplete
 * reply is retried once with the validation problem fed back, because small
 * local models often drop a field or wrap JSON in prose.
 */
export async function generateJson(prompt, schema, options = {}) {
  const config = options.config || llmConfig();
  const attempts = 1 + (options.retries ?? 1);
  let lastProblem = '';
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const fullPrompt = lastProblem
      ? `${prompt}\n\nYour previous reply could not be used (${lastProblem}). Reply again with only the JSON object.`
      : prompt;
    const raw = await generateText(fullPrompt, { ...options, config, json: true, schema });
    try {
      return schema.parse(parseModelJson(raw));
    } catch (error) {
      lastProblem = error instanceof z.ZodError
        ? `missing or invalid fields: ${error.issues.map((issue) => issue.path.join('.') || issue.message).join(', ')}`
        : 'it was not valid JSON';
    }
  }
  throw new ModelError(`${providerLabel(config)} returned an incomplete reply twice. Please try again or use a larger model.`, { code: 'invalid_output' });
}

export function parseModelJson(value) {
  if (typeof value !== 'string' || !value.trim()) throw new SyntaxError('empty reply');
  const cleaned = value.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start < 0 || end <= start) throw new SyntaxError('no JSON object');
  return JSON.parse(cleaned.slice(start, end + 1));
}

async function ollamaGenerate(prompt, config, options) {
  let url;
  try {
    url = new URL(`${config.ollamaUrl}/api/generate`);
  } catch {
    throw new ModelError(`OLLAMA_URL is not a valid address: ${config.ollamaUrl}`, { code: 'config' });
  }
  if (!config.allowRemote && !LOOPBACK.has(url.hostname)) {
    // The prompt carries the CV; keep it on this machine unless the user opts in.
    throw new ModelError('OLLAMA_URL must point at this computer. Set OLLAMA_ALLOW_REMOTE=1 to send prompts elsewhere.', { code: 'config' });
  }
  const fetchImpl = options.fetch || fetch;
  let response;
  try {
    response = await fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: config.ollamaModel,
        prompt,
        stream: false,
        // Structured outputs: Ollama constrains the reply to the schema, which
        // saves retries with small models. Older Ollama falls back to plain JSON.
        ...(options.json ? { format: options.schema && structuredOutputs ? jsonSchemaFor(options.schema) : 'json' } : {}),
        options: { temperature: options.temperature ?? 0.2, num_ctx: contextSize(prompt, options.numCtx) },
      }),
      signal: AbortSignal.timeout(config.timeoutMs),
    });
  } catch (error) {
    if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
      throw new ModelError(`Ollama timed out after ${Math.round(config.timeoutMs / 1000)} seconds. Try a smaller model or raise LLM_TIMEOUT_MS.`, { code: 'timeout' });
    }
    throw new ModelError(`Ollama is not reachable at ${config.ollamaUrl}. Start it with "ollama serve" and retry.`, { code: 'unreachable' });
  }
  const bodyText = await response.text();
  if (response.status === 400 && options.schema && structuredOutputs && /format|schema/i.test(bodyText)) {
    structuredOutputs = false;
    return ollamaGenerate(prompt, config, options);
  }
  if (!response.ok) {
    let detail = bodyText.slice(0, 240);
    try { detail = JSON.parse(bodyText).error || detail; } catch {}
    if (response.status === 404 || /not found|pull/i.test(detail)) {
      throw new ModelError(`The model "${config.ollamaModel}" is not downloaded. Run "ollama pull ${config.ollamaModel}" and retry.`, { code: 'model_missing' });
    }
    throw new ModelError(`Ollama returned ${response.status}: ${detail}`, { code: 'http' });
  }
  let payload;
  try {
    payload = JSON.parse(bodyText);
  } catch {
    throw new ModelError('Ollama returned an unreadable response.', { code: 'invalid_output' });
  }
  if (typeof payload.response !== 'string') {
    throw new ModelError('Ollama returned no text.', { code: 'invalid_output' });
  }
  return payload.response;
}

async function geminiGenerate(prompt, config) {
  try {
    const result = await execa('gemini', [], {
      cwd: dataDirectory,
      input: prompt,
      timeout: config.timeoutMs,
      windowsHide: true,
      env: { NO_COLOR: '1' },
    });
    return result.stdout;
  } catch (error) {
    if (error.code === 'ENOENT') {
      throw new ModelError('Gemini CLI is not installed or is not on PATH.', { code: 'unreachable' });
    }
    if (error.timedOut) {
      throw new ModelError(`Gemini CLI timed out after ${Math.round(config.timeoutMs / 1000)} seconds. Please try again.`, { code: 'timeout' });
    }
    if (/set an Auth method|authentication|not logged in/i.test(`${error.stderr || ''} ${error.message || ''}`)) {
      throw new ModelError('Gemini CLI is not authenticated. Run gemini interactively and sign in with Google, then retry.', { code: 'auth' });
    }
    const detail = String(error.stderr || '').trim().split('\n')[0].slice(0, 240);
    throw new ModelError(`Gemini CLI could not answer${detail ? `: ${detail}` : '. Check your Gemini CLI setup and retry.'}`);
  }
}

/**
 * Ollama silently drops the start of a prompt that does not fit its context
 * window, which loses the instructions. Size the window to the prompt
 * (about 3 characters per token, plus room for the reply), within limits.
 */
export function contextSize(prompt, requested) {
  const needed = Math.ceil(String(prompt).length / 3) + 4096;
  const size = Math.max(requested || 0, needed, 8192);
  return Math.min(Math.pow(2, Math.ceil(Math.log2(size))), Number(process.env.OLLAMA_MAX_CTX || 65536));
}
