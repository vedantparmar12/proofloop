import { test } from 'bun:test';
import assert from 'node:assert/strict';
import { deflateRawSync } from 'node:zlib';
import { readZip, safeRelativePath, writeZip } from '../src/zip.js';

test('round-trips files and strips one shared top folder', () => {
  const zip = writeZip({ 'resume/main.tex': '\\documentclass{article}', 'resume/img/logo.png': Buffer.from([1, 2, 3]) });
  const files = readZip(zip);
  assert.deepEqual([...files.keys()], ['main.tex', 'img/logo.png']);
  assert.equal(files.get('main.tex').toString(), '\\documentclass{article}');
  assert.deepEqual([...files.get('img/logo.png')], [1, 2, 3]);
});

test('keeps paths when files do not share a folder and drops macOS metadata', () => {
  const files = readZip(writeZip({ 'main.tex': 'a', 'sections/work.tex': 'b', '__MACOSX/._main.tex': 'junk' }));
  assert.deepEqual([...files.keys()].sort(), ['main.tex', 'sections/work.tex']);
});

test('rejects unsafe paths', () => {
  for (const name of ['../evil.tex', '/etc/passwd', 'C:/x.tex', 'a/../../b']) {
    assert.throws(() => safeRelativePath(name), /Unsafe path/);
  }
  const zip = writeZip({ 'main.tex': 'ok' });
  // Rewrite the stored name to a traversal path of the same length.
  const bad = Buffer.from(zip.toString('latin1').replaceAll('main.tex', '../a.tex'), 'latin1');
  assert.throws(() => readZip(bad), /Unsafe path/);
});

test('rejects non-zip data, too many entries and oversized content', () => {
  assert.throws(() => readZip(Buffer.from('not a zip file at all, definitely not')), /not a ZIP/);
  const many = Object.fromEntries(Array.from({ length: 6 }, (_, index) => [`f${index}.tex`, 'x']));
  assert.throws(() => readZip(writeZip(many), { maxEntries: 5, maxTotalBytes: 1e6, maxEntryBytes: 1e6 }), /more than 5 files/);
  const big = writeZip({ 'main.tex': 'x'.repeat(5000) });
  assert.throws(() => readZip(big, { maxEntries: 10, maxTotalBytes: 1e6, maxEntryBytes: 1000 }), /too large/);
  assert.ok(deflateRawSync); // zlib available
});
