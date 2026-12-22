import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { createLocalD1Database } from '../backend/db/d1.ts';

test('complete migration chain applies on disposable in-memory D1', async () => {
  const db = createLocalD1Database();
  try {
    const dir = resolve('migrations');
    const names = readdirSync(dir).filter(name => name.endsWith('.sql')).sort();
    const first = names.indexOf('0006_g01_privileged_identity_approvals.sql');
    const second = names.indexOf('0007_g01_bootstrap_completion.sql');
    assert.ok(first >= 0 && second === first + 1, 'dependent seed migrations remain adjacent');
    for (const name of names.slice(0, first)) await db.exec(readFileSync(resolve(dir, name), 'utf8'));
    await db.exec(`BEGIN TRANSACTION;\n${readFileSync(resolve(dir, names[first]), 'utf8')}\n${readFileSync(resolve(dir, names[second]), 'utf8')}\nCOMMIT;`);
    for (const name of names.slice(second + 1)) await db.exec(readFileSync(resolve(dir, name), 'utf8'));

    const tables = await db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all<{ name: string }>();
    const tableNames = tables.results.map(row => row.name);
    assert.ok(tableNames.includes('synthetic_document_preview_receipts'));
    assert.ok(tableNames.includes('compliance_job_manual_declarations'));
    assert.equal(tableNames.filter(name => name.startsWith('synthetic_document_preview_receipts')).length, 1,
      'the complete chain retains one preview receipt table');
    const receiptColumns = await db.prepare('PRAGMA table_info(synthetic_document_preview_receipts)').all<{ name: string }>();
    assert.ok(receiptColumns.results.some(column => column.name === 'private_object_key'),
      'the full chain retains the private pinned-PDF object reference');
    assert.ok(receiptColumns.results.some(column => column.name === 'content_sha256'),
      'the full chain retains the pinned-PDF content digest');
    const triggers = await db.prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND tbl_name='synthetic_document_preview_receipts'").all<{name:string}>();
    assert.deepEqual(triggers.results.map(row => row.name).sort(), [
      'synthetic_preview_insert_guard', 'synthetic_preview_no_delete', 'synthetic_preview_state_transition',
    ]);
    const declarationTriggers = await db.prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND tbl_name='compliance_job_manual_declarations'").all<{ name: string }>();
    assert.deepEqual(declarationTriggers.results.map(row => row.name).sort(), [
      'compliance_job_manual_declarations_no_delete',
      'compliance_job_manual_declarations_no_replace',
      'compliance_job_manual_declarations_no_update',
    ], 'the complete chain preserves append-only manual declaration history');
    assert.deepEqual((await db.prepare('PRAGMA foreign_key_check').all()).results, []);
  } finally {
    (db as typeof db & { getSqliteHandle(): { close(): void } }).getSqliteHandle().close();
  }
});
