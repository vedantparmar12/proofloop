import { test } from 'bun:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

test('upgrades an older database: keeps sources, allows new boards, adds LaTeX columns', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'proofloop-migrate-'));
  const old = new DatabaseSync(path.join(directory, 'proofloop.sqlite'));
  old.exec(`CREATE TABLE sources (id INTEGER PRIMARY KEY AUTOINCREMENT, type TEXT NOT NULL CHECK (type IN ('greenhouse', 'lever')),
    slug TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, UNIQUE(type, slug));
    INSERT INTO sources (type, slug) VALUES ('lever', 'oldco');`);
  old.close();
  process.env.DATA_DIRECTORY = directory;
  const { addSource, listSources, db } = await import('../src/db.js');
  assert.deepEqual(listSources().map((source) => `${source.type}:${source.slug}`), ['lever:oldco']);
  addSource('ashby', 'newco');
  addSource('smartrecruiters', 'otherco');
  assert.equal(listSources().length, 3);
  assert.throws(() => addSource('monster', 'x'), /CHECK/);
  const columns = db.prepare('PRAGMA table_info(applications)').all().map((column) => column.name);
  for (const name of ['cv_format', 'latex_zip_path', 'latex_report']) assert.ok(columns.includes(name), name);
});
