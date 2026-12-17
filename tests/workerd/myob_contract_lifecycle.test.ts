import assert from 'node:assert/strict';
import test from 'node:test';
import { createMyobContractHarness } from '../support/myobContractHarness.ts';
import { G01_TEST_AUTH } from '../support/g01SyntheticFixtures.ts';

test('MYOB real workerd contract harness: 14-step HTTP lifecycle with deterministic clock & strict outbound interception',
  { timeout: 45_000 }, async () => {
    const h = await createMyobContractHarness({ allowSandboxWrites: true, enableSalesScope: true });
    try {
      const admin = await h.fixture.token(G01_TEST_AUTH.ownerAdmin.uid, G01_TEST_AUTH.ownerAdmin.email);
      const staff = await h.fixture.token(G01_TEST_AUTH.officeStaff.uid, G01_TEST_AUTH.officeStaff.email);
      const superAdmin = await h.fixture.token(G01_TEST_AUTH.superAdmin.uid, G01_TEST_AUTH.superAdmin.email);

      // 1. RBAC denial for non-admin
      assert.equal((await h.fetch('/api/v1/workspaces/solarcell/myob/authorize', staff, {})).status, 403);

      // 2. Authorize
      const start = await h.fetch('/api/v1/workspaces/solarcell/myob/authorize', admin, {});
      assert.equal(start.status, 200);
      const { authorization_url } = (await start.json()) as { authorization_url: string };
      const state = new URL(authorization_url).searchParams.get('state')!;
      assert.ok(state);

      const mkCallback = (businessId: string) => ({
        callback_url: 'https://cabms.test/oauth/myob?' + new URLSearchParams({
          businessId,
          businessName: 'MYOB Shared Sandbox 04',
          code: 'fixture-code',
          state,
        }),
      });

      // 3. Bad businessId callback -> 403
      assert.equal((await h.fetch('/api/v1/workspaces/solarcell/myob/callback', admin, mkCallback('33333333-3333-4333-8333-333333333333'))).status, 403);
      assert.equal(h.fakeMyob.receipts.exchanges, 0);

      // 4. Valid callback (with openid offline_access) -> 200
      const validCb = await h.fetch('/api/v1/workspaces/solarcell/myob/callback', admin, mkCallback(h.companyGuid));
      assert.equal(validCb.status, 200, JSON.stringify({ body: await validCb.clone().text(), receipts: h.fakeMyob.receipts, unexpected: h.unexpectedOutboundCalls }));
      assert.equal(h.fakeMyob.receipts.exchanges, 1);

      // 5. Callback replay -> 403
      assert.equal((await h.fetch('/api/v1/workspaces/solarcell/myob/callback', admin, mkCallback(h.companyGuid))).status, 403);
      assert.equal(h.fakeMyob.receipts.exchanges, 1);

      // 6. Status -> CONNECTED
      const statusRes = await h.fetch('/api/v1/workspaces/solarcell/myob/status', admin);
      assert.equal(statusRes.status, 200);
      const statusJson = (await statusRes.json()) as { connection_status: string };
      assert.equal(statusJson.connection_status, 'CONNECTED_SANDBOX');

      // Seed local customer
      await h.db.prepare(
        `INSERT INTO customers (id,workspace_id,myob_customer_id,name,contact_person,email,billing_address,sync_status,created_at,updated_at)
         VALUES ('CUST-ALLOWED','solarcell','SYNTHETIC','CABMS QA Example','CABMS QA Example','cust@example.test','','SYNCED','fixture','fixture')`,
      ).run();

      // 7. Customer sync with injected 503 after persistence -> UNCERTAIN, 1 write
      h.fakeMyob.nextCustomerCreate503AfterPersist = true;
      const syncPayload = { expected_version: 1, identity: { kind: 'company', name: 'CABMS QA Example' } };
      const syncRes = await h.fetch('/api/v1/workspaces/solarcell/customers/CUST-ALLOWED/myob/sync', admin, syncPayload);
      assert.equal(syncRes.status, 200);
      const custStatus = (await (await h.fetch('/api/v1/workspaces/solarcell/customers/CUST-ALLOWED/myob/status', admin)).json()) as { operation: { status: string } };
      assert.equal(custStatus.operation.status, 'UNCERTAIN');
      assert.equal(h.fakeMyob.receipts.customerWrites, 1);

      // 8. Reconcile -> CONFIRMED, still 1 write (no duplicate POST)
      const recRes = await h.fetch('/api/v1/workspaces/solarcell/customers/CUST-ALLOWED/myob/reconcile', admin, {});
      assert.equal(recRes.status, 200);
      const recJson = (await recRes.json()) as { operation: { status: string } };
      assert.equal(recJson.operation.status, 'CONFIRMED');
      assert.equal(h.fakeMyob.receipts.customerWrites, 1);

      // 9. Advance clock past 60s expiry -> status remains CONNECTED_SANDBOX (auto-refresh on use)
      await h.advanceClock(120_000);
      const expiredStatus = (await (await h.fetch('/api/v1/workspaces/solarcell/myob/status', admin)).json()) as { connection_status: string };
      assert.equal(expiredStatus.connection_status, 'CONNECTED_SANDBOX');

      // 10. Customer update (PUT) with version=2 triggers refresh rotation
      await h.db.prepare(`UPDATE customers SET version=2, billing_address='Updated' WHERE id='CUST-ALLOWED'`).run();
      const updateRes = await h.fetch('/api/v1/workspaces/solarcell/customers/CUST-ALLOWED/myob/sync', admin, {
        expected_version: 2,
        identity: { kind: 'company', name: 'CABMS QA Example' },
      });
      assert.equal(updateRes.status, 200);
      assert.ok(h.fakeMyob.receipts.refreshes >= 1);
      assert.equal(h.fakeMyob.receipts.customerWrites, 2);

      // 11. Cross-workspace isolation -> 409 on smart_home & reference-grant
      assert.equal((await h.fetch('/api/v1/workspaces/smart_home/myob/authorize', superAdmin, {})).status, 409);
      assert.equal((await h.fetch('/api/v1/workspaces/solarcell/customers/CUST-ALLOWED/myob/reference-grant', admin, {
        target_workspace_id: 'smart_home',
        target_customer_id: 'CUST-FOREIGN',
        target_customer_version: 1,
      })).status, 403);

      // 12. Foreign key check & zero unexpected outbound calls
      const fk = await h.db.prepare('PRAGMA foreign_key_check').all();
      assert.equal(fk.results.length, 0);
      assert.deepEqual(h.unexpectedOutboundCalls, []);
    } finally {
      await h.close();
    }
  });

test('MYOB real workerd contract harness: ordinary sandbox writes remain disabled when approval flag is absent',
  { timeout: 30_000 }, async () => {
    const h = await createMyobContractHarness({ allowSandboxWrites: false });
    try {
      const admin = await h.fixture.token(G01_TEST_AUTH.ownerAdmin.uid, G01_TEST_AUTH.ownerAdmin.email);
      const start = await h.fetch('/api/v1/workspaces/solarcell/myob/authorize', admin, {});
      assert.equal(start.status, 200);
      const { authorization_url } = (await start.json()) as { authorization_url: string };
      const state = new URL(authorization_url).searchParams.get('state')!;
      assert.equal((await h.fetch('/api/v1/workspaces/solarcell/myob/callback', admin, {
        callback_url: 'https://cabms.test/oauth/myob?' + new URLSearchParams({
          businessId: h.companyGuid,
          businessName: 'MYOB Shared Sandbox 04',
          code: 'fixture-code',
          state,
        }),
      })).status, 200);

      await h.db.prepare(
        `INSERT INTO customers (id,workspace_id,myob_customer_id,name,contact_person,email,billing_address,sync_status,created_at,updated_at)
         VALUES ('CUST-ALLOWED','solarcell','SYNTHETIC','CABMS QA Example','CABMS QA Example','cust@example.test','','SYNCED','fixture','fixture')`,
      ).run();

      const syncRes = await h.fetch('/api/v1/workspaces/solarcell/customers/CUST-ALLOWED/myob/sync', admin, {
        expected_version: 1,
        identity: { kind: 'company', name: 'CABMS QA Example' },
      });
      assert.equal(syncRes.status, 403);
      assert.equal(h.fakeMyob.receipts.customerWrites, 0);
      assert.deepEqual(h.unexpectedOutboundCalls, []);
    } finally {
      await h.close();
    }
  });

test('MYOB customer-access response contract: Items/NextPageLink/Count, empty Items, unknown/missing fields, and invalid payload/JSON rejection',
  { timeout: 45_000 }, async () => {
    const h = await createMyobContractHarness({ allowSandboxWrites: false });
    try {
      const admin = await h.fixture.token(G01_TEST_AUTH.ownerAdmin.uid, G01_TEST_AUTH.ownerAdmin.email);

      const attemptCallback = async (override: () => Response, expectReads = 1) => {
        const sub = await createMyobContractHarness({ allowSandboxWrites: false });
        try {
          const subAdmin = await sub.fixture.token(G01_TEST_AUTH.ownerAdmin.uid, G01_TEST_AUTH.ownerAdmin.email);
          const start = await sub.fetch('/api/v1/workspaces/solarcell/myob/authorize', subAdmin, {});
          assert.equal(start.status, 200);
          const { authorization_url } = (await start.json()) as { authorization_url: string };
          const state = new URL(authorization_url).searchParams.get('state')!;
          sub.fakeMyob.nextCustomerReadOverride = override;
          const res = await sub.fetch('/api/v1/workspaces/solarcell/myob/callback', subAdmin, {
            callback_url: 'https://cabms.test/oauth/myob?' + new URLSearchParams({
              businessId: sub.companyGuid,
              businessName: 'MYOB Shared Sandbox 04',
              code: 'fixture-code',
              state,
            }),
          });
          assert.equal(sub.fakeMyob.receipts.customerReads, expectReads);
          assert.deepEqual(sub.unexpectedOutboundCalls, []);
          return res.status;
        } finally {
          await sub.close();
        }
      };

      // 1. Missing Items -> rejected (503 PROVIDER_UNAVAILABLE / response_validation_failed)
      assert.equal(await attemptCallback(() => Response.json({ Count: 0 })), 503);
      // 2. Invalid Items (not array) -> rejected
      assert.equal(await attemptCallback(() => Response.json({ Items: 'bad' })), 503);
      // 3. Invalid JSON -> rejected
      assert.equal(await attemptCallback(() => new Response('{not-json', { status: 200, headers: { 'Content-Type': 'application/json' } })), 503);
      // 4. Empty Items: [] -> accepted (200)
      assert.equal(await attemptCallback(() => Response.json({ Items: [], NextPageLink: null, Count: 0 })), 200);
      // 5. Documented Items + NextPageLink + Count + unknown/missing fields + individual/company contacts -> accepted (200), does NOT follow NextPageLink
      assert.equal(await attemptCallback(() => Response.json({
        Items: [
          { UID: '22222222-2222-4222-8222-000000000010', CompanyName: 'Synthetic Co', IsIndividual: false, ExtraUnknownField: 123 },
          { UID: '22222222-2222-4222-8222-000000000011', FirstName: 'Ada', LastName: 'Lovelace', IsIndividual: true },
        ],
        NextPageLink: 'https://api.myob.com/accountright/next-page-should-not-be-followed',
        Count: 2,
      })), 200);
    } finally {
      await h.close();
    }
  });
