import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createLocalD1Database, type D1Database } from '../backend/db/d1.ts';

test('synthetic development and MYOB sandbox test databases hold isolated state', async () => {
  const databases: Record<'development' | 'sandbox', D1Database> = {
    development: createLocalD1Database(),
    sandbox: createLocalD1Database(),
  };
  try {
    for (const environment of ['development', 'sandbox'] as const) {
      const db = databases[environment];
      await db.exec('CREATE TABLE isolation_probe (environment TEXT NOT NULL)');
      await db.prepare('INSERT INTO isolation_probe(environment) VALUES(?)').bind(environment).run();
    }
    assert.equal(await databases.development.prepare('SELECT environment FROM isolation_probe').first('environment'), 'development');
    assert.equal(await databases.sandbox.prepare('SELECT environment FROM isolation_probe').first('environment'), 'sandbox');
  } finally {
    for (const db of Object.values(databases)) {
      const sqlite = (db as ReturnType<typeof createLocalD1Database> & {getSqliteHandle?: () => {close(): void}}).getSqliteHandle?.();
      sqlite?.close();
    }
  }
});
