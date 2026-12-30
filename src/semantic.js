import { createHash } from 'node:crypto';
import { db } from './db.js';
import { llmConfig } from './llm.js';

// Smarter match scores: a local embedding model (Ollama) compares the
// meaning of your resume with each job, so "built payment rails" can match
// "fintech infrastructure" without shared words. The result is blended with
// the existing keyword score, and falls back to it if the model is missing.

db.exec(`CREATE TABLE IF NOT EXISTS embeddings (
  key TEXT PRIMARY KEY,
  vector BLOB NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
)`);

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
const BATCH = 16;

export function semanticConfig(env = process.env) {
  const base = llmConfig(env);
  const enabled = env.SEMANTIC_MATCH === '1' || (env.SEMANTIC_MATCH !== '0' && base.provider === 'ollama');
  const weight = Math.min(1, Math.max(0, Number(env.SEMANTIC_WEIGHT ?? 0.5)));
  return { ...base, enabled, model: env.EMBED_MODEL || 'nomic-embed-text', weight: Number.isFinite(weight) ? weight : 0.5 };
}

export function cosine(a, b) {
  let dot = 0; let normA = 0; let normB = 0;
  for (let index = 0; index < Math.min(a.length, b.length); index += 1) {
    dot += a[index] * b[index]; normA += a[index] ** 2; normB += b[index] ** 2;
  }
  return normA && normB ? dot / Math.sqrt(normA * normB) : 0;
}

/** Maps cosine similarity to 0–100; typical resume/job similarities sit between 0.35 and 0.85. */
export function similarityToScore(value, low = 0.35, high = 0.85) {
  return Math.round(Math.min(1, Math.max(0, (value - low) / (high - low))) * 100);
}

export function blendScores(heuristic, semantic, weight = 0.5) {
  if (semantic === null || semantic === undefined) return heuristic;
  return Math.round(heuristic * (1 - weight) + semantic * weight);
}

function cacheKey(model, text) {
  return createHash('sha256').update(`${model}\n${text}`).digest('hex');
}

export async function embedTexts(texts, options = {}) {
  const config = options.config || semanticConfig();
  const fetchImpl = options.fetch || fetch;
  const url = new URL(`${config.ollamaUrl}/api/embed`);
  if (!config.allowRemote && !LOOPBACK.has(url.hostname)) throw Object.assign(new Error('OLLAMA_URL must point at this computer for embeddings'), { code: 'config' });
  const vectors = new Array(texts.length);
  const missing = [];
  texts.forEach((text, index) => {
    const row = db.prepare('SELECT vector FROM embeddings WHERE key = ?').get(cacheKey(config.model, text));
    if (row) vectors[index] = Array.from(new Float32Array(new Uint8Array(row.vector).buffer));
    else missing.push(index);
  });
  for (let start = 0; start < missing.length; start += BATCH) {
    const indexes = missing.slice(start, start + BATCH);
    let response;
    try {
      response = await fetchImpl(url, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: config.model, input: indexes.map((index) => texts[index]), truncate: true }),
        signal: AbortSignal.timeout(options.timeoutMs ?? 120000),
      });
    } catch {
      throw Object.assign(new Error(`Ollama is not reachable at ${config.ollamaUrl} for embeddings.`), { code: 'unreachable' });
    }
    const body = await response.text();
    if (response.status === 404 || /not found/i.test(body)) {
      throw Object.assign(new Error(`The embedding model "${config.model}" is not downloaded. Run "ollama pull ${config.model}".`), { code: 'model_missing' });
    }
    if (!response.ok) throw Object.assign(new Error(`Ollama embeddings returned ${response.status}`), { code: 'http' });
    const payload = JSON.parse(body);
    if (!Array.isArray(payload.embeddings) || payload.embeddings.length !== indexes.length) throw Object.assign(new Error('Ollama returned unexpected embeddings'), { code: 'invalid_output' });
    indexes.forEach((index, position) => {
      const vector = payload.embeddings[position];
      vectors[index] = vector;
      db.prepare('INSERT OR REPLACE INTO embeddings (key, vector) VALUES (?, ?)').run(cacheKey(config.model, texts[index]), Buffer.from(new Float32Array(vector).buffer));
    });
  }
  return vectors;
}

export function jobText(job) {
  return `${job.title}\n${job.location || ''}\n${String(job.description || '').slice(0, 6000)}`;
}

/**
 * Scores jobs against the resume. Returns { ok, ranked: [{ id, heuristic, semantic, match }] }
 * or { ok: false, reason } when semantic matching is off or unavailable.
 */
export async function semanticRank(profile, jobs, options = {}) {
  const config = options.config || semanticConfig();
  if (!config.enabled) return { ok: false, reason: 'Semantic matching is off. It turns on with LLM_PROVIDER=ollama or SEMANTIC_MATCH=1.' };
  const resume = `${profile.target_roles || ''}\n${String(profile.cv_text || '').slice(0, 8000)}`;
  if (resume.trim().length < 50) return { ok: false, reason: 'Add your CV first.' };
  if (!jobs.length) return { ok: true, ranked: [] };
  try {
    const [resumeVector, ...jobVectors] = await embedTexts([resume, ...jobs.map(jobText)], { ...options, config });
    return {
      ok: true,
      ranked: jobs.map((job, index) => {
        const heuristic = job.heuristic_score ?? job.match_score;
        const semantic = similarityToScore(cosine(resumeVector, jobVectors[index]));
        return { id: job.id, heuristic, semantic, match: blendScores(heuristic, semantic, config.weight) };
      }),
    };
  } catch (error) {
    return { ok: false, reason: error.message };
  }
}
