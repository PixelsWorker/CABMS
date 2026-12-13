import type { Env } from '../../../types.ts';
import { authorizeWorkspaceAccess, productionAuthenticationService, type AuthenticationService } from '../../../workers/auth.ts';
import { MyobConnection } from './connection.ts';
import { MyobCustomerOperations, type CustomerIdentity } from './customerOperations.ts';
import { MyobCompanyCustomers } from './companyCustomers.ts';
import { MyobError, MyobTokenVault, providerRecord, assertSandboxSettings } from './security.ts';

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
  if (env.MYOB_ACCOUNTING_MODE === 'production') return null;
  if (!env.MYOB_SANDBOX_WORKSPACE || env.MYOB_SANDBOX_WORKSPACE !== workspace) return null;
  if (!env.MYOB_SANDBOX_COMPANY_GUID || !env.MYOB_FORBIDDEN_PRODUCTION_GUID || !env.MYOB_CLIENT_ID ||
      !env.MYOB_CLIENT_SECRET || !env.MYOB_CALLBACK_URI || !env.MYOB_TOKEN_ENCRYPTION_KEY) return null;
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
  const auth = await authn.authenticateRequest(env.DB, request, env);
  if (!auth) return problem('AUTHENTICATION_REQUIRED', requestId, 401);
  const member = await authorizeWorkspaceAccess(env.DB, workspace, auth);
  if (!member || member.role === 'technician' ||
      ((route === 'authorize' || route === 'callback' || route === 'customer-reference-grant') && member.role === 'office_staff')) {
    return problem('AUTHORIZATION_REQUIRED', requestId, 403);
  }
  const readOnly = route === 'status' || route === 'customer-status' || route === 'customer-reference';
  if (request.method !== (readOnly ? 'GET' : 'POST')) return problem('METHOD_NOT_ALLOWED', requestId, 405);
  const reply = (value: unknown) => Response.json(value, {
    headers: { 'Cache-Control': 'no-store', 'X-Request-Id': requestId, 'Referrer-Policy': 'no-referrer' },
  });
  try {
    if (route === 'customer-reference') {
      if (!customerId) return problem('INVALID_REQUEST', requestId, 400);
      return reply({ reference: await new MyobCompanyCustomers(env.DB).status(auth, workspace, customerId) });
    }
    const connection = connectionFactory(env, workspace);
    if (route === 'status') return reply({
      connection_status: connection ? await connection.status() : 'DISCONNECTED',
      configured: !!connection,
      writes_enabled: connection?.settings.allowSandboxWrites === true,
    });
    if (!connection) {
      if (route === 'customer-status') return reply({ operation: null, enabled: false });
      return problem('DISCONNECTED', requestId, 409);
    }
    if (route === 'authorize') return reply({ authorization_url: await connection.begin(auth) });
    if (route === 'callback') {
      const body = await readObject(request);
      if (typeof body.callback_url !== 'string' || body.callback_url.length > 7168) throw new MyobError('INVALID_REQUEST');
      let callback: URL;
      try { callback = new URL(body.callback_url); } catch { throw new MyobError('INVALID_REQUEST'); }
      await connection.complete(auth, callback);
      return reply({ connection_status: await connection.status() });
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
    if (!(error instanceof MyobError)) return problem('PROVIDER_UNAVAILABLE', requestId, 503);
    const code = error.code;
    const status = code === 'RATE_LIMITED' ? 429 : code === 'PROVIDER_UNAVAILABLE' ? 503 :
      code === 'INVALID_REQUEST' ? 400 : code === 'AUTHORIZATION_REQUIRED' || code === 'WRITE_DISABLED' ? 403 : 409;
    return problem(code, requestId, status, error.retryAfterSeconds);
  }
}
