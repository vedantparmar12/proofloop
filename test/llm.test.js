import { test } from 'bun:test';
import assert from 'node:assert/strict';
import { z } from 'zod';
import { contextSize, generateJson, generateText, llmConfig, parseModelJson } from '../src/llm.js';

const config = llmConfig({ LLM_PROVIDER: 'ollama', OLLAMA_MODEL: 'tiny', LLM_TIMEOUT_MS: '2000' });

function fakeFetch(replies) {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url: String(url), body: JSON.parse(init.body) });
    const next = replies.shift();
    if (next instanceof Error) throw next;
    return new Response(typeof next.body === 'string' ? next.body : JSON.stringify(next.body), { status: next.status || 200 });
  };
  return { fetch, calls };
}

test('reads provider settings with safe defaults', () => {
  assert.equal(llmConfig({}).provider, 'gemini');
  assert.equal(config.provider, 'ollama');
  assert.equal(config.ollamaUrl, 'http://127.0.0.1:11434');
  assert.throws(() => llmConfig({ LLM_PROVIDER: 'openai' }), /must be "gemini" or "ollama"/);
});

test('sends a non-streaming request to the local Ollama model', async () => {
  const { fetch, calls } = fakeFetch([{ body: { response: 'hello' } }]);
  assert.equal(await generateText('hi', { config, fetch, json: true }), 'hello');
  assert.equal(calls[0].url, 'http://127.0.0.1:11434/api/generate');
  assert.equal(calls[0].body.model, 'tiny');
  assert.equal(calls[0].body.stream, false);
  assert.equal(calls[0].body.format, 'json');
});

test('refuses a remote Ollama address unless allowed, so the CV stays local', async () => {
  const remote = llmConfig({ LLM_PROVIDER: 'ollama', OLLAMA_URL: 'http://10.0.0.5:11434' });
  await assert.rejects(generateText('x', { config: remote, fetch: async () => { throw new Error('should not be called'); } }), /must point at this computer/);
});

test('explains Ollama being off, a missing model, and timeouts', async () => {
  await assert.rejects(generateText('x', { config, fetch: fakeFetch([new TypeError('fetch failed')]).fetch }), /not reachable.*ollama serve/);
  await assert.rejects(generateText('x', { config, fetch: fakeFetch([{ status: 404, body: { error: 'model "tiny" not found, try pulling it first' } }]).fetch }), /ollama pull tiny/);
  const timeout = Object.assign(new Error('timed out'), { name: 'TimeoutError' });
  await assert.rejects(generateText('x', { config, fetch: fakeFetch([timeout]).fetch }), /timed out/);
});

test('retries once with feedback when the JSON is incomplete, then gives up clearly', async () => {
  const schema = z.object({ answer: z.string() });
  const ok = fakeFetch([{ body: { response: 'Sure! ```json\n{"wrong": 1}\n```' } }, { body: { response: '{"answer": "yes"}' } }]);
  assert.deepEqual(await generateJson('q', schema, { config, fetch: ok.fetch }), { answer: 'yes' });
  assert.match(ok.calls[1].body.prompt, /could not be used \(missing or invalid fields: answer\)/);
  const bad = fakeFetch([{ body: { response: 'nope' } }, { body: { response: 'still nope' } }]);
  await assert.rejects(generateJson('q', schema, { config, fetch: bad.fetch }), /incomplete reply twice/);
});

test('parses JSON wrapped in fences or prose', () => {
  assert.deepEqual(parseModelJson('Here you go:\n```json\n{"a": 1}\n```'), { a: 1 });
  assert.throws(() => parseModelJson(''), SyntaxError);
});

test('sizes the Ollama context to the prompt so instructions are not cut off', async () => {
  assert.equal(contextSize('short'), 8192);
  assert.equal(contextSize('x'.repeat(90000)), 65536);
  assert.equal(contextSize('x'.repeat(30000)), 16384);
  assert.equal(contextSize('x'.repeat(10)), 8192);
  const { fetch, calls } = fakeFetch([{ body: { response: 'ok' } }]);
  await generateText('y'.repeat(60000), { config, fetch });
  assert.ok(calls[0].body.options.num_ctx >= 60000 / 3);
});

test('asks Ollama for schema-constrained JSON, and falls back to plain JSON on older Ollama', async () => {
  const schema = z.object({ answer: z.string() });
  const modern = fakeFetch([{ body: { response: '{"answer":"yes"}' } }]);
  await generateJson('q', schema, { config, fetch: modern.fetch });
  assert.equal(modern.calls[0].body.format.type, 'object');
  assert.deepEqual(modern.calls[0].body.format.required, ['answer']);
  const old = fakeFetch([{ status: 400, body: { error: 'invalid format: expected "json"' } }, { body: { response: '{"answer":"ok"}' } }]);
  assert.deepEqual(await generateJson('q', schema, { config, fetch: old.fetch }), { answer: 'ok' });
  assert.equal(old.calls[1].body.format, 'json');
});
