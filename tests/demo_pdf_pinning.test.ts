import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLocalD1Database } from '../backend/db/d1.ts';
import { runLocalMigrations } from '../backend/db/migrate.ts';

test('the complete migration chain preserves private PDF pinning constraints', async () => {
  const db = createLocalD1Database();
  try {
    await runLocalMigrations(db, { disposableTest: true });

    const columns = await db.prepare('PRAGMA table_info(synthetic_document_preview_receipts)').all<{ name: string; notnull: number }>();
    const byName = new Map(columns.results.map(column => [column.name, column]));
    assert.equal(byName.get('private_object_key')?.notnull, 1);
    assert.equal(byName.get('content_sha256')?.notnull, 1);
    assert.equal(byName.get('source_sha256')?.notnull, 1);

    const uniqueIndexes = await db.prepare("PRAGMA index_list('synthetic_document_preview_receipts')").all<{ name: string; unique: number }>();
    const uniqueIndexNames = uniqueIndexes.results.filter(index => index.unique === 1).map(index => index.name);
    const uniqueIndexColumns = await Promise.all(uniqueIndexNames.map(async name => {
      const indexedColumns = await db.prepare(`PRAGMA index_info('${name.replaceAll("'", "''")}')`).all<{ name: string }>();
      return indexedColumns.results.map(column => column.name);
    }));
    assert.ok(uniqueIndexColumns.some(names => names.length === 1 && names[0] === 'private_object_key'),
      'private PDF object keys have a single-column unique index');

    const transition = await db.prepare("SELECT sql FROM sqlite_master WHERE type='trigger' AND name='synthetic_preview_state_transition'").first<{ sql: string }>();
    assert.ok(transition?.sql, 'the receipt lifecycle transition guard survives the complete chain');
    assert.match(transition.sql, /SYNTHETIC_PREVIEW_RECEIPT_IMMUTABLE/);
  } finally {
    (db as typeof db & { getSqliteHandle(): { close(): void } }).getSqliteHandle().close();
  }
});
