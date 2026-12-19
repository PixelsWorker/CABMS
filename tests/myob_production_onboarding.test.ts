import test from 'node:test';
import assert from 'node:assert/strict';
import {
  assertValidProductionScopes,
  decryptProductionTokens,
  encryptProductionTokens,
  PRODUCTION_MYOB_SCOPES,
  ProductionMyobError,
  validateProductionOAuthConfig,
} from '../backend/modules/accounting/myob/production.ts';
import { MYOB_SHARED_SANDBOX_04_GUID } from '../backend/modules/accounting/myob/security.ts';

const baseEnv = {
  MYOB_ACCOUNTING_MODE: 'production',
  MYOB_PRODUCTION_WORKSPACES: 'solarcell,smart_home,cctv',
  MYOB_PRODUCTION_COMPANY_GUID: '11111111-2222-3333-4444-555555555555',
  MYOB_PRODUCTION_COMPANY_NAME: 'Verified Client Pty Ltd',
  MYOB_PRODUCTION_ISSUER_NAME: 'Verified Client Pty Ltd',
  MYOB_PRODUCTION_ISSUER_ABN: '95711810162',
  MYOB_PRODUCTION_SALES_ACCOUNT_UID: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
  MYOB_PRODUCTION_GST_TAX_CODE_UID: 'bbbbbbbb-cccc-dddd-eeee-ffffffffffff',
  MYOB_PRODUCTION_GST_FREE_TAX_CODE_UID: 'cccccccc-dddd-eeee-ffff-000000000000',
  MYOB_CLIENT_ID: 'prod-client-id',
  MYOB_CLIENT_SECRET: 'prod-client-secret',
  MYOB_CALLBACK_URI: 'https://cabms.example.com/oauth/myob',
  MYOB_TOKEN_ENCRYPTION_KEY: 'test-master-encryption-key-material',
};

test('production OAuth config validates callback and keeps writes disabled', () => {
  assert.ok(validateProductionOAuthConfig(baseEnv));
  assert.equal(validateProductionOAuthConfig({ ...baseEnv, MYOB_CALLBACK_URI: 'https://cabms.example.com/api/v1/myob/callback' }), null);
  assert.equal(validateProductionOAuthConfig({ ...baseEnv, MYOB_CALLBACK_URI: 'https://cabms.example.com/oauth/myob/' }), null);
  assert.equal(validateProductionOAuthConfig({ ...baseEnv, MYOB_PRODUCTION_WRITES_ENABLED: 'true' }), null);
  assert.equal(validateProductionOAuthConfig({ ...baseEnv, MYOB_ACCOUNTING_MODE: 'sandbox' }), null);
  assert.equal(validateProductionOAuthConfig({ ...baseEnv, MYOB_TOKEN_ENCRYPTION_KEY: undefined }), null);
});

test('read-only OAuth config does not require invoice or legal mappings', () => {
  const readOnlyEnv = {
    ...baseEnv,
    MYOB_PRODUCTION_COMPANY_GUID: '',
    MYOB_PRODUCTION_COMPANY_NAME: '',
    MYOB_PRODUCTION_ISSUER_NAME: '',
    MYOB_PRODUCTION_ISSUER_ABN: '',
    MYOB_PRODUCTION_SALES_ACCOUNT_UID: '',
    MYOB_PRODUCTION_GST_TAX_CODE_UID: '',
    MYOB_PRODUCTION_GST_FREE_TAX_CODE_UID: '',
  };
  assert.ok(validateProductionOAuthConfig(readOnlyEnv));
  assert.equal(validateProductionOAuthConfig({ ...readOnlyEnv, MYOB_PRODUCTION_WRITES_ENABLED: 'true' }), null);
});

test('assertValidProductionScopes enforces read-only scopes and rejects sme-sales', () => {
  assertValidProductionScopes([...PRODUCTION_MYOB_SCOPES, 'openid', 'offline_access']);
  assert.throws(
    () => assertValidProductionScopes([...PRODUCTION_MYOB_SCOPES, 'sme-sales']),
    (err: unknown) => err instanceof ProductionMyobError && err.code === 'FORBIDDEN_PRODUCTION_SCOPE' && err.status === 403,
  );
});

test('encryptProductionTokens and decryptProductionTokens bind to companyGuid AAD', async () => {
  const sealed = await encryptProductionTokens(
    baseEnv.MYOB_TOKEN_ENCRYPTION_KEY,
    baseEnv.MYOB_PRODUCTION_COMPANY_GUID,
    { access_token: 'acc-123', refresh_token: 'ref-456' },
  );
  const plain = await decryptProductionTokens(
    baseEnv.MYOB_TOKEN_ENCRYPTION_KEY,
    baseEnv.MYOB_PRODUCTION_COMPANY_GUID,
    sealed,
  );
  assert.deepEqual(plain, { access_token: 'acc-123', refresh_token: 'ref-456' });
  await assert.rejects(() =>
    decryptProductionTokens(baseEnv.MYOB_TOKEN_ENCRYPTION_KEY, '99999999-9999-9999-9999-999999999999', sealed),
  );
});
