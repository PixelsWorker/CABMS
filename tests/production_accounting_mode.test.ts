import assert from 'node:assert/strict';
import { test } from 'node:test';
import { productionAccountingConfig, productionIdentityVerified, productionWriteAuthorized } from '../backend/modules/accounting/productionMode.ts';
import { assertAccountingModeReady, createDraft, InvoiceProblem } from '../backend/modules/accounting/invoices/repository.ts';
import { issueInvoice } from '../backend/modules/accounting/invoices/operations.ts';
import type { D1Database } from '../backend/db/d1.ts';

const configEnv = {
  MYOB_ACCOUNTING_MODE: 'production', MYOB_PRODUCTION_WORKSPACES: 'workspace-a,workspace-b,workspace-c',
  MYOB_PRODUCTION_COMPANY_GUID: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', MYOB_PRODUCTION_COMPANY_NAME: 'Verified Client Ltd',
  MYOB_PRODUCTION_ISSUER_NAME: 'Verified Client Ltd', MYOB_PRODUCTION_ISSUER_ABN: '12345678901',
  MYOB_PRODUCTION_SALES_ACCOUNT_UID: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  MYOB_PRODUCTION_GST_TAX_CODE_UID: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
  MYOB_PRODUCTION_GST_FREE_TAX_CODE_UID: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
};
const actual = {
  companyGuid: configEnv.MYOB_PRODUCTION_COMPANY_GUID, companyName: 'Verified Client Ltd',
  issuerName: 'Verified Client Ltd', issuerAbn: '12345678901',
  salesAccountUid: configEnv.MYOB_PRODUCTION_SALES_ACCOUNT_UID,
  gstTaxCodeUid: configEnv.MYOB_PRODUCTION_GST_TAX_CODE_UID,
  gstFreeTaxCodeUid: configEnv.MYOB_PRODUCTION_GST_FREE_TAX_CODE_UID,
};

test('production accounting requires fully pinned isolated identity and starts read only', () => {
  const settings = productionAccountingConfig(configEnv)!;
  assert.ok(settings);
  assert.equal(settings.mode, 'production');
  assert.equal(settings.readOnlyVerificationRequired, true);
  assert.equal(settings.writesEnabled, false);
  assert.equal(productionAccountingConfig({...configEnv, MYOB_ACCOUNTING_MODE: 'sandbox'}), null);
  assert.equal(productionAccountingConfig({...configEnv, MYOB_PRODUCTION_WRITES_ENABLED: 'true'}), null);
  assert.equal(productionAccountingConfig({...configEnv, MYOB_PRODUCTION_WORKSPACES: 'workspace-a,workspace-b'}), null);
  assert.equal(productionAccountingConfig({...configEnv, MYOB_PRODUCTION_WORKSPACES: 'workspace-a,workspace-a,workspace-c'}), null);
  assert.equal(productionAccountingConfig({...configEnv, MYOB_PRODUCTION_COMPANY_GUID: undefined}), null);
  assert.equal(productionAccountingConfig({...configEnv, MYOB_PRODUCTION_ISSUER_ABN: '123'}), null);
});

test('production read only verification rejects every identity or financial mapping mismatch', () => {
  const settings = productionAccountingConfig(configEnv)!;
  assert.equal(productionIdentityVerified(settings, actual), true);
  assert.equal(productionIdentityVerified(settings, {...actual, companyGuid: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'}), false);
  assert.equal(productionIdentityVerified(settings, {...actual, issuerAbn: '10987654321'}), false);
  assert.equal(productionIdentityVerified(settings, {...actual, gstTaxCodeUid: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'}), false);
});

test('production write grants are exact, unexpired, unconsumed and version bound', () => {
  const settings = productionAccountingConfig(configEnv)!;
  const input = {workspaceId: settings.workspaceIds[0], companyGuid: settings.companyGuid, jobId: 'job-1', configurationVersion: 4,
    now: new Date('2026-12-13T00:00:00Z')};
  const grant = {workspaceId: input.workspaceId, companyGuid: input.companyGuid, jobId: input.jobId,
    operation: 'issue_invoice' as const, configurationVersion: 4, authorizedBy: 'owner-1',
    expiresAt: '2026-12-14T00:00:00Z', consumedAt: null};
  assert.equal(productionWriteAuthorized(grant, input), true);
  assert.equal(productionWriteAuthorized({...grant, consumedAt: '2026-12-13T00:00:00Z'}, input), false);
  assert.equal(productionWriteAuthorized({...grant, jobId: 'other'}, input), false);
  assert.equal(productionWriteAuthorized({...grant, expiresAt: '2026-12-12T00:00:00Z'}, input), false);
  assert.equal(productionWriteAuthorized(null, input), false);
});

test('production invoice operation boundary rejects absent readiness before touching D1 or provider', async () => {
  let calls = 0;
  const dependencies = {
    executionMode: 'production' as const,
    async resolveCustomerIdentity() { return null; },
    provider: {
      mode: 'sandbox' as const,
      async createInvoice() { calls++; return {kind: 'uncertain' as const, code: 'unexpected'}; },
      async lookupInvoice() { calls++; return {kind: 'not_found' as const}; },
    },
  };
  const db = {} as D1Database;
  await assert.rejects(createDraft(db, 'workspace', 'job', {
    userId: 'actor', providerSubjectId: 'subject', role: 'owner_admin',
  }, dependencies, new Date()), (error: unknown) =>
    error instanceof InvoiceProblem && error.code === 'PRODUCTION_ACCOUNTING_NOT_PROVISIONED');
  await assert.rejects(issueInvoice(db, {} as never, {
    userId: 'actor', providerSubjectId: 'subject', role: 'owner_admin',
  }, dependencies, new Date()), (error: unknown) =>
    error instanceof InvoiceProblem && error.code === 'PRODUCTION_ACCOUNTING_NOT_PROVISIONED');
  assert.equal(calls, 0);
  assert.throws(() => assertAccountingModeReady({...dependencies, provider: {...dependencies.provider, mode: 'production'}}),
    (error: unknown) => error instanceof InvoiceProblem);
  for (const missing of ['schema', 'identity', 'mappings', 'writeAuthorization'] as const) {
    const readiness = {schema: true, identity: true, mappings: true, writeAuthorization: true, [missing]: false};
    const candidate = {...dependencies, provider: {...dependencies.provider, mode: 'production' as const}, productionReadiness: readiness};
    await assert.rejects(createDraft(db, 'workspace', 'job', {
      userId: 'actor', providerSubjectId: 'subject', role: 'owner_admin',
    }, candidate, new Date()), (error: unknown) =>
      error instanceof InvoiceProblem && error.code === 'PRODUCTION_ACCOUNTING_NOT_PROVISIONED');
  }
  assert.equal(calls, 0);
});
