import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createLocalD1Database, type LocalD1Database } from '../backend/db/d1.ts';
import { G01_MIGRATION_MANIFEST, planLocalMigrations } from '../backend/db/migrate.ts';
import { createAuthenticationService } from '../backend/workers/auth.ts';
import { handleCustomers } from '../backend/workers/routes/customers.ts';
import { SandboxMyobGateway } from '../src/services/myobGateway.ts';
import { createFirebaseFixture } from './support/firebaseTokens.ts';
import { applyG01TestMembershipEvent, G01_TEST_AUTH, installG01TestAuthFixtures, setG01TestMembershipRole } from './support/g01SyntheticFixtures.ts';

async function setupCustomerTestDb(): Promise<LocalD1Database> {
  const db = createLocalD1Database() as LocalD1Database;
  const verified = G01_MIGRATION_MANIFEST.map(([name]) => ({
    name,
    bytes: readFileSync(resolve('migrations', name)),
  }));
  const { before, pair, after } = planLocalMigrations(verified);
  for (const m of before) await db.exec(m.bytes.toString('utf8'));
  await db.exec(`BEGIN TRANSACTION;\n${pair[0].bytes.toString('utf8')}\n${pair[1].bytes.toString('utf8')}\nCOMMIT;`);
  for (const m of after) await db.exec(m.bytes.toString('utf8'));
  await db.exec(readFileSync(resolve('migrations/0021_customers_myob.sql'), 'utf8'));
  await installG01TestAuthFixtures(db);
  return db;
}

function makeCall(
  db: LocalD1Database,
  authentication: ReturnType<typeof createAuthenticationService>,
  defaultToken: string,
  gateway?: SandboxMyobGateway
) {
  const env = { DB: db, ENVIRONMENT: 'test', FIREBASE_PROJECT_ID: 'cabms-test' };
  return async (
    workspace: string,
    path: string,
    options: {
      method?: string;
      body?: unknown;
      token?: string;
      headers?: Record<string, string>;
    } = {}
  ) => {
    const method = options.method ?? 'GET';
    const token = options.token ?? defaultToken;
    const [pathOnly, queryString] = path.split('?');
    const segments = pathOnly.split('/').filter(Boolean);
    const customerId = segments[0] && segments[0] !== 'check-duplicate' ? segments[0] : undefined;
    const action = segments[0] === 'check-duplicate' ? 'check-duplicate' : segments[1];
    const req = new Request(
      `http://local/api/v1/workspaces/${workspace}/customers${pathOnly ? `/${pathOnly}` : ''}${queryString ? `?${queryString}` : ''}`,
      {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(options.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...(options.headers ?? {}),
      },
      ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
    });
    return handleCustomers(req, env, workspace, customerId, action, `req_${crypto.randomUUID()}`, authentication, gateway);
  };
}

test('SandboxMyobGateway provides idempotent, clearly labeled sandbox write-through, retry, and reconciliation', async () => {
  const gateway = new SandboxMyobGateway();
  assert.equal(gateway.mode, 'mock');
  assert.equal(gateway.isSandbox, true);

  const first = await gateway.writeThroughCustomer(
    'solarcell',
    {
      name: 'Sandbox Solar Client',
      contactPerson: 'Jane Doe',
      email: 'jane@sandbox.invalid',
      phone: '0411222333',
      billingAddress: '10 Sun St',
      brandAffiliations: ['solarcell', 'smart_home'],
    },
    { idempotencyKey: 'idem-001', simulatedOutcome: 'SUCCESS', nowIso: '2026-11-28T00:00:00.000Z' }
  );
  assert.equal(first.status, 'SYNCED');
  assert.equal(first.isSandbox, true);
  assert.equal(first.sandboxLabel, 'SANDBOX_SYNTHETIC');
  assert.match(first.myobCustomerId, /^MYOB-SBX-/);

  // Idempotent replay returns identical card ID
  const replay = await gateway.writeThroughCustomer(
    'solarcell',
    {
      name: 'Different Name Ignored On Replay',
      contactPerson: 'Jane Doe',
      email: 'jane@sandbox.invalid',
      phone: '0411222333',
      billingAddress: '10 Sun St',
      brandAffiliations: ['solarcell'],
    },
    { idempotencyKey: 'idem-001', simulatedOutcome: 'FAILURE' }
  );
  assert.deepEqual(replay, first);

  const failed = await gateway.writeThroughCustomer(
    'solarcell',
    {
      name: 'Offline Client',
      contactPerson: 'Bob',
      email: 'bob@sandbox.invalid',
      phone: '0422333444',
      billingAddress: '20 Moon St',
      brandAffiliations: ['solarcell'],
    },
    { idempotencyKey: 'idem-fail', simulatedOutcome: 'FAILURE' }
  );
  assert.equal(failed.status, 'FAILED');
  assert.equal(failed.myobCustomerId, 'PENDING_MYOB_SYNC');

  const retried = await gateway.retryCustomerSync('solarcell', 'CUST-123', {
    name: 'Offline Client',
    contactPerson: 'Bob',
    email: 'bob@sandbox.invalid',
    phone: '0422333444',
    billingAddress: '20 Moon St',
    brandAffiliations: ['solarcell'],
  });
  assert.equal(retried.status, 'SYNCED');
  assert.match(retried.myobCustomerId, /^MYOB-SBX-/);

  const reconciled = await gateway.reconcileUncertainCustomer('solarcell', 'CUST-999', true);
  assert.equal(reconciled.status, 'SYNCED');
  assert.match(reconciled.myobCustomerId, /^MYOB-SBX-REC-/);
});

test('customer listing paginates filtered results deterministically and preserves unpaged callers', async () => {
  const db = await setupCustomerTestDb();
  const fixture = await createFirebaseFixture();
  const token = await fixture.token(G01_TEST_AUTH.officeStaff.uid, G01_TEST_AUTH.officeStaff.email);
  const call = makeCall(db, createAuthenticationService(fixture.transport), token);
  for (let i = 0; i < 12; i++) {
    const created = await call('solarcell', '', { method: 'POST', body: {
      name: `Page fixture ${String(i).padStart(2, '0')}`,
      email: `page-fixture-${i}@example.invalid`,
      brand_affiliations: ['solarcell'],
    } });
    assert.equal(created.status, 201);
  }
  await db.prepare("UPDATE customers SET created_at='2026-12-01T00:00:00.000Z' WHERE workspace_id='solarcell' AND name LIKE 'Page fixture %'").run();
  const firstResponse = await call('solarcell', '?q=page fixture&brand=solarcell&page=1&page_size=10');
  assert.equal(firstResponse.status, 200);
  const first = await firstResponse.json() as { customers: Array<{ id: string; name: string }>; pagination: { page: number; page_size: number; total: number; total_pages: number } };
  assert.equal(first.customers.length, 10);
  assert.deepEqual(first.pagination, { page: 1, page_size: 10, total: 12, total_pages: 2 });
  const repeatResponse = await call('solarcell', '?q=page fixture&brand=solarcell&page=1&page_size=10');
  const repeat = await repeatResponse.json() as { customers: Array<{ id: string }> };
  assert.deepEqual(first.customers.map(row => row.id), repeat.customers.map(row => row.id));
  const secondResponse = await call('solarcell', '?q=page fixture&brand=solarcell&page=2&page_size=10');
  const second = await secondResponse.json() as { customers: Array<{ id: string }> };
  assert.equal(second.customers.length, 2);
  const expectedIds = [...first.customers, ...second.customers].map(row => row.id).sort();
  assert.deepEqual(first.customers.map(row => row.id), expectedIds.slice(0, 10), 'outer result order is stable by id when created_at ties');
  assert.deepEqual(second.customers.map(row => row.id), expectedIds.slice(10), 'later pages retain the same tie-break order');
  assert.equal(new Set([...first.customers, ...second.customers].map(row => row.id)).size, 12);
  const legacyResponse = await call('solarcell', '?q=page fixture&brand=solarcell');
  const legacy = await legacyResponse.json() as { customers: unknown[]; pagination?: unknown };
  assert.equal(legacy.customers.length, 12);
  assert.equal(legacy.pagination, undefined);
  const injectionLikeSearch = await call('solarcell', "?q=%25'%20OR%201%3D1%20--&page=1&page_size=10");
  const injectionLikeJson = await injectionLikeSearch.json() as { customers: unknown[]; pagination: { total: number } };
  assert.deepEqual(injectionLikeJson.customers, [], 'search text is bound as data, not executed as SQL');
  assert.equal(injectionLikeJson.pagination.total, 0);
  const technicianToken = await fixture.token(G01_TEST_AUTH.technician.uid, G01_TEST_AUTH.technician.email);
  const deniedTechnicianPage = await call('solarcell', '?page=1&page_size=1', { token: technicianToken });
  assert.equal(deniedTechnicianPage.status, 403, 'pagination does not bypass customer-list role denial');
  const invalid = await call('solarcell', '?page=0&page_size=10');
  assert.equal(invalid.status, 422);
  const oversizedOffset = await call('solarcell', `?page=${Math.floor(Number.MAX_SAFE_INTEGER / 100) + 2}&page_size=100`);
  assert.equal(oversizedOffset.status, 422, 'unsafe offsets are rejected as validation errors');
  const safeOffsetBoundaryPage = Math.floor(Number.MAX_SAFE_INTEGER / 100) + 1;
  const safeOffsetBoundary = await call('solarcell', `?page=${safeOffsetBoundaryPage}&page_size=100`);
  assert.equal(safeOffsetBoundary.status, 200, 'the largest safe offset remains valid');

  const emptyFiltered = await call('solarcell', '?q=not-a-real-customer&page=1&page_size=10');
  const emptyFilteredJson = await emptyFiltered.json() as { customers: unknown[]; pagination: { total: number; total_pages: number } };
  assert.deepEqual(emptyFilteredJson.customers, [], 'empty filters return no placeholder customer rows');
  assert.deepEqual(emptyFilteredJson.pagination, { page: 1, page_size: 10, total: 0, total_pages: 0 });
  const beyondLastPage = await call('solarcell', '?q=page fixture&page=99&page_size=10');
  const beyondLastPageJson = await beyondLastPage.json() as { customers: unknown[]; pagination: { page: number; total: number; total_pages: number } };
  assert.deepEqual(beyondLastPageJson.customers, [], 'out-of-range pages return no placeholder customer rows');
  assert.deepEqual(beyondLastPageJson.pagination, { page: 99, page_size: 10, total: 12, total_pages: 2 });
});

test('customer identity responses are marked non-cacheable', async t => {
  const db = await setupCustomerTestDb();
  t.after(() => db.getSqliteHandle().close());
  const fixture = await createFirebaseFixture();
  const auth = createAuthenticationService(fixture.transport);
  const token = await fixture.token(G01_TEST_AUTH.officeStaff.uid, G01_TEST_AUTH.officeStaff.email);
  const call = makeCall(db, auth, token, new SandboxMyobGateway());
  const created = await call('solarcell', '', {method: 'POST', body: {name: 'Cache Test Customer', email: 'cache@example.invalid'}});
  assert.equal(created.status, 201);
  const id = (await created.json() as {customer: {id: string}}).customer.id;
  const collection = await call('solarcell', '');
  const detail = await call('solarcell', id);
  assert.equal(collection.headers.get('Cache-Control'), 'no-store');
  assert.equal(detail.headers.get('Cache-Control'), 'no-store');
});

test('customer creation claims the operation before dispatch and binds replays to the request', async t => {
  const db = await setupCustomerTestDb();
  t.after(() => db.getSqliteHandle().close());
  const fixture = await createFirebaseFixture();
  const auth = createAuthenticationService(fixture.transport);
  const token = await fixture.token(G01_TEST_AUTH.officeStaff.uid, G01_TEST_AUTH.officeStaff.email);
  const gateway = new SandboxMyobGateway();
  const dispatch = gateway.writeThroughCustomer.bind(gateway);
  let dispatches = 0;
  let entered!: () => void;
  let release!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const pending = new Promise<void>(resolve => { release = resolve; });
  gateway.writeThroughCustomer = async (...args) => {
    if (++dispatches === 1) {
      entered();
      await pending;
    }
    return dispatch(...args);
  };
  const call = makeCall(db, auth, token, gateway);
  const input = { name: 'Concurrent customer', email: 'claim@example.invalid' };
  const create = (body = input) => call('solarcell', '', {
    method: 'POST', body, headers: { 'Idempotency-Key': 'customer-claim-test' },
  });
  const initial = create();
  await started;
  try {
    const overlap = await create();
    assert.equal(overlap.status, 409);
    assert.equal((await overlap.json() as {code: string}).code, 'OPERATION_IN_PROGRESS');
    assert.equal((await create({ ...input, name: 'Conflicting customer' })).status, 409);
    assert.equal(dispatches, 1);
  } finally {
    release();
    await initial;
  }
  assert.equal((await initial).status, 201);
  assert.equal((await create()).status, 200);
  assert.equal((await create({ ...input, name: 'Conflicting customer' })).status, 409);
  assert.equal(dispatches, 1);
});

test('customer brand affiliations require workspace eligibility and preserve inaccessible affiliations on PATCH', async t => {
  const db = await setupCustomerTestDb();
  t.after(() => db.getSqliteHandle().close());

  const fixture = await createFirebaseFixture();
  const auth = createAuthenticationService(fixture.transport);
  const staffToken = await fixture.token(G01_TEST_AUTH.officeStaff.uid, G01_TEST_AUTH.officeStaff.email);
  const adminToken = await fixture.token(G01_TEST_AUTH.superAdmin.uid, G01_TEST_AUTH.superAdmin.email);
  const call = makeCall(db, auth, staffToken);

  const deniedCreate = await call('solarcell', '', {
    method: 'POST',
    token: staffToken,
    body: { name: 'Unauthorized brand create', email: 'unauthorized@example.invalid', brand_affiliations: ['solarcell', 'smart_home'] },
  });
  assert.equal(deniedCreate.status, 403);
  assert.equal((await deniedCreate.json() as { code: string }).code, 'ACCESS_DENIED');

  const created = await call('solarcell', '', {
    method: 'POST',
    token: adminToken,
    body: { name: 'Cross-brand customer', email: 'cross-brand@example.invalid', brand_affiliations: ['solarcell', 'smart_home'] },
  });
  assert.equal(created.status, 201);
  const { customer } = await created.json() as { customer: { id: string; version: number; brand_affiliations: string[] } };
  assert.deepEqual(customer.brand_affiliations.sort(), ['smart_home', 'solarcell']);

  const deniedAddition = await call('solarcell', customer.id, {
    method: 'PATCH', token: staffToken,
    body: { expected_version: customer.version, brand_affiliations: ['solarcell', 'cctv'] },
  });
  assert.equal(deniedAddition.status, 403);
  assert.equal((await deniedAddition.json() as { code: string }).code, 'ACCESS_DENIED');

  const ordinaryPatch = await call('solarcell', customer.id, {
    method: 'PATCH', token: staffToken,
    body: { expected_version: customer.version, name: 'Updated by solarcell staff' },
  });
  assert.equal(ordinaryPatch.status, 200);
  const updated = await ordinaryPatch.json() as { customer: { id: string; version: number; name: string; brand_affiliations: string[] } };
  assert.equal(updated.customer.id, customer.id);
  assert.equal(updated.customer.name, 'Updated by solarcell staff');
  assert.deepEqual(updated.customer.brand_affiliations.sort(), ['smart_home', 'solarcell']);

  const authorizedPatch = await call('solarcell', customer.id, {
    method: 'PATCH', token: adminToken,
    body: { expected_version: updated.customer.version, brand_affiliations: ['solarcell', 'smart_home', 'cctv'] },
  });
  assert.equal(authorizedPatch.status, 200);
  assert.deepEqual(((await authorizedPatch.json()) as { customer: { brand_affiliations: string[] } }).customer.brand_affiliations.sort(), ['cctv', 'smart_home', 'solarcell']);
});

test('customer PATCH does not remove an affiliation when its workspace membership is revoked before the write batch', async t => {
  const db = await setupCustomerTestDb();
  t.after(() => db.getSqliteHandle().close());
  await db.prepare(`INSERT INTO workspace_memberships(id,workspace_id,user_id,role,created_at,updated_at)
    VALUES('test_g01_mem_os_smart_home','smart_home',?,'office_staff','2026-12-19','2026-12-19')`)
    .bind(G01_TEST_AUTH.officeStaff.userId).run();

  const fixture = await createFirebaseFixture();
  const auth = createAuthenticationService(fixture.transport);
  const staffToken = await fixture.token(G01_TEST_AUTH.officeStaff.uid, G01_TEST_AUTH.officeStaff.email);
  const adminToken = await fixture.token(G01_TEST_AUTH.superAdmin.uid, G01_TEST_AUTH.superAdmin.email);
  const call = makeCall(db, auth, staffToken);
  const created = await call('solarcell', '', {
    method: 'POST', token: adminToken,
    body: { name: 'Membership-race customer', email: 'membership-race@example.invalid', brand_affiliations: ['solarcell', 'smart_home'] },
  });
  assert.equal(created.status, 201);
  const customer = (await created.json() as { customer: { id: string; version: number; brand_affiliations: string[] } }).customer;
  assert.deepEqual(customer.brand_affiliations.sort(), ['smart_home', 'solarcell']);

  const batch = db.batch.bind(db);
  let revoked = false;
  db.batch = async statements => {
    if (!revoked && statements.some(statement => statement.query.includes("'UPDATE'"))) {
      revoked = true;
      await applyG01TestMembershipEvent(db, {
        actorUserId: G01_TEST_AUTH.superAdmin.userId,
        userId: G01_TEST_AUTH.officeStaff.userId,
        workspaceId: 'smart_home',
        operation: 'ROLE_CHANGE',
        expectedRole: 'office_staff',
        nextRole: 'technician',
        expectedStatus: 'ACTIVE',
        nextStatus: 'ACTIVE',
      });
    }
    return batch(statements);
  };
  const response = await call('solarcell', customer.id, {
    method: 'PATCH',
    body: { expected_version: customer.version, name: 'Must not commit', brand_affiliations: ['solarcell'] },
  });
  db.batch = batch;

  assert.equal(revoked, true);
  assert.equal(response.status, 409);
  assert.equal((await response.json() as { code: string }).code, 'CUSTOMER_EDIT_CONFLICT');
  const row = await db.prepare('SELECT name,version FROM customers WHERE workspace_id=? AND id=?')
    .bind('solarcell', customer.id).first<{ name: string; version: number }>();
  assert.equal(row?.name, 'Membership-race customer');
  assert.equal(row?.version, customer.version);
  assert.deepEqual((await db.prepare('SELECT brand_id FROM customer_brand_affiliations WHERE workspace_id=? AND customer_id=? ORDER BY brand_id')
    .bind('solarcell', customer.id).all<{ brand_id: string }>()).results.map(row => row.brand_id), ['smart_home', 'solarcell']);
  assert.equal(await db.prepare("SELECT count(*) FROM customer_myob_sync_log WHERE customer_id=? AND operation='UPDATE'")
    .bind(customer.id).first<number>('count(*)'), 0);
});

test('Customers API persists to D1, enforces RBAC & workspace isolation, detects duplicates, and supports idempotent MYOB sandbox sync', async t => {
  const db = await setupCustomerTestDb();
  t.after(() => db.getSqliteHandle().close());

  const fixture = await createFirebaseFixture();
  const authService = createAuthenticationService(fixture.transport);
  const staffToken = await fixture.token(G01_TEST_AUTH.officeStaff.uid, G01_TEST_AUTH.officeStaff.email);
  const adminToken = await fixture.token(G01_TEST_AUTH.superAdmin.uid, G01_TEST_AUTH.superAdmin.email);
  const techToken = await fixture.token(G01_TEST_AUTH.technician.uid, G01_TEST_AUTH.technician.email);
  const call = makeCall(db, authService, staffToken);
  const adminCall = makeCall(db, authService, adminToken);

  // 1. Auth & RBAC & Workspace Isolation
  assert.equal((await call('solarcell', '', { token: 'invalid-token' })).status, 401);
  assert.equal((await call('solarcell', '', { token: techToken })).status, 403);
  assert.equal((await call('cctv', '')).status, 403);

  // 2. Validation
  assert.equal((await call('solarcell', '', { method: 'POST', body: { name: '', email: 'not-an-email' } })).status, 422);

  // 3. Create customer with multi-brand affiliations & Idempotency-Key
  const createResp = await adminCall('solarcell', '', {
    method: 'POST',
    headers: { 'Idempotency-Key': 'cust-create-1' },
    body: {
      name: 'Oceanic Resort Group',
      contact_person: 'Alex Mercer',
      email: 'accounts@oceanic.example.invalid',
      phone: '0412 345 678',
      billing_address: '120 Marine Parade, Southport QLD 4215',
      brand_affiliations: ['solarcell', 'smart_home'],
      simulated_outcome: 'SUCCESS',
    },
  });
  assert.equal(createResp.status, 201);
  assert.equal(createResp.headers.get('Cache-Control'), 'no-store');
  const createdJson = (await createResp.json()) as {
    customer: {
      id: string;
      myob_customer_id: string;
      brand_affiliations: string[];
      sync_status: string;
      myob_sandbox_mode: boolean;
      sandbox_label: string;
    };
  };
  assert.equal(createdJson.customer.sync_status, 'SYNCED');
  assert.equal(createdJson.customer.myob_sandbox_mode, true);
  assert.equal(createdJson.customer.sandbox_label, 'SANDBOX_SYNTHETIC');
  assert.match(createdJson.customer.myob_customer_id, /^MYOB-SBX-/);
  assert.deepEqual(createdJson.customer.brand_affiliations.sort(), ['smart_home', 'solarcell']);

  // Idempotent replay returns 200 with same customer and no duplicate row
  const replayResp = await adminCall('solarcell', '', {
    method: 'POST',
    headers: { 'Idempotency-Key': 'cust-create-1' },
    body: {
      name: 'Oceanic Resort Group',
      contact_person: 'Alex Mercer',
      email: 'accounts@oceanic.example.invalid',
      phone: '0412 345 678',
      billing_address: '120 Marine Parade, Southport QLD 4215',
      brand_affiliations: ['solarcell', 'smart_home'],
      simulated_outcome: 'SUCCESS',
    },
  });
  assert.equal(replayResp.status, 200);
  assert.equal(replayResp.headers.get('X-Idempotent-Replay'), 'true');
  const replayJson = (await replayResp.json()) as { customer: { id: string } };
  assert.equal(replayJson.customer.id, createdJson.customer.id);
  await db.prepare("UPDATE customer_myob_sync_log SET detail='legacy record' WHERE workspace_id='solarcell' AND idempotency_key='cust-create-1'").run();
  const historicalReplay = await call('solarcell', '', { method:'POST', headers:{'Idempotency-Key':'cust-create-1'}, body:{name:'Different payload',email:'different@example.invalid',brand_affiliations:['solarcell']} });
  assert.equal(historicalReplay.status,409, 'A legacy operation without a fingerprint cannot prove payload identity');

  // 4. Duplicate detection & force_distinct override
  const dupResp = await call('solarcell', '', {
    method: 'POST',
    body: {
      name: 'Different Name',
      email: 'ACCOUNTS@oceanic.example.invalid',
      phone: '0499 999 999',
      brand_affiliations: ['solarcell'],
    },
  });
  assert.equal(dupResp.status, 409);
  assert.equal(dupResp.headers.get('Cache-Control'), 'no-store');
  const dupProblem = (await dupResp.json()) as { code: string };
  assert.equal(dupProblem.code, 'DUPLICATE_CUSTOMER');

  const checkDup = await call('solarcell', 'check-duplicate', {
    method: 'POST',
    body: { phone: '0412345678' },
  });
  assert.equal(checkDup.status, 200);
  const checkDupJson = (await checkDup.json()) as { is_duplicate: boolean; field: string };
  assert.equal(checkDupJson.is_duplicate, true);
  assert.equal(checkDupJson.field, 'phone');

  // Placeholder phone 0400 000 000 must NOT trigger false phone duplicate
  const placeholderResp = await adminCall('solarcell', '', {
    method: 'POST',
    body: {
      name: 'Placeholder Phone Client',
      email: 'placeholder@example.invalid',
      phone: '0400 000 000',
      brand_affiliations: ['cctv'],
    },
  });
  assert.equal(placeholderResp.status, 201);

  // 5. Search & brand filter
  const searchByBrand = await call('solarcell', '?brand=smart_home&q=oceanic');
  assert.equal(searchByBrand.status, 200);
  const searchJson = (await searchByBrand.json()) as {
    customers: Array<{ id: string }>;
    myob_connection: { mode: string; is_sandbox: boolean };
  };
  assert.equal(searchJson.myob_connection.mode, 'sandbox');
  assert.equal(searchJson.myob_connection.is_sandbox, true);
  assert.equal(searchJson.customers.length, 1);
  assert.equal(searchJson.customers[0].id, createdJson.customer.id);

  // 6. Update customer & multi-brand affiliations
  const patchResp = await adminCall('solarcell', createdJson.customer.id, {
    method: 'PATCH',
    body: {
      name: 'Oceanic Resort Group Pty Ltd',
      expected_version: 1,
      brand_affiliations: ['solarcell', 'smart_home', 'cctv'],
      notes: 'VIP commercial account',
    },
  });
  assert.equal(patchResp.status, 200);
  const patchedJson = (await patchResp.json()) as {
    customer: { name: string; brand_affiliations: string[]; version: number };
  };
  assert.equal(patchedJson.customer.name, 'Oceanic Resort Group Pty Ltd');
  assert.equal(patchedJson.customer.version, 2);
  assert.deepEqual(patchedJson.customer.brand_affiliations.sort(), ['cctv', 'smart_home', 'solarcell']);

  // 7. Failed write-through + retry sync
  const failedCreate = await call('solarcell', '', {
    method: 'POST',
    body: {
      name: 'Retryable Draft Co',
      email: 'retry@example.invalid',
      phone: '0433 111 222',
      brand_affiliations: ['solarcell'],
      simulated_outcome: 'FAILURE',
    },
  });
  assert.equal(failedCreate.status, 201);
  const failedJson = (await failedCreate.json()) as { customer: { id: string; sync_status: string; is_recoverable_draft: boolean } };
  assert.equal(failedJson.customer.sync_status, 'FAILED');
  assert.equal(failedJson.customer.is_recoverable_draft, true);

  const retryResp = await call('solarcell', `${failedJson.customer.id}/retry-sync`, {
    method: 'POST',
    body: { simulated_outcome: 'SUCCESS' },
  });
  assert.equal(retryResp.status, 200);
  const retriedJson = (await retryResp.json()) as { customer: { sync_status: string; myob_customer_id: string; is_recoverable_draft: boolean } };
  assert.equal(retriedJson.customer.sync_status, 'SYNCED');
  assert.equal(retriedJson.customer.is_recoverable_draft, false);
  assert.match(retriedJson.customer.myob_customer_id, /^MYOB-SBX-/);

  // 8. Uncertain write-through + reconcile
  const uncertainCreate = await call('solarcell', '', {
    method: 'POST',
    body: {
      name: 'Uncertain Draft Co',
      email: 'uncertain@example.invalid',
      phone: '0444 555 666',
      brand_affiliations: ['solarcell'],
      simulated_outcome: 'UNCERTAIN',
    },
  });
  assert.equal(uncertainCreate.status, 201);
  const uncertainJson = (await uncertainCreate.json()) as { customer: { id: string; sync_status: string } };
  assert.equal(uncertainJson.customer.sync_status, 'UNCERTAIN');
  const unsafeRetry = await call('solarcell', `${uncertainJson.customer.id}/retry-sync`, { method: 'POST', body: { simulated_outcome: 'SUCCESS' } });
  assert.equal(unsafeRetry.status, 409, 'An uncertain MYOB write must be reconciled before another write');

  const reconcileResp = await call('solarcell', `${uncertainJson.customer.id}/reconcile`, {
    method: 'POST',
    body: { confirm_synced: true },
  });
  assert.equal(reconcileResp.status, 200);
  const reconciledJson = (await reconcileResp.json()) as { customer: { sync_status: string; myob_customer_id: string; is_recoverable_draft: boolean } };
  assert.equal(reconciledJson.customer.sync_status, 'SYNCED');
  assert.equal(reconciledJson.customer.is_recoverable_draft, false);
  assert.match(reconciledJson.customer.myob_customer_id, /^MYOB-SBX-REC-/);
});

test('concurrent retries of one failed customer call the synthetic gateway once', async t => {
  const db=await setupCustomerTestDb(); t.after(()=>db.getSqliteHandle().close()); const fixture=await createFirebaseFixture();
  const auth=createAuthenticationService(fixture.transport);
  const token=await fixture.token(G01_TEST_AUTH.officeStaff.uid,G01_TEST_AUTH.officeStaff.email);
  const gateway=new SandboxMyobGateway(); let calls=0; let entered!:()=>void; let release!:()=>void;
  const started=new Promise<void>(r=>{entered=r}); const gate=new Promise<void>(r=>{release=r});
  const retry=gateway.retryCustomerSync.bind(gateway);
  gateway.retryCustomerSync=async (...args)=>{calls++;entered();await gate;return retry(...args)};
  const call=makeCall(db,auth,token,gateway);
  const created=await (await call('solarcell','',{method:'POST',body:{name:'Retry race',email:'race@example.invalid',brand_affiliations:['solarcell'],simulated_outcome:'FAILURE'}})).json() as {customer:{id:string}};
  const first=call('solarcell',`${created.customer.id}/retry-sync`,{method:'POST',headers:{'Idempotency-Key':'retry-race-key'},body:{simulated_outcome:'SUCCESS'}});
  await started;
  const secondPromise=call('solarcell',`${created.customer.id}/retry-sync`,{method:'POST',headers:{'Idempotency-Key':'retry-race-key'},body:{simulated_outcome:'SUCCESS'}});
  await new Promise(resolve=>setTimeout(resolve,30));
  release(); const second=await secondPromise; await first;
  assert.equal(second.status,409);
  assert.equal(calls,1);
  const replay=await call('solarcell',`${created.customer.id}/retry-sync`,{method:'POST',headers:{'Idempotency-Key':'retry-race-key'},body:{simulated_outcome:'SUCCESS'}});
  assert.equal(replay.status,200); assert.equal(replay.headers.get('X-Idempotent-Replay'),'true'); assert.equal(calls,1);
  assert.equal(((await replay.json()) as {operation_outcome:string}).operation_outcome,'SYNCED');
  const changed=await call('solarcell',`${created.customer.id}/retry-sync`,{method:'POST',headers:{'Idempotency-Key':'retry-race-key'},body:{simulated_outcome:'FAILURE'}});
  assert.equal(changed.status,409); assert.equal(calls,1);
  const stored=await db.prepare("SELECT detail FROM customer_myob_sync_log WHERE idempotency_key='retry-race-key'").first<{detail:string}>();
  await db.prepare("UPDATE customer_myob_sync_log SET detail='retry-v1:synthetic-legacy' WHERE idempotency_key='retry-race-key'").run();
  assert.equal((await call('solarcell',`${created.customer.id}/retry-sync`,{method:'POST',headers:{'Idempotency-Key':'retry-race-key'},body:{simulated_outcome:'SUCCESS'}})).status,409);
  await db.prepare("UPDATE customer_myob_sync_log SET detail=? WHERE idempotency_key='retry-race-key'").bind(stored!.detail).run();
  const currentCustomer=await db.prepare('SELECT version FROM customers WHERE id=?').bind(created.customer.id).first<{version:number}>();
  assert.equal((await call('solarcell',created.customer.id,{method:'PATCH',body:{name:'Updated retry customer',expected_version:currentCustomer!.version}})).status,200);
  const changedCustomer=await call('solarcell',`${created.customer.id}/retry-sync`,{method:'POST',headers:{'Idempotency-Key':'retry-race-key'},body:{simulated_outcome:'SUCCESS'}});
  assert.equal(changedCustomer.status,409,'A retry key cannot be replayed with a different customer payload');
  assert.equal(calls,1);
});

test('competing synthetic reconciliations cannot overwrite each other', async t => {
  const db=await setupCustomerTestDb(); t.after(()=>db.getSqliteHandle().close()); const fixture=await createFirebaseFixture();
  const auth=createAuthenticationService(fixture.transport); const token=await fixture.token(G01_TEST_AUTH.officeStaff.uid,G01_TEST_AUTH.officeStaff.email);
  const gateway=new SandboxMyobGateway(); let entered!:()=>void; let release!:()=>void;
  const started=new Promise<void>(r=>{entered=r}); const gate=new Promise<void>(r=>{release=r});
  const reconcile=gateway.reconcileUncertainCustomer.bind(gateway);
  gateway.reconcileUncertainCustomer=async (...args)=>{entered();await gate;return reconcile(...args)};
  const call=makeCall(db,auth,token,gateway);
  const created=await (await call('solarcell','',{method:'POST',body:{name:'Reconcile race',email:'reconcile-race@example.invalid',brand_affiliations:['solarcell'],simulated_outcome:'UNCERTAIN'}})).json() as {customer:{id:string}};
  const first=call('solarcell',`${created.customer.id}/reconcile`,{method:'POST',body:{confirm_synced:true}});
  await started;
  const second=call('solarcell',`${created.customer.id}/reconcile`,{method:'POST',body:{confirm_synced:false}});
  await new Promise(resolve=>setTimeout(resolve,30)); release();
  const results=await Promise.all([first,second]);
  assert.deepEqual(results.map(r=>r.status).sort(),[200,409]);
});

test('customer creation rechecks membership at the claim write', async t => {
  const db=await setupCustomerTestDb(); t.after(()=>db.getSqliteHandle().close()); const fixture=await createFirebaseFixture();
  const auth=createAuthenticationService(fixture.transport); const token=await fixture.token(G01_TEST_AUTH.officeStaff.uid,G01_TEST_AUTH.officeStaff.email);
  const gateway=new SandboxMyobGateway(); let calls=0; const dispatch=gateway.writeThroughCustomer.bind(gateway);
  gateway.writeThroughCustomer=async (...args)=>{calls++;return dispatch(...args)};
  const call=makeCall(db,auth,token,gateway); const batch=db.batch.bind(db);
  db.batch=async statements=>{
    if(statements.some(s=>s.query.includes('INSERT INTO customers'))) await setG01TestMembershipRole(db,{userId:G01_TEST_AUTH.officeStaff.userId,workspaceId:'solarcell',nextRole:'technician'});
    return batch(statements);
  };
  const response=await call('solarcell','',{method:'POST',body:{name:'Demotion',email:'demoted@example.invalid',brand_affiliations:['solarcell']}});
  assert.equal(response.status,403); assert.equal(calls,0);
  assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM customers WHERE email='demoted@example.invalid'").first<{n:number}>())?.n,0);
});

test('customer reconciliation rechecks permission at the write boundary', async t => {
  const db=await setupCustomerTestDb(); t.after(()=>db.getSqliteHandle().close()); const fixture=await createFirebaseFixture();
  const auth=createAuthenticationService(fixture.transport); const token=await fixture.token(G01_TEST_AUTH.officeStaff.uid,G01_TEST_AUTH.officeStaff.email);
  const gateway=new SandboxMyobGateway(); let entered!:()=>void; let release!:()=>void;
  const started=new Promise<void>(r=>{entered=r}), gate=new Promise<void>(r=>{release=r});
  const reconcile=gateway.reconcileUncertainCustomer.bind(gateway);
  gateway.reconcileUncertainCustomer=async (...args)=>{entered();await gate;return reconcile(...args)};
  const call=makeCall(db,auth,token,gateway);
  const created=await (await call('solarcell','',{method:'POST',body:{name:'Permission race',email:'permission-race@example.invalid',brand_affiliations:['solarcell'],simulated_outcome:'UNCERTAIN'}})).json() as {customer:{id:string}};
  const pending=call('solarcell',`${created.customer.id}/reconcile`,{method:'POST',body:{confirm_synced:true}}); await started;
  await setG01TestMembershipRole(db,{userId:G01_TEST_AUTH.officeStaff.userId,workspaceId:'solarcell',nextRole:'technician'});
  release(); assert.equal((await pending).status,409);
  assert.equal((await db.prepare('SELECT sync_status FROM customers WHERE id=?').bind(created.customer.id).first<{sync_status:string}>())?.sync_status,'UNCERTAIN');
});

test('an interrupted customer retry keeps a durable uncertain claim before the gateway completes', async t => {
  const db=await setupCustomerTestDb(); t.after(()=>db.getSqliteHandle().close()); const fixture=await createFirebaseFixture();
  const auth=createAuthenticationService(fixture.transport); const token=await fixture.token(G01_TEST_AUTH.officeStaff.uid,G01_TEST_AUTH.officeStaff.email);
  const gateway=new SandboxMyobGateway(); let entered!:()=>void; let release!:()=>void;
  const started=new Promise<void>(r=>{entered=r}), gate=new Promise<void>(r=>{release=r});
  gateway.retryCustomerSync=async()=>{entered();await gate;throw new Error('synthetic interrupted response')};
  const call=makeCall(db,auth,token,gateway);
  const created=await (await call('solarcell','',{method:'POST',body:{name:'Interrupted retry',email:'interrupted-retry@example.invalid',brand_affiliations:['solarcell'],simulated_outcome:'FAILURE'}})).json() as {customer:{id:string}};
  const pending=call('solarcell',`${created.customer.id}/retry-sync`,{method:'POST',headers:{'Idempotency-Key':'interrupted-retry'},body:{simulated_outcome:'SUCCESS'}}); await started;
  assert.equal((await db.prepare('SELECT sync_status FROM customers WHERE id=?').bind(created.customer.id).first<{sync_status:string}>())?.sync_status,'PENDING');
  assert.equal((await db.prepare("SELECT outcome FROM customer_myob_sync_log WHERE workspace_id='solarcell' AND idempotency_key='interrupted-retry'").first<{outcome:string}>())?.outcome,'UNCERTAIN');
  assert.equal((await call('solarcell',`${created.customer.id}/retry-sync`,{method:'POST',body:{simulated_outcome:'SUCCESS'}})).status,409);
  release(); const response=await pending; assert.equal(response.status,200);
  assert.equal(((await response.json()) as {customer:{sync_status:string}}).customer.sync_status,'UNCERTAIN');
});

test('customer retry replay reads operation outcome and pending state consistently', async t => {
  const db=await setupCustomerTestDb(); t.after(()=>db.getSqliteHandle().close()); const fixture=await createFirebaseFixture();
  const auth=createAuthenticationService(fixture.transport); const token=await fixture.token(G01_TEST_AUTH.officeStaff.uid,G01_TEST_AUTH.officeStaff.email);
  const gateway=new SandboxMyobGateway(); let entered!:()=>void; let release!:()=>void;
  const started=new Promise<void>(r=>{entered=r}), gate=new Promise<void>(r=>{release=r});
  const retry=gateway.retryCustomerSync.bind(gateway);
  gateway.retryCustomerSync=async (...args)=>{entered();await gate;return retry(...args)};
  const call=makeCall(db,auth,token,gateway);
  const created=await (await call('solarcell','',{method:'POST',body:{name:'Replay snapshot',email:'snapshot@example.invalid',brand_affiliations:['solarcell'],simulated_outcome:'FAILURE'}})).json() as {customer:{id:string}};
  const options={method:'POST',headers:{'Idempotency-Key':'snapshot-retry'},body:{simulated_outcome:'SUCCESS'}};
  let readInitial!:()=>void; let resumeInitial!:()=>void;
  const initialRead=new Promise<void>(r=>{readInitial=r}), initialGate=new Promise<void>(r=>{resumeInitial=r});
  const prepare=db.prepare.bind(db); let intercepted=false; let firstReadIntercepted=false; let armed=false;
  let first:Promise<Response>;
  db.prepare=(query:string)=>{
    const stmt=prepare(query);
    if (!firstReadIntercepted && query==='SELECT * FROM customers WHERE workspace_id = ? AND id = ?') {
      firstReadIntercepted=true;
      const bind=stmt.bind.bind(stmt);
      stmt.bind=(...args:unknown[])=>{
        const bound=bind(...args); const original=bound.first.bind(bound);
        bound.first=async <T=unknown>(column?:string):Promise<T|null>=>{
          const row=await original<T>(column); readInitial(); await initialGate; return row;
        };
        return bound;
      };
    }
    if (armed && !intercepted && query.includes('FROM customer_myob_sync_log') && query.includes('idempotency_key')) {
      const bind=stmt.bind.bind(stmt);
      stmt.bind=(...args:unknown[])=>{
        const bound=bind(...args); const original=bound.first.bind(bound);
        bound.first=async <T=unknown>(column?:string):Promise<T|null>=>{
          const row=await original<T>(column); intercepted=true; release(); await first; return row;
        };
        return bound;
      };
    }
    return stmt;
  };
  const replayPromise=call('solarcell',`${created.customer.id}/retry-sync`,options);
  await initialRead;
  first=call('solarcell',`${created.customer.id}/retry-sync`,options); await started;
  armed=true; resumeInitial();
  const replay=await replayPromise;
  assert.equal(intercepted,true);
  assert.equal(replay.status,409,'a pending snapshot must not be paired with a later completed customer');
  const finalReplay=await call('solarcell',`${created.customer.id}/retry-sync`,options);
  assert.equal(finalReplay.status,200);
  assert.equal(((await finalReplay.json()) as {operation_outcome:string}).operation_outcome,'SYNCED');
});

test('customer investigation history preserves scope and rejects replacement or cascading deletion', async t => {
  const db=await setupCustomerTestDb(); t.after(()=>db.getSqliteHandle().close()); const fixture=await createFirebaseFixture();
  const auth=createAuthenticationService(fixture.transport); const token=await fixture.token(G01_TEST_AUTH.officeStaff.uid,G01_TEST_AUTH.officeStaff.email);
  const call=makeCall(db,auth,token);
  const created=await (await call('solarcell','',{method:'POST',body:{name:'Investigation fixture',email:'investigation@example.invalid',brand_affiliations:['solarcell'],simulated_outcome:'UNCERTAIN'}})).json() as {customer:{id:string}};
  const id=created.customer.id;
  const log=await db.prepare("SELECT id FROM customer_myob_sync_log WHERE customer_id=? AND operation='CREATE'").bind(id).first<{id:string}>();
  const other=await (await call('solarcell','',{method:'POST',body:{name:'Other investigation fixture',email:'other-investigation@example.invalid',brand_affiliations:['solarcell'],simulated_outcome:'UNCERTAIN'}})).json() as {customer:{id:string}};
  const otherLog=await db.prepare("SELECT id FROM customer_myob_sync_log WHERE customer_id=? AND operation='CREATE'").bind(other.customer.id).first<{id:string}>();
  const insert=`INSERT INTO customer_sync_investigations(id,workspace_id,customer_id,sync_log_id,actor_user_id,request_id,outcome,evidence_reference,created_at) VALUES(?,?,?,?,?,?,'UNRESOLVED','fixture-case','2026')`;
  const args=['audit-fixture','solarcell',id,log!.id,G01_TEST_AUTH.ownerAdmin.userId,'audit-request'];
  await db.prepare(insert).bind(...args).run();
  await assert.rejects(db.prepare(insert).bind('wrong-workspace','cctv',id,log!.id,G01_TEST_AUTH.ownerAdmin.userId,'x').run());
  await assert.rejects(db.prepare(insert).bind('wrong-log','solarcell',id,'missing',G01_TEST_AUTH.ownerAdmin.userId,'x').run());
  await assert.rejects(db.prepare(insert).bind('another-log','solarcell',id,otherLog!.id,G01_TEST_AUTH.ownerAdmin.userId,'x').run());
  await assert.rejects(db.prepare(insert.replace('INSERT INTO','INSERT OR REPLACE INTO')).bind(...args).run());
  await assert.rejects(db.prepare("UPDATE customer_sync_investigations SET evidence_reference='changed' WHERE id='audit-fixture'").run());
  await assert.rejects(db.prepare("DELETE FROM customer_sync_investigations WHERE id='audit-fixture'").run());
  await assert.rejects(db.prepare("UPDATE customers SET workspace_id='cctv' WHERE id=?").bind(id).run());
  await assert.rejects(db.prepare("UPDATE customer_myob_sync_log SET workspace_id='cctv' WHERE id=?").bind(log!.id).run());
  await assert.rejects(db.prepare("UPDATE customer_myob_sync_log SET customer_id='other-customer' WHERE id=?").bind(log!.id).run());
  await assert.rejects(db.prepare("UPDATE customer_myob_sync_log SET request_id='changed' WHERE id=?").bind(log!.id).run());
  await assert.rejects(db.prepare("UPDATE customer_myob_sync_log SET detail='changed' WHERE id=?").bind(log!.id).run());
  await assert.rejects(db.prepare("UPDATE customer_myob_sync_log SET is_sandbox=0 WHERE id=?").bind(log!.id).run());
  await assert.rejects(db.prepare("UPDATE customer_myob_sync_log SET created_at='changed' WHERE id=?").bind(log!.id).run());
  await assert.rejects(db.prepare('INSERT OR REPLACE INTO customers SELECT * FROM customers WHERE id=?').bind(id).run());
  await assert.rejects(db.prepare('INSERT OR REPLACE INTO customer_myob_sync_log SELECT * FROM customer_myob_sync_log WHERE id=?').bind(log!.id).run());
  await assert.rejects(db.prepare('DELETE FROM customer_myob_sync_log WHERE id=?').bind(log!.id).run());
  await assert.rejects(db.prepare('DELETE FROM customers WHERE id=?').bind(id).run());
  await assert.rejects(db.prepare("DELETE FROM workspaces WHERE id='solarcell'").run());
  await assert.rejects(db.prepare('DELETE FROM users WHERE id=?').bind(G01_TEST_AUTH.ownerAdmin.userId).run());
  await db.prepare("UPDATE customers SET notes='allowed' WHERE id=?").bind(id).run();
  await db.prepare("UPDATE customer_myob_sync_log SET outcome='FAILED' WHERE id=?").bind(log!.id).run();
  assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM customer_sync_investigations WHERE id='audit-fixture'").first<{n:number}>())?.n,1);
});

test('only an administrator can record a redacted investigation for a pending customer operation', async t => {
  const db=await setupCustomerTestDb(); t.after(()=>db.getSqliteHandle().close()); const fixture=await createFirebaseFixture();
  const auth=createAuthenticationService(fixture.transport);
  const staff=await fixture.token(G01_TEST_AUTH.officeStaff.uid,G01_TEST_AUTH.officeStaff.email);
  const admin=await fixture.token(G01_TEST_AUTH.ownerAdmin.uid,G01_TEST_AUTH.ownerAdmin.email);
  const call=makeCall(db,auth,staff);
  const created=await (await call('solarcell','',{method:'POST',body:{name:'Pending investigation',email:'pending-investigation@example.invalid',brand_affiliations:['solarcell'],simulated_outcome:'UNCERTAIN'}})).json() as {customer:{id:string}};
  const id=created.customer.id; const log=await db.prepare("SELECT id FROM customer_myob_sync_log WHERE customer_id=? AND operation='CREATE'").bind(id).first<{id:string}>();
  await db.prepare("UPDATE customers SET sync_status='PENDING' WHERE id=?").bind(id).run();
  const body={sync_log_id:log!.id,evidence_reference:'CASE-EXAMPLE-123'};
  assert.equal((await call('solarcell',`${id}/investigations`,{method:'POST',body,token:staff})).status,403);
  assert.equal((await call('cctv',`${id}/investigations`,{method:'POST',body,token:admin})).status,403);
  for(const bad of ['https://example.invalid/secret','CASE-PASSWORD-123','CASE-QTOK_123','CASE-ABC\nSECRET','CASE-ABC\n']) {
    const result=await call('solarcell',`${id}/investigations`,{method:'POST',body:{...body,evidence_reference:bad},token:admin});
    assert.equal(result.status,422); assert.equal((await result.text()).includes(bad),false);
  }
  const valid=await call('solarcell',`${id}/investigations`,{method:'POST',body,token:admin}); assert.equal(valid.status,201);
  await db.prepare(`INSERT INTO customer_myob_sync_log(id,workspace_id,customer_id,idempotency_key,operation,outcome,is_sandbox,actor_user_id,request_id,detail,created_at)
    VALUES('older-log','solarcell',?,'older-key','RETRY_SYNC','UNCERTAIN',1,?,'older-request','fixture','2020')`).bind(id,G01_TEST_AUTH.officeStaff.userId).run();
  const history=await call('solarcell',`${id}/investigations`,{token:admin}); assert.equal(history.status,200);
  const data=await history.json() as {operations:Array<Record<string,unknown>>;investigations:Array<{outcome:string;evidence_reference:string}>};
  assert.equal(data.operations.length,2); assert.ok(data.operations.every(op=>!Object.hasOwn(op,'is_current')));
  assert.equal(data.investigations.length,1); assert.equal(data.investigations[0].outcome,'UNRESOLVED');
  assert.equal(data.investigations[0].evidence_reference,'CASE-EXAMPLE-123');
  assert.equal((await db.prepare('SELECT sync_status FROM customers WHERE id=?').bind(id).first<{sync_status:string}>())?.sync_status,'PENDING');
});

test('customer investigation checks administrator permission and operation state in its insert', async t => {
  const db=await setupCustomerTestDb(); t.after(()=>db.getSqliteHandle().close()); const fixture=await createFirebaseFixture();
  const auth=createAuthenticationService(fixture.transport); const staff=await fixture.token(G01_TEST_AUTH.officeStaff.uid,G01_TEST_AUTH.officeStaff.email);
  const admin=await fixture.token(G01_TEST_AUTH.ownerAdmin.uid,G01_TEST_AUTH.ownerAdmin.email); const call=makeCall(db,auth,staff);
  const created=await (await call('solarcell','',{method:'POST',body:{name:'Investigation boundary',email:'boundary@example.invalid',brand_affiliations:['solarcell'],simulated_outcome:'UNCERTAIN'}})).json() as {customer:{id:string}};
  const id=created.customer.id; const log=await db.prepare("SELECT id FROM customer_myob_sync_log WHERE customer_id=? AND operation='CREATE'").bind(id).first<{id:string}>();
  await db.prepare("UPDATE customers SET sync_status='PENDING' WHERE id=?").bind(id).run();
  const prepare=db.prepare.bind(db); let intercepted=false;
  db.prepare=(query:string)=>{
    const stmt=prepare(query);
    if(!intercepted && query.includes('INSERT INTO customer_sync_investigations')) {
      intercepted=true; const bind=stmt.bind.bind(stmt);
      stmt.bind=(...args:unknown[])=>{const bound=bind(...args),run=bound.run.bind(bound); bound.run=async <T=unknown>()=>{
        await setG01TestMembershipRole(db,{userId:G01_TEST_AUTH.ownerAdmin.userId,workspaceId:'solarcell',nextRole:'office_staff'});
        return run<T>();
      };return bound;};
    }
    return stmt;
  };
  const response=await call('solarcell',`${id}/investigations`,{method:'POST',token:admin,body:{sync_log_id:log!.id,evidence_reference:'CASE-BOUNDARY'}});
  assert.equal(response.status,409); assert.equal(intercepted,true);
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM customer_sync_investigations WHERE customer_id=?').bind(id).first<{n:number}>())?.n,0);
});

test('customer PATCH rejects stale version or permission changes without partial writes', async t=>{
 const db=await setupCustomerTestDb();t.after(()=>db.getSqliteHandle().close());const fixture=await createFirebaseFixture(),auth=createAuthenticationService(fixture.transport),token=await fixture.token(G01_TEST_AUTH.officeStaff.uid,G01_TEST_AUTH.officeStaff.email),call=makeCall(db,auth,token);
 for(const mode of ['stale-form','concurrent','permission'] as const){
   await setG01TestMembershipRole(db,{userId:G01_TEST_AUTH.officeStaff.userId,workspaceId:'solarcell',nextRole:'office_staff'});
  const created=await call('solarcell','',{method:'POST',body:{name:`Synthetic ${mode}`,email:`${mode}@example.invalid`,brand_affiliations:['solarcell']}});assert.equal(created.status,201);const row=(await created.json() as {customer:{id:string;version:number}}).customer;
  if(mode==='stale-form')await db.prepare("UPDATE customers SET phone='updated',version=version+1 WHERE id=?").bind(row.id).run();
   const originalBatch=db.batch.bind(db);let inject=mode!=='stale-form';(db as any).batch=async(statements:any[])=>{if(inject && statements.some(s=>/UPDATE customers\s+SET name/.test(s.query??''))){inject=false;if(mode==='concurrent')await db.prepare("UPDATE customers SET sync_status='PENDING',version=version+1 WHERE id=?").bind(row.id).run();else await setG01TestMembershipRole(db,{userId:G01_TEST_AUTH.officeStaff.userId,workspaceId:'solarcell',nextRole:'technician'})}return originalBatch(statements)};
  const res=await call('solarcell',row.id,{method:'PATCH',body:{name:'Stale write',brand_affiliations:['smart_home'],expected_version:row.version}});(db as any).batch=originalBatch;
  assert.ok(res.status===409||res.status===403,`${mode} must be rejected`);assert.equal(await db.prepare('SELECT name FROM customers WHERE id=?').bind(row.id).first('name'),`Synthetic ${mode}`);assert.equal(await db.prepare("SELECT count(*) FROM customer_myob_sync_log WHERE customer_id=? AND operation='UPDATE'").bind(row.id).first('count(*)'),0);assert.equal(await db.prepare("SELECT count(*) FROM customer_brand_affiliations WHERE customer_id=? AND brand_id='smart_home'").bind(row.id).first('count(*)'),0);
 }
});

test('customer retry does not finalize a log after losing the customer version', async t=>{
 const db=await setupCustomerTestDb();t.after(()=>db.getSqliteHandle().close());const fixture=await createFirebaseFixture(),auth=createAuthenticationService(fixture.transport),token=await fixture.token(G01_TEST_AUTH.officeStaff.uid,G01_TEST_AUTH.officeStaff.email),gateway=new SandboxMyobGateway(),call=makeCall(db,auth,token,gateway);
 const created=await call('solarcell','',{method:'POST',body:{name:'Synthetic retry',email:'retry-version@example.invalid',brand_affiliations:['solarcell'],simulated_outcome:'FAILURE'}});assert.equal(created.status,201);const id=(await created.json() as {customer:{id:string}}).customer.id;
 const base=gateway.retryCustomerSync.bind(gateway);gateway.retryCustomerSync=async(...args)=>{const value=await base(...args);await db.prepare('UPDATE customers SET version=version+1 WHERE id=?').bind(id).run();return value};
 const result=await call('solarcell',`${id}/retry-sync`,{method:'POST',headers:{'Idempotency-Key':'race-retry-unique'},body:{simulated_outcome:'SUCCESS'}});assert.equal(result.status,409);
 assert.equal(await db.prepare("SELECT outcome FROM customer_myob_sync_log WHERE workspace_id='solarcell' AND idempotency_key='race-retry-unique'").first('outcome'),'UNCERTAIN');assert.equal(await db.prepare('SELECT sync_status FROM customers WHERE id=?').bind(id).first('sync_status'),'PENDING');
});

test('customer create checks duplicate at the claim boundary and respects force_distinct', async t => {
 const db=await setupCustomerTestDb();const fixture=await createFirebaseFixture();const token=await fixture.token(G01_TEST_AUTH.officeStaff.uid,G01_TEST_AUTH.officeStaff.email);const call=makeCall(db,createAuthenticationService(fixture.transport),token);
 const payload={name:'Concurrent First',email:'race@example.invalid',phone:'0400000000',billing_address:'10 Fixture St',brand_affiliations:['solarcell']};
 const batch=db.batch.bind(db);let inject=true;let competingStatus=0;
 (db as any).batch=async(statements:any[])=>{if(inject&&statements.some(s=>(s.query??'').includes('INSERT INTO customers'))){inject=false;const other=await call('solarcell','',{method:'POST',body:{...payload,name:'Concurrent Second'},headers:{'Idempotency-Key':'race-second'}});competingStatus=other.status}return batch(statements)};
 const result=await call('solarcell','',{method:'POST',body:payload,headers:{'Idempotency-Key':'race-first'}});assert.equal(competingStatus,201);assert.equal(result.status,409);assert.equal((await result.json() as any).code,'DUPLICATE_CUSTOMER');
 const rows=await db.prepare("SELECT count(*) n FROM customers WHERE workspace_id='solarcell' AND email='race@example.invalid'").first<{n:number}>();assert.equal(rows?.n,1);
 const forced=await call('solarcell','',{method:'POST',body:{...payload,force_distinct:true},headers:{'Idempotency-Key':'race-forced'}});assert.equal(forced.status,201);
});

test('customer directory batches affiliation reads within the D1 parameter limit', async () => {
 const db=await setupCustomerTestDb();const fixture=await createFirebaseFixture();const token=await fixture.token(G01_TEST_AUTH.officeStaff.uid,G01_TEST_AUTH.officeStaff.email);const call=makeCall(db,createAuthenticationService(fixture.transport),token);
 for(let i=0;i<101;i++){const id=`MANY-${i}`;await db.prepare(`INSERT INTO customers(id,workspace_id,myob_customer_id,name,contact_person,email,phone,billing_address,sync_status,is_recoverable_draft,myob_sandbox_mode,version,created_by,created_at,updated_at) VALUES(?,'solarcell','fixture',?,'Person',?,'0400000000','Fixture','SYNCED',0,1,1,?,'2026','2026')`).bind(id,`Many ${i}`,`many${i}@example.invalid`,G01_TEST_AUTH.officeStaff.userId).run();await db.prepare(`INSERT INTO customer_brand_affiliations(customer_id,workspace_id,brand_id,created_at) VALUES(?,'solarcell','solarcell','2026')`).bind(id).run()}
 const original=db.prepare.bind(db);(db as any).prepare=(sql:string)=>{const stmt=original(sql);if(sql.includes('SELECT customer_id, brand_id')){const bind=stmt.bind.bind(stmt);stmt.bind=(...args:any[])=>{assert.ok(args.length<=100,`D1 bind count ${args.length} exceeds limit`);return bind(...args)}}return stmt};
 const response=await call('solarcell','');assert.equal(response.status,200);const body=await response.json() as any;assert.equal(body.customers.length,101);assert.ok(body.customers.every((row:any)=>row.brand_affiliations.includes('solarcell')));
});

test('customer PATCH requires the caller loaded version and preserves customer on missing precondition',async()=>{
 const db=await setupCustomerTestDb();const fixture=await createFirebaseFixture();const token=await fixture.token(G01_TEST_AUTH.officeStaff.uid,G01_TEST_AUTH.officeStaff.email);const call=makeCall(db,createAuthenticationService(fixture.transport),token);const response=await call('solarcell','',{method:'POST',body:{name:'Versioned',email:'versioned@example.invalid',brand_affiliations:['solarcell']}});const created=await response.json() as any;const id=created.customer.id;const before=await db.prepare('SELECT name,version FROM customers WHERE id=?').bind(id).first<{name:string,version:number}>();assert.ok(before);
 const missing=await call('solarcell',id,{method:'PATCH',body:{name:'Blind update'}});assert.equal(missing.status,428);assert.deepEqual(await db.prepare('SELECT name,version FROM customers WHERE id=?').bind(id).first(),before);
 const valid=await call('solarcell',id,{method:'PATCH',body:{name:'Guarded update',expected_version:before.version}});assert.equal(valid.status,200);
});

test('customer create claim rejects Unicode case variants inserted after duplicate review',async()=>{
 const db=await setupCustomerTestDb();const fixture=await createFirebaseFixture();const token=await fixture.token(G01_TEST_AUTH.officeStaff.uid,G01_TEST_AUTH.officeStaff.email);const call=makeCall(db,createAuthenticationService(fixture.transport),token);const batch=db.batch.bind(db);let inject=true;let status=0;
 (db as any).batch=async(statements:any[])=>{if(inject&&statements.some(s=>(s.query??'').includes('INSERT INTO customers'))){inject=false;status=(await call('solarcell','',{method:'POST',body:{name:'Other',email:'\u00c4@example.invalid',phone:'0400000000',brand_affiliations:['solarcell']},headers:{'Idempotency-Key':'unicode-other'}})).status}return batch(statements)};
 const result=await call('solarcell','',{method:'POST',body:{name:'Original',email:'\u00e4@example.invalid',phone:'0400000000',brand_affiliations:['solarcell']},headers:{'Idempotency-Key':'unicode-first'}});assert.equal(status,201);assert.equal(result.status,409);assert.equal((await result.json() as any).code,'DUPLICATE_CUSTOMER');
});

test('customer create retries when a different customer appears during duplicate review',async()=>{
 const db=await setupCustomerTestDb();const fixture=await createFirebaseFixture();const token=await fixture.token(G01_TEST_AUTH.officeStaff.uid,G01_TEST_AUTH.officeStaff.email);const call=makeCall(db,createAuthenticationService(fixture.transport),token);const batch=db.batch.bind(db);let inject=true;
 (db as any).batch=async(statements:any[])=>{if(inject&&statements.some(s=>(s.query??'').includes('INSERT INTO customers'))){inject=false;assert.equal((await call('solarcell','',{method:'POST',body:{name:'Other',email:'other-distinct@example.invalid',phone:'0400000000',brand_affiliations:['solarcell']},headers:{'Idempotency-Key':'other-distinct'}})).status,201)}return batch(statements)};
 const payload={name:'Original',email:'original-distinct@example.invalid',phone:'0400000000',brand_affiliations:['solarcell']},options={method:'POST',body:payload,headers:{'Idempotency-Key':'first-distinct'}};const result=await call('solarcell','',options);assert.equal(result.status,409);assert.equal((await result.json() as any).code,'CUSTOMER_DIRECTORY_CHANGED');assert.equal((await call('solarcell','',options)).status,201);
});

test('customer create claim rejects a Unicode duplicate introduced by concurrent edit',async()=>{
 const db=await setupCustomerTestDb();const fixture=await createFirebaseFixture();const token=await fixture.token(G01_TEST_AUTH.officeStaff.uid,G01_TEST_AUTH.officeStaff.email);const call=makeCall(db,createAuthenticationService(fixture.transport),token);const seed=await call('solarcell','',{method:'POST',body:{name:'Existing',email:'other@example.invalid',phone:'0400000000',brand_affiliations:['solarcell']},headers:{'Idempotency-Key':'unicode-edit-seed'}});const id=((await seed.json()) as any).customer.id;
 const batch=db.batch.bind(db);let inject=true;(db as any).batch=async(statements:any[])=>{if(inject&&statements.some(s=>(s.query??'').includes('INSERT INTO customers'))){inject=false;await db.prepare('UPDATE customers SET email=?,version=version+1 WHERE id=?').bind('\u00c4@example.invalid',id).run()}return batch(statements)};
 const result=await call('solarcell','',{method:'POST',body:{name:'New',email:'\u00e4@example.invalid',phone:'0400000000',brand_affiliations:['solarcell']},headers:{'Idempotency-Key':'unicode-edit-new'}});assert.equal(result.status,409);assert.equal((await result.json() as any).code,'DUPLICATE_CUSTOMER');
});
