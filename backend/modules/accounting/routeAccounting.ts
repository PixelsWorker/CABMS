import type { AuthenticationService } from '../../workers/auth.ts';
import { handleInvoices } from '../../workers/routes/invoices.ts';
import { InvoiceProblem } from './invoices/repository.ts';
import { MyobCustomerOperations } from './myob/customerOperations.ts';
import { createWorkspaceMyobConnection, handleMyobSandbox, type MyobSandboxEnvironment } from './myob/routes.ts';
import { MyobError } from './myob/security.ts';
import type { AccountingInvoiceProvider } from './provider.ts';

interface AccountingEnvironment extends MyobSandboxEnvironment {
  MYOB_SANDBOX_TEST_INVOICE_JOB_IDS?: string;
}

const disconnectedProvider: AccountingInvoiceProvider = {
  mode: 'sandbox',
  async createInvoice() {
    return { kind: 'rejected', code: 'DISCONNECTED' };
  },
  async lookupInvoice() {
    return { kind: 'rejected', code: 'DISCONNECTED' };
  },
};

const customerActions = {
  status: 'customer-status',
  sync: 'customer-sync',
  reconcile: 'customer-reconcile',
  reference: 'customer-reference',
  'reference-grant': 'customer-reference-grant',
} as const;

function allowsTestInvoice(env: AccountingEnvironment, workspace: string, jobId: string) {
  if (env.MYOB_SANDBOX_WORKSPACE !== workspace || env.MYOB_SANDBOX_APPROVED_WRITES !== 'true') return false;
  const approved = env.MYOB_SANDBOX_TEST_INVOICE_JOB_IDS?.split(',').map(id => id.trim()) ?? [];
  return approved.includes(jobId);
}

export function routeAccounting(
  request: Request,
  pathname: string,
  env: AccountingEnvironment,
  requestId: string,
  authentication: AuthenticationService,
  connectionFactory: typeof createWorkspaceMyobConnection = createWorkspaceMyobConnection,
): Promise<Response> | null {
  const connectionFor = (scope: AccountingEnvironment, workspace: string) =>
    scope.MYOB_ACCOUNTING_MODE === 'production' ? null : connectionFactory(scope, workspace);
  const connection = /^\/api\/v1\/workspaces\/([\w-]+)\/myob\/(status|authorize|callback)$/.exec(pathname);
  if (connection) {
    const action = connection[2] as 'status' | 'authorize' | 'callback';
    return handleMyobSandbox(request, env, connection[1], action, requestId, undefined, authentication, connectionFor);
  }
  const customer = /^\/api\/v1\/workspaces\/([\w-]+)\/customers\/([\w-]+)\/myob\/(status|sync|reconcile|reference|reference-grant)$/.exec(pathname);
  if (customer) {
    const action = customerActions[customer[3] as keyof typeof customerActions];
    return handleMyobSandbox(request, env, customer[1], action, requestId, customer[2], authentication, connectionFor);
  }
  const invoice = /^\/api\/v1\/workspaces\/([\w-]+)\/compliance-jobs\/([\w-]+)\/invoice$/.exec(pathname);
  if (!invoice) return null;

  const [, workspace, jobId] = invoice;
  let sandbox: ReturnType<typeof createWorkspaceMyobConnection> = null;
  if (env.MYOB_SANDBOX_WORKSPACE === workspace) {
    try {
      sandbox = connectionFor(env, workspace);
    } catch {
      // Safe disconnected state for unconfigured or invalid optional settings.
    }
  }
  const customers = sandbox ? new MyobCustomerOperations(env.DB, sandbox) : null;
  return handleInvoices(request, env, workspace, jobId, requestId, authentication, {
    provider: sandbox?.transport ?? disconnectedProvider,
    executionMode: env.MYOB_ACCOUNTING_MODE === 'production' ? 'production' : 'sandbox',
    allowSandboxMutation: (workspaceId, operationJobId) => allowsTestInvoice(env, workspaceId, operationJobId),
    resolveCustomerIdentity: (workspaceId, customerId) =>
      customers?.resolveCustomerIdentity(workspaceId, customerId) ?? Promise.resolve(null),
    prepareIssue: async () => {
      if (!sandbox) throw new InvoiceProblem('DISCONNECTED', 409);
      try {
        await sandbox.accessToken();
      } catch (error) {
        if (!(error instanceof MyobError)) throw error;
        const status = error.code === 'RATE_LIMITED' ? 429 : error.code === 'PROVIDER_UNAVAILABLE' ? 503 : 409;
        throw new InvoiceProblem(error.code, status);
      }
    },
  });
}
