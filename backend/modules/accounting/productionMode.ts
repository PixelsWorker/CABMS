import { MYOB_SHARED_SANDBOX_04_GUID, normalizeGuid } from './myob/security.ts';

/** Production is an isolated deployment mode. These values must come from its
 * own Worker environment and must never be inferred from sandbox settings. */
export interface ProductionAccountingConfig {
  mode: 'production';
  workspaceIds: readonly string[];
  companyGuid: string;
  expectedCompanyName: string;
  legalIssuerName: string;
  issuerAbn: string;
  salesAccountUid: string;
  gstTaxCodeUid: string;
  gstFreeTaxCodeUid: string;
  readOnlyVerificationRequired: true;
  writesEnabled: false;
}

export interface ProductionAccountingEnvironment {
  MYOB_ACCOUNTING_MODE?: string;
  MYOB_PRODUCTION_WORKSPACES?: string;
  MYOB_PRODUCTION_COMPANY_GUID?: string;
  MYOB_PRODUCTION_COMPANY_NAME?: string;
  MYOB_PRODUCTION_ISSUER_NAME?: string;
  MYOB_PRODUCTION_ISSUER_ABN?: string;
  MYOB_PRODUCTION_SALES_ACCOUNT_UID?: string;
  MYOB_PRODUCTION_GST_TAX_CODE_UID?: string;
  MYOB_PRODUCTION_GST_FREE_TAX_CODE_UID?: string;
  MYOB_PRODUCTION_WRITES_ENABLED?: string;
}

function validText(value: string | undefined) {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= 200;
}

function validUid(value: string | undefined) {
  return normalizeGuid(value) !== null;
}

/** Returns null unless every production identity/mapping pin is explicit.
 * This configuration intentionally cannot enable writes. */
export function productionAccountingConfig(env: ProductionAccountingEnvironment): ProductionAccountingConfig | null {
  if (env.MYOB_ACCOUNTING_MODE !== 'production' || env.MYOB_PRODUCTION_WRITES_ENABLED === 'true') return null;
  const companyGuid = normalizeGuid(env.MYOB_PRODUCTION_COMPANY_GUID);
  const abn = env.MYOB_PRODUCTION_ISSUER_ABN;
  const workspaceIds = env.MYOB_PRODUCTION_WORKSPACES?.split(',').map(id => id.trim()) ?? [];
  if (workspaceIds.length !== 3 || new Set(workspaceIds).size !== 3 || workspaceIds.some(id => !/^[\w-]{1,128}$/.test(id)) || !companyGuid ||
      companyGuid === MYOB_SHARED_SANDBOX_04_GUID || !validText(env.MYOB_PRODUCTION_COMPANY_NAME) || !validText(env.MYOB_PRODUCTION_ISSUER_NAME) ||
      !abn || !/^\d{11}$/.test(abn) || !validUid(env.MYOB_PRODUCTION_SALES_ACCOUNT_UID) ||
      !validUid(env.MYOB_PRODUCTION_GST_TAX_CODE_UID) || !validUid(env.MYOB_PRODUCTION_GST_FREE_TAX_CODE_UID)) return null;
  return {
    mode: 'production', workspaceIds, companyGuid,
    expectedCompanyName: env.MYOB_PRODUCTION_COMPANY_NAME!.trim(), legalIssuerName: env.MYOB_PRODUCTION_ISSUER_NAME!.trim(),
    issuerAbn: abn, salesAccountUid: normalizeGuid(env.MYOB_PRODUCTION_SALES_ACCOUNT_UID)!,
    gstTaxCodeUid: normalizeGuid(env.MYOB_PRODUCTION_GST_TAX_CODE_UID)!,
    gstFreeTaxCodeUid: normalizeGuid(env.MYOB_PRODUCTION_GST_FREE_TAX_CODE_UID)!,
    readOnlyVerificationRequired: true, writesEnabled: false,
  };
}

export interface ProductionReadOnlyIdentity {
  companyGuid: string;
  companyName: string;
  issuerName: string;
  issuerAbn: string;
  salesAccountUid: string;
  gstTaxCodeUid: string;
  gstFreeTaxCodeUid: string;
}

/** Pure validation of a read-only MYOB verification receipt. It performs no IO. */
export function productionIdentityVerified(config: ProductionAccountingConfig, actual: ProductionReadOnlyIdentity) {
  return normalizeGuid(actual.companyGuid) === config.companyGuid &&
    actual.companyName.trim() === config.expectedCompanyName &&
    actual.issuerName.trim() === config.legalIssuerName && actual.issuerAbn.replaceAll(' ', '') === config.issuerAbn &&
    normalizeGuid(actual.salesAccountUid) === config.salesAccountUid &&
    normalizeGuid(actual.gstTaxCodeUid) === config.gstTaxCodeUid &&
    normalizeGuid(actual.gstFreeTaxCodeUid) === config.gstFreeTaxCodeUid;
}

export interface ProductionWriteAuthorization {
  readonly workspaceId: string;
  readonly companyGuid: string;
  readonly jobId: string;
  readonly operation: 'issue_invoice';
  readonly configurationVersion: number;
  readonly authorizedBy: string;
  readonly expiresAt: string;
  readonly consumedAt: string | null;
}

/** Fail-closed policy primitive. Durable lookup/consume belongs in D1-backed
 * repository code after migration approval; a config flag never grants writes. */
export function productionWriteAuthorized(
  grant: ProductionWriteAuthorization | null,
  input: {workspaceId: string; companyGuid: string; jobId: string; configurationVersion: number; now: Date},
) {
  return !!grant && grant.workspaceId === input.workspaceId &&
    normalizeGuid(grant.companyGuid) === normalizeGuid(input.companyGuid) && grant.jobId === input.jobId &&
    grant.operation === 'issue_invoice' && grant.configurationVersion === input.configurationVersion &&
    !!grant.authorizedBy && grant.consumedAt === null && Number.isFinite(Date.parse(grant.expiresAt)) &&
    Date.parse(grant.expiresAt) > input.now.getTime();
}
