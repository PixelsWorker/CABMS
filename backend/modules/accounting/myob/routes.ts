import type { Env } from '../../../types.ts';
import { authorizeWorkspaceAccess, productionAuthenticationService, type AuthenticationService } from '../../../workers/auth.ts';
import { MyobConnection, type MyobCallbackTrace } from './connection.ts';
import { MyobCustomerOperations, type CustomerIdentity } from './customerOperations.ts';
import { MyobCompanyCustomers } from './companyCustomers.ts';
import {
  ALLOWLISTED_LOG_SCOPES, classifyExceptionHint, MYOB_SHARED_SANDBOX_04_GUID, MyobError, MyobTokenVault, SANDBOX_COMPANY_NAME,
  PERMITTED_EXTRA_SCOPES, providerRecord, assertSandboxSettings, normalizeGuid, safeExceptionName,
  type MyobExceptionHint, type MyobFailureKind, type MyobScopeDiagnostic, type MyobScopeOutcome,
} from './security.ts';

export interface MyobSandboxEnvironment extends Env {
  /** Explicitly selected by isolated Worker deployments; legacy local fixtures may omit it. */
  MYOB_ACCOUNTING_MODE?: 'sandbox' | 'production' | 'synthetic';
  MYOB_SANDBOX_WORKSPACE?: string;
  MYOB_SANDBOX_COMPANY_GUID?: string;
  MYOB_FORBIDDEN_PRODUCTION_GUID?: string;
  MYOB_CLIENT_ID?: string;
  MYOB_CLIENT_SECRET?: string;
  MYOB_CALLBACK_URI?: string;
  MYOB_TOKEN_ENCRYPTION_KEY?: string;
  MYOB_COMPANY_FILE_TOKEN?: string;
  MYOB_SANDBOX_APPROVED_SALES_SCOPE?: string;
  MYOB_SANDBOX_APPROVED_WRITES?: string;
  MYOB_SANDBOX_TEST_CUSTOMER_IDS?: string;
}

export function createWorkspaceMyobConnection(env: MyobSandboxEnvironment, workspace: string, fetcher: typeof fetch = fetch) {
  // A production Worker must never inherit sandbox credentials or transport.
  if (env.MYOB_ACCOUNTING_MODE !== 'sandbox') return null;
  if (!env.MYOB_SANDBOX_WORKSPACE || env.MYOB_SANDBOX_WORKSPACE !== workspace) return null;
  if (!env.MYOB_SANDBOX_COMPANY_GUID || normalizeGuid(env.MYOB_SANDBOX_COMPANY_GUID) !== MYOB_SHARED_SANDBOX_04_GUID || !env.MYOB_CLIENT_ID ||
      !env.MYOB_CLIENT_SECRET || !env.MYOB_CALLBACK_URI || !env.MYOB_TOKEN_ENCRYPTION_KEY) return null;
  const forbidden = env.MYOB_FORBIDDEN_PRODUCTION_GUID?.trim();
  if (forbidden && (!normalizeGuid(forbidden) || normalizeGuid(forbidden) === MYOB_SHARED_SANDBOX_04_GUID)) return null;
  const settings = {
    workspaceId: workspace, companyGuid: env.MYOB_SANDBOX_COMPANY_GUID, forbiddenGuid: env.MYOB_FORBIDDEN_PRODUCTION_GUID,
    clientId: env.MYOB_CLIENT_ID, clientSecret: env.MYOB_CLIENT_SECRET, redirectUri: env.MYOB_CALLBACK_URI,
    companyFileToken: env.MYOB_COMPANY_FILE_TOKEN,
    enableSalesScope: env.MYOB_SANDBOX_APPROVED_SALES_SCOPE === 'true',
    approvedCustomerIds: new Set((env.MYOB_SANDBOX_TEST_CUSTOMER_IDS ?? '').split(',').map(id => id.trim()).filter(id => /^CUST-[A-Z0-9-]{1,64}$/.test(id))),
    allowSandboxWrites: env.MYOB_SANDBOX_APPROVED_WRITES === 'true',
  };
  assertSandboxSettings(settings);
  return new MyobConnection(env.DB, settings, new MyobTokenVault(env.MYOB_TOKEN_ENCRYPTION_KEY), fetcher);
}

type MyobRoute = 'status' | 'authorize' | 'callback' | 'customer-status' | 'customer-sync' | 'customer-reconcile' |
  'customer-reference' | 'customer-reference-grant';
type MyobAuthContext = Awaited<ReturnType<AuthenticationService['authenticateRequest']>>;
type MyobWorkspaceMember = Awaited<ReturnType<typeof authorizeWorkspaceAccess>>;

function asIdentity(value: unknown): CustomerIdentity | null {
  const data = providerRecord(value);
  if (data.kind === 'company' && typeof data.name === 'string' && data.name.length <= 50) {
    return { kind: 'company', name: data.name.trim() };
  }
  if (data.kind === 'individual' && typeof data.first_name === 'string' && data.first_name.length <= 20 &&
     typeof data.last_name === 'string' && data.last_name.length <= 30) {
    return { kind: 'individual', firstName: data.first_name.trim(), lastName: data.last_name.trim() };
  }
  return null;
}

function problem(code: string, requestId: string, status: number, retryAfter?: number) {
  const headers = new Headers({ 'Cache-Control': 'no-store', 'X-Request-Id': requestId });
  if (retryAfter !== undefined) headers.set('Retry-After', String(retryAfter));
  return Response.json({ code, request_id: requestId }, { status, headers });
}

const CALLBACK_DIAGNOSTIC_CODES = new Set([
  'DISCONNECTED', 'EXPIRED', 'AUTHENTICATION_REQUIRED', 'AUTHORIZATION_REQUIRED', 'RATE_LIMITED',
  'INVALID_REQUEST', 'CONFLICT', 'METHOD_NOT_ALLOWED', 'PROVIDER_UNAVAILABLE', 'WRITE_DISABLED',
  'RECONCILIATION_REQUIRED', 'REFRESH_IN_PROGRESS', 'INTERNAL_ERROR',
]);
const CALLBACK_DIAGNOSTIC_STAGES = new Set([
  'request_authentication', 'workspace_authorization', 'request_method', 'connection_configuration',
  'callback_body_parse', 'callback_url_validation', 'callback_identity_validation', 'state_digest',
  'config_digest', 'session_consume', 'token_exchange', 'sandbox_access_validation', 'token_encryption',
  'connection_persist', 'callback_final',
]);

const CALLBACK_DIAGNOSTIC_FAILURE_KINDS = new Set<MyobFailureKind>([
  'local_exception', 'fetch_rejected', 'upstream_redirect', 'upstream_http_error', 'response_validation_failed',
]);
const CALLBACK_DIAGNOSTIC_SCOPE_OUTCOMES = new Set<MyobScopeOutcome>([
  'scope_absent', 'scope_invalid', 'scope_missing', 'scope_extra', 'scope_accepted',
]);

const CALLBACK_DIAGNOSTIC_EXCEPTION_HINTS = new Set<MyobExceptionHint>([
  'illegal_invocation', 'invalid_header', 'invalid_url', 'timeout', 'other',
]);

function callbackDiagnostic(requestId: string, stage: string, outcome: string, detail?: {
  errorCode?: string;
  upstreamStatus?: number;
  responseStatus?: number;
  failureKind?: MyobFailureKind;
  exceptionName?: string;
  exceptionHint?: MyobExceptionHint;
  scopeDiagnostic?: MyobScopeDiagnostic;
}) {
  if (!CALLBACK_DIAGNOSTIC_STAGES.has(stage) || !['STARTED', 'SUCCEEDED', 'FAILED'].includes(outcome)) return;
  const upstreamStatus = detail?.upstreamStatus;
  const failureKind = outcome === 'FAILED' && detail?.failureKind && CALLBACK_DIAGNOSTIC_FAILURE_KINDS.has(detail.failureKind)
    ? detail.failureKind
    : undefined;
  const exceptionName = failureKind && (failureKind === 'local_exception' || failureKind === 'fetch_rejected') &&
    typeof detail?.exceptionName === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(detail.exceptionName)
    ? detail.exceptionName
    : undefined;
  const exceptionHint = failureKind && (failureKind === 'local_exception' || failureKind === 'fetch_rejected') &&
    detail?.exceptionHint && CALLBACK_DIAGNOSTIC_EXCEPTION_HINTS.has(detail.exceptionHint)
    ? detail.exceptionHint
    : undefined;
  const scopeDiagnostic = (stage === 'token_exchange' || stage === 'callback_final') &&
    detail?.scopeDiagnostic && CALLBACK_DIAGNOSTIC_SCOPE_OUTCOMES.has(detail.scopeDiagnostic.outcome)
    ? detail.scopeDiagnostic
    : undefined;
  const entry = {
    timestamp: new Date().toISOString(), event: 'MYOB_CALLBACK_DIAGNOSTIC',
    request_id: /^req_[0-9a-f-]{36}$/.test(requestId) ? requestId : 'uncorrelated', stage, outcome,
    ...(detail?.errorCode && CALLBACK_DIAGNOSTIC_CODES.has(detail.errorCode) ? { error_code: detail.errorCode } : {}),
    ...(Number.isInteger(upstreamStatus) && upstreamStatus! >= 100 && upstreamStatus! <= 599
      ? { upstream_status: upstreamStatus } : {}),
    ...(failureKind ? { failure_kind: failureKind } : {}),
    ...(exceptionName ? { exception_name: exceptionName } : {}),
    ...(exceptionHint ? { exception_hint: exceptionHint } : {}),
    ...(scopeDiagnostic ? {
      scope_outcome: scopeDiagnostic.outcome,
      required_scopes_present: scopeDiagnostic.requiredPresent.filter(s => ALLOWLISTED_LOG_SCOPES.has(s)),
      recognized_extra_scopes: scopeDiagnostic.recognizedExtra.filter(s => PERMITTED_EXTRA_SCOPES.has(s)),
      unexpected_scope_count: Number.isSafeInteger(scopeDiagnostic.unexpectedCount) && scopeDiagnostic.unexpectedCount >= 0
        ? scopeDiagnostic.unexpectedCount : 0,
    } : {}),
    ...(stage === 'callback_final' && Number.isInteger(detail?.responseStatus) && detail!.responseStatus! >= 100 && detail!.responseStatus! <= 599
      ? { http_status: detail!.responseStatus } : {}),
  };
  console.info(JSON.stringify(entry));
}

function callbackTrace(env: MyobSandboxEnvironment, route: MyobRoute, requestId: string): MyobCallbackTrace | undefined {
  const development = env.ENVIRONMENT === 'dev' || env.ENVIRONMENT === 'development';
  if (route !== 'callback' || !development || env.MYOB_ACCOUNTING_MODE !== 'sandbox') return undefined;
  return (stage, outcome, detail) => callbackDiagnostic(requestId, stage, outcome, detail);
}

function report(trace: MyobCallbackTrace | undefined, stage: string, outcome: 'STARTED' | 'SUCCEEDED' | 'FAILED',
  detail?: { errorCode?: string; upstreamStatus?: number; responseStatus?: number; failureKind?: MyobFailureKind; exceptionName?: string; exceptionHint?: MyobExceptionHint; scopeDiagnostic?: MyobScopeDiagnostic }) {
  try { trace?.(stage, outcome, detail); } catch { /* diagnostics must not affect request behavior */ }
}

async function callbackStep<T>(trace: MyobCallbackTrace | undefined, stage: string, operation: () => Promise<T> | T,
  failed?: (value: T) => string | undefined): Promise<T> {
  report(trace, stage, 'STARTED');
  try {
    const value = await operation();
    const errorCode = failed?.(value);
    report(trace, stage, errorCode ? 'FAILED' : 'SUCCEEDED', errorCode ? { errorCode } : undefined);
    return value;
  } catch (error) {
    report(trace, stage, 'FAILED', error instanceof MyobError
      ? {
          errorCode: error.code,
          ...(Number.isInteger(error.upstreamStatus) ? { upstreamStatus: error.upstreamStatus } : {}),
          ...(error.failureKind ? { failureKind: error.failureKind } : {}),
          ...(error.exceptionName ? { exceptionName: error.exceptionName } : {}),
          ...(error.exceptionHint ? { exceptionHint: error.exceptionHint } : {}),
        }
      : {
          errorCode: 'INTERNAL_ERROR',
          failureKind: 'local_exception',
          exceptionName: safeExceptionName(error),
          exceptionHint: classifyExceptionHint(error),
        });
    throw error;
  }
}

async function readObject(request: Request) {
  const reader = request.body?.getReader();
  if (!reader) throw new MyobError('INVALID_REQUEST');
  let size = 0;
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let text = '';
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      size += next.value.byteLength;
      if (size > 8192) {
        await reader.cancel();
        throw new MyobError('INVALID_REQUEST');
      }
      text += decoder.decode(next.value, { stream: true });
    }
    return providerRecord(JSON.parse(text + decoder.decode()));
  } catch { throw new MyobError('INVALID_REQUEST'); }
}

export async function handleMyobSandbox(
  request: Request, env: MyobSandboxEnvironment, workspace: string, route: MyobRoute,
  requestId: string, customerId?: string, authn: AuthenticationService = productionAuthenticationService,
  connectionFactory: typeof createWorkspaceMyobConnection = createWorkspaceMyobConnection,
) {
  const trace = callbackTrace(env, route, requestId);
  report(trace, 'callback_final', 'STARTED');
  const finishCallback = (
    response: Response,
    errorCode?: string,
    detail?: { upstreamStatus?: number; failureKind?: MyobFailureKind; exceptionName?: string; exceptionHint?: MyobExceptionHint; scopeDiagnostic?: MyobScopeDiagnostic },
  ) => {
    report(trace, 'callback_final', errorCode ? 'FAILED' : 'SUCCEEDED', {
      responseStatus: response.status,
      ...(errorCode ? { errorCode } : {}),
      ...(detail ?? {}),
    });
    return response;
  };
  const failCallbackWithoutResponse = (error: unknown) =>
    report(trace, 'callback_final', 'FAILED', error instanceof MyobError
      ? {
          errorCode: error.code,
          ...(Number.isInteger(error.upstreamStatus) ? { upstreamStatus: error.upstreamStatus } : {}),
          ...(error.failureKind ? { failureKind: error.failureKind } : {}),
          ...(error.exceptionName ? { exceptionName: error.exceptionName } : {}),
          ...(error.exceptionHint ? { exceptionHint: error.exceptionHint } : {}),
        }
      : {
          errorCode: 'INTERNAL_ERROR',
          failureKind: 'local_exception',
          exceptionName: safeExceptionName(error),
          exceptionHint: classifyExceptionHint(error),
        });
  let auth: MyobAuthContext;
  try {
    auth = trace
      ? await callbackStep(trace, 'request_authentication', () => authn.authenticateRequest(env.DB, request, env),
        value => value ? undefined : 'AUTHENTICATION_REQUIRED')
      : await authn.authenticateRequest(env.DB, request, env);
  } catch (error) {
    failCallbackWithoutResponse(error);
    throw error;
  }
  if (!auth) return finishCallback(problem('AUTHENTICATION_REQUIRED', requestId, 401), 'AUTHENTICATION_REQUIRED');
  let member: MyobWorkspaceMember;
  try {
    member = trace
      ? await callbackStep(trace, 'workspace_authorization', () => authorizeWorkspaceAccess(env.DB, workspace, auth), value =>
        !value || value.role === 'technician' || value.role === 'office_staff' ? 'AUTHORIZATION_REQUIRED' : undefined)
      : await authorizeWorkspaceAccess(env.DB, workspace, auth);
  } catch (error) {
    failCallbackWithoutResponse(error);
    throw error;
  }
  if (!member || member.role === 'technician' ||
      ((route === 'authorize' || route === 'callback' || route === 'customer-reference-grant') && member.role === 'office_staff')) {
    return finishCallback(problem('AUTHORIZATION_REQUIRED', requestId, 403), 'AUTHORIZATION_REQUIRED');
  }
  const readOnly = route === 'status' || route === 'customer-status' || route === 'customer-reference';
  const methodValid = trace
    ? await callbackStep(trace, 'request_method', () => request.method === (readOnly ? 'GET' : 'POST'),
      valid => valid ? undefined : 'METHOD_NOT_ALLOWED')
    : request.method === (readOnly ? 'GET' : 'POST');
  if (!methodValid) return finishCallback(problem('METHOD_NOT_ALLOWED', requestId, 405), 'METHOD_NOT_ALLOWED');
  const reply = (value: unknown) => Response.json(value, {
    headers: { 'Cache-Control': 'no-store', 'X-Request-Id': requestId, 'Referrer-Policy': 'no-referrer' },
  });
  try {
    if (route === 'customer-reference') {
      if (!customerId) return problem('INVALID_REQUEST', requestId, 400);
      return reply({ reference: await new MyobCompanyCustomers(env.DB).status(auth, workspace, customerId) });
    }
    const connection = trace
      ? await callbackStep(trace, 'connection_configuration', () => connectionFactory(env, workspace),
        value => value ? undefined : 'DISCONNECTED')
      : connectionFactory(env, workspace);
    if (route === 'status') {
      const connectionStatus = connection ? await connection.status() : 'DISCONNECTED';
      return reply({
        mode: 'sandbox',
        company_name: connectionStatus === 'DISCONNECTED' ? null : SANDBOX_COMPANY_NAME,
        connection_status: connectionStatus,
        configured: !!connection,
        writes_enabled: connection?.settings.allowSandboxWrites === true,
      });
    }
    if (!connection) {
      if (route === 'customer-status') return reply({ operation: null, enabled: false });
      return finishCallback(problem('DISCONNECTED', requestId, 409), 'DISCONNECTED');
    }
    if (route === 'authorize') return reply({ authorization_url: await connection.begin(auth) });
    if (route === 'callback') {
      const body = trace
        ? await callbackStep(trace, 'callback_body_parse', () => readObject(request))
        : await readObject(request);
      const parseCallbackUrl = () => {
        if (typeof body.callback_url !== 'string' || body.callback_url.length > 7168) throw new MyobError('INVALID_REQUEST');
        try { return new URL(body.callback_url); } catch { throw new MyobError('INVALID_REQUEST'); }
      };
      const callback = trace
        ? await callbackStep(trace, 'callback_url_validation', parseCallbackUrl)
        : parseCallbackUrl();
      await connection.complete(auth, callback, trace);
      const connectionStatus = await connection.status();
      return finishCallback(reply({ connection_status: connectionStatus }));
    }
    if (!customerId) return problem('INVALID_REQUEST', requestId, 400);
    if (route === 'customer-reference-grant') {
      if (!connection.settings.approvedCustomerIds.has(customerId)) return problem('WRITE_DISABLED', requestId, 403);
      const body = await readObject(request);
      if (typeof body.target_workspace_id !== 'string' || !/^[\w-]{1,128}$/.test(body.target_workspace_id) ||
        typeof body.target_customer_id !== 'string' || !/^CUST-[A-Z0-9-]{1,64}$/.test(body.target_customer_id) ||
        typeof body.target_customer_version !== 'number' || !Number.isSafeInteger(body.target_customer_version) ||
        body.target_customer_version < 1) throw new MyobError('INVALID_REQUEST');
      const reference = await new MyobCompanyCustomers(env.DB).grant(auth, assertSandboxSettings(connection.settings),
        workspace, customerId, {
          workspaceId: body.target_workspace_id, customerId: body.target_customer_id, customerVersion: body.target_customer_version,
        });
      return reply({ reference });
    }
    const operations = new MyobCustomerOperations(env.DB, connection);
    if (route === 'customer-status') {
      const connectionStatus = await connection.status();
      return reply({
        operation: await operations.status(workspace, customerId),
        enabled: connection.settings.allowSandboxWrites && connection.settings.approvedCustomerIds.has(customerId) &&
          (connectionStatus === 'CONNECTED_SANDBOX' || connectionStatus === 'EXPIRED'),
      });
    }
    if (route === 'customer-reconcile') return reply({ operation: await operations.reconcile(auth, workspace, customerId) });
    if (route === 'customer-sync') {
      const body = await readObject(request);
      const identity = asIdentity(body.identity);
      if (!identity || !Number.isSafeInteger(body.expected_version) || Number(body.expected_version) < 1) {
        throw new MyobError('INVALID_REQUEST');
      }
      return reply({ operation: await operations.sync(auth, workspace, customerId, Number(body.expected_version), identity) });
    }
    return problem('NOT_FOUND', requestId, 404);
  } catch (error) {
    if (!(error instanceof MyobError)) {
      return finishCallback(problem('PROVIDER_UNAVAILABLE', requestId, 503), 'INTERNAL_ERROR', {
        failureKind: 'local_exception',
        exceptionName: safeExceptionName(error),
      });
    }
    const code = error.code;
    const status = code === 'RATE_LIMITED' ? 429 : code === 'PROVIDER_UNAVAILABLE' ? 503 :
      code === 'COMPANY_NOT_AUTHORIZED' ? 403 : code === 'INVALID_OAUTH_STATE' ? 409 :
      code === 'INVALID_REQUEST' ? 400 : code === 'AUTHORIZATION_REQUIRED' || code === 'WRITE_DISABLED' ? 403 : 409;
    return finishCallback(problem(code, requestId, status, error.retryAfterSeconds), code, {
      ...(Number.isInteger(error.upstreamStatus) ? { upstreamStatus: error.upstreamStatus } : {}),
      ...(error.failureKind ? { failureKind: error.failureKind } : {}),
      ...(error.exceptionName ? { exceptionName: error.exceptionName } : {}),
      ...(error.exceptionHint ? { exceptionHint: error.exceptionHint } : {}),
      ...(error.scopeDiagnostic ? { scopeDiagnostic: error.scopeDiagnostic } : {}),
    });
  }
}
