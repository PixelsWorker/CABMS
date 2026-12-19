import type { D1Database } from '../../../db/d1.ts';
import { approvedMembership } from '../../../workers/privilegedApproval.ts';
import {
  assertSandboxSettings, classifyExceptionHint, createMyobAuthorizationUrl, MyobError, MyobTokenVault,
  parseMyobCallback, requestTokens, safeExceptionName, sha256, toHex,
  type MyobExceptionHint, type MyobFailureKind, type MyobSandboxSettings, type MyobScopeDiagnostic,
} from './security.ts';
import { SandboxMyobTransport } from './transport.ts';

export interface MyobActor { userId: string; providerSubjectId: string }

export const adminMember = `EXISTS (SELECT 1 FROM workspace_memberships wm
 JOIN users u ON u.id=wm.user_id AND u.disabled=0
 JOIN user_identity_mappings im ON im.user_id=u.id AND im.provider_id='firebase'
 WHERE wm.workspace_id=? AND wm.user_id=? AND im.provider_subject_id=?
 AND wm.role IN ('owner_admin','super_admin') AND ${approvedMembership})`;

type ConnectionRow = {
  company_guid: string;
  token_ciphertext: string | null;
  expires_at: number;
  sales_scope: number;
  status: 'CONNECTED' | 'REFRESHING' | 'REAUTH_REQUIRED';
  refresh_deadline: number | null;
  revision: number;
};

export type MyobCallbackTrace = (stage: string, outcome: 'STARTED' | 'SUCCEEDED' | 'FAILED', detail?: {
  errorCode?: string;
  upstreamStatus?: number;
  responseStatus?: number;
  failureKind?: MyobFailureKind;
  exceptionName?: string;
  exceptionHint?: MyobExceptionHint;
  scopeDiagnostic?: MyobScopeDiagnostic;
}) => void;

function traced<T>(trace: MyobCallbackTrace | undefined, stage: string, operation: () => Promise<T> | T,
  successDetail?: (result: T) => { upstreamStatus?: number; scopeDiagnostic?: MyobScopeDiagnostic } | undefined): Promise<T> | T {
  if (!trace) return operation();
  try { trace(stage, 'STARTED'); } catch { /* diagnostics must not affect OAuth */ }
  return (async () => {
    try {
      const result = await operation();
      try { trace(stage, 'SUCCEEDED', typeof result === 'number' ? { upstreamStatus: result } : successDetail?.(result)); }
      catch { /* diagnostics must not affect OAuth */ }
      return result;
    } catch (error) {
      const detail = error instanceof MyobError
        ? {
            errorCode: error.code,
            ...(Number.isInteger(error.upstreamStatus) && error.upstreamStatus! >= 100 && error.upstreamStatus! <= 599
              ? { upstreamStatus: error.upstreamStatus } : {}),
            ...(error.failureKind ? { failureKind: error.failureKind } : {}),
            ...(error.exceptionName ? { exceptionName: error.exceptionName } : {}),
            ...(error.exceptionHint ? { exceptionHint: error.exceptionHint } : {}),
            ...(error.scopeDiagnostic ? { scopeDiagnostic: error.scopeDiagnostic } : {}),
          }
        : {
            errorCode: 'INTERNAL_ERROR',
            failureKind: 'local_exception' as const,
            exceptionName: safeExceptionName(error),
            exceptionHint: classifyExceptionHint(error),
          };
      try { trace(stage, 'FAILED', detail); } catch { /* diagnostics must not affect OAuth */ }
      throw error;
    }
  })();
}

export async function configDigest(settings: MyobSandboxSettings) {
  return sha256(JSON.stringify([
    settings.workspaceId, assertSandboxSettings(settings), settings.clientId, settings.redirectUri, settings.enableSalesScope,
  ]));
}

export class MyobConnection {
  readonly transport: SandboxMyobTransport;

  constructor(
    private readonly db: D1Database,
    readonly settings: MyobSandboxSettings,
    private readonly vault: MyobTokenVault,
    private readonly fetcher: typeof fetch = fetch,
    private readonly now: () => number = Date.now,
  ) {
    this.transport = new SandboxMyobTransport(settings, () => this.accessToken(), fetcher);
  }

  async begin(actor: MyobActor) {
    const { workspaceId } = this.settings;
    const company = assertSandboxSettings(this.settings);
    const state = toHex(crypto.getRandomValues(new Uint8Array(32)));
    const authorizationUrl = createMyobAuthorizationUrl(this.settings, state);
    const [stateDigest, digest] = await Promise.all([sha256(state), configDigest(this.settings)]);
    const now = this.now();
    const [, row] = await this.db.batch([this.db.prepare(`INSERT INTO myob_company_owners
        (company_guid,owner_workspace_id,assigned_by,assigned_at)
      SELECT ?,?,?,? WHERE ${adminMember} ON CONFLICT DO NOTHING`)
      .bind(company, workspaceId, actor.userId, now, workspaceId, actor.userId, actor.providerSubjectId),
    this.db.prepare(`INSERT INTO myob_oauth_sessions
       (workspace_id,actor_user_id,provider_subject_id,state_digest,config_digest,expires_at,consumed_at,finished_at)
      SELECT ?,?,?,?,?,?,NULL,NULL WHERE ${adminMember}
        AND EXISTS (SELECT 1 FROM myob_company_owners WHERE company_guid=? AND owner_workspace_id=?)
      ON CONFLICT(workspace_id) DO UPDATE SET actor_user_id=excluded.actor_user_id,
       provider_subject_id=excluded.provider_subject_id,state_digest=excluded.state_digest,
       config_digest=excluded.config_digest,expires_at=excluded.expires_at,consumed_at=NULL,finished_at=NULL
      WHERE myob_oauth_sessions.consumed_at IS NULL OR myob_oauth_sessions.finished_at IS NOT NULL
        OR myob_oauth_sessions.consumed_at <= ?`)
      .bind(workspaceId, actor.userId, actor.providerSubjectId, stateDigest, digest, now + 600_000,
        workspaceId, actor.userId, actor.providerSubjectId, company, workspaceId, now - 30_000)]);
    if (row.meta.changes !== 1) throw new MyobError('CONFLICT');
    return authorizationUrl;
  }

  async complete(actor: MyobActor, callback: URL, trace?: MyobCallbackTrace) {
    const { workspaceId } = this.settings;
    const parsed = trace
      ? await traced(trace, 'callback_identity_validation', () => parseMyobCallback(this.settings, callback))
      : parseMyobCallback(this.settings, callback);
    const { state, code, companyGuid } = parsed;
    const [stateDigest, digest] = await Promise.all([
      traced(trace, 'state_digest', () => sha256(state)),
      traced(trace, 'config_digest', () => configDigest(this.settings)),
    ]);
    const now = this.now();
    await traced(trace, 'session_consume', async () => {
      const result = await this.db.prepare(`UPDATE myob_oauth_sessions SET consumed_at=?
      WHERE workspace_id=? AND actor_user_id=? AND provider_subject_id=? AND state_digest=? AND config_digest=?
      AND consumed_at IS NULL AND expires_at>? AND ${adminMember}
      AND EXISTS (SELECT 1 FROM myob_company_owners WHERE company_guid=? AND owner_workspace_id=?)
      AND NOT EXISTS (SELECT 1 FROM myob_sandbox_connections
        WHERE company_guid=? AND status='REFRESHING' AND refresh_deadline>?)`)
      .bind(now, workspaceId, actor.userId, actor.providerSubjectId, stateDigest, digest, now,
        workspaceId, actor.userId, actor.providerSubjectId, companyGuid, workspaceId, companyGuid, now).run();
      if (result.meta.changes !== 1) throw new MyobError('AUTHORIZATION_REQUIRED');
    });
    let tokenExchangeStatus: number | undefined;
    let scopeDiagnostic: MyobScopeDiagnostic | undefined;
    const tokens = await traced(trace, 'token_exchange', () =>
      requestTokens(
        this.settings,
        { code },
        this.fetcher,
        now,
        status => { tokenExchangeStatus = status; },
        diag => { scopeDiagnostic = diag; },
      ),
    () => (tokenExchangeStatus === undefined && !scopeDiagnostic) ? undefined : {
      ...(tokenExchangeStatus !== undefined ? { upstreamStatus: tokenExchangeStatus } : {}),
      ...(scopeDiagnostic ? { scopeDiagnostic } : {}),
    });
    const verifier = new SandboxMyobTransport(this.settings, async () => tokens.accessToken, this.fetcher);
    await traced(trace, 'sandbox_access_validation', () => verifier.verifyCustomerAccess(workspaceId));
    const ciphertext = await traced(trace, 'token_encryption', () => this.vault.seal(workspaceId, companyGuid, tokens));
    await traced(trace, 'connection_persist', async () => {
      const [persisted] = await this.db.batch([this.db.prepare(`INSERT INTO myob_sandbox_connections
      (workspace_id,company_guid,token_ciphertext,expires_at,sales_scope,status,connected_at)
      SELECT ?,?,?,?,?,'CONNECTED',? WHERE ${adminMember} AND EXISTS (
        SELECT 1 FROM myob_oauth_sessions s WHERE s.workspace_id=? AND s.state_digest=? AND s.consumed_at=?)
      ON CONFLICT(workspace_id) DO UPDATE SET token_ciphertext=excluded.token_ciphertext,expires_at=excluded.expires_at,
        sales_scope=excluded.sales_scope,status='CONNECTED',connected_at=excluded.connected_at,refresh_claim=NULL,
        refresh_deadline=NULL,revision=myob_sandbox_connections.revision+1
      WHERE myob_sandbox_connections.company_guid=excluded.company_guid`)
      .bind(workspaceId, companyGuid, ciphertext, tokens.expiresAt, Number(this.settings.enableSalesScope), now,
        workspaceId, actor.userId, actor.providerSubjectId, workspaceId, stateDigest, now),
    this.db.prepare(`UPDATE myob_oauth_sessions SET finished_at=?
      WHERE workspace_id=? AND state_digest=? AND consumed_at=?
        AND EXISTS (SELECT 1 FROM myob_sandbox_connections WHERE company_guid=? AND workspace_id=? AND token_ciphertext=?)`)
      .bind(this.now(), workspaceId, stateDigest, now, companyGuid, workspaceId, ciphertext)]);
      if (persisted.meta.changes !== 1) throw new MyobError('AUTHORIZATION_REQUIRED');
    });
  }

  private async connection() {
    const company = assertSandboxSettings(this.settings);
    const row = await this.db.prepare(`SELECT company_guid, token_ciphertext,expires_at,sales_scope,status,refresh_deadline,revision
      FROM myob_sandbox_connections WHERE workspace_id=? AND company_guid=?`)
      .bind(this.settings.workspaceId, company).first<ConnectionRow>();
    return row;
  }

  async status() {
    const row = await this.connection();
    if (!row) return 'DISCONNECTED';
    if (row.sales_scope !== Number(this.settings.enableSalesScope)) return 'REAUTH_REQUIRED';
    if (row.status === 'REAUTH_REQUIRED' || row.status === 'REFRESHING' && Number(row.refresh_deadline) <= this.now()) {
      return 'REAUTH_REQUIRED';
    }
    return row.expires_at <= this.now() ? 'EXPIRED' : 'CONNECTED_SANDBOX';
  }

  async accessToken(): Promise<string> {
    const row = await this.connection();
    const { workspaceId } = this.settings;
    if (!row) {
      throw new MyobError('DISCONNECTED');
    }
    if (row.sales_scope !== Number(this.settings.enableSalesScope)) {
      throw new MyobError('AUTHORIZATION_REQUIRED');
    }
    if (!row.token_ciphertext) {
      throw new MyobError(row?.status === 'REAUTH_REQUIRED' ? 'AUTHORIZATION_REQUIRED' : 'DISCONNECTED');
    }
    if (row.status === 'REAUTH_REQUIRED') throw new MyobError('AUTHORIZATION_REQUIRED');
    const now = this.now();
    if (row.status === 'REFRESHING') {
      if ((row.refresh_deadline ?? 0) > now) throw new MyobError('REFRESH_IN_PROGRESS', 2);
      await this.db.prepare(`UPDATE myob_sandbox_connections SET status='REAUTH_REQUIRED',token_ciphertext=NULL,
        refresh_claim=NULL,refresh_deadline=NULL,revision=revision+1 WHERE workspace_id=? AND revision=? AND status='REFRESHING'`)
        .bind(workspaceId, row.revision).run();
      throw new MyobError('AUTHORIZATION_REQUIRED');
    }
    const tokens = await this.vault.open(workspaceId, row.company_guid, row.token_ciphertext)
      .catch(() => { throw new MyobError('AUTHORIZATION_REQUIRED'); });
    if (row.expires_at > now + 60_000 && tokens.expiresAt === row.expires_at) return tokens.accessToken;
    const claimNonce = crypto.randomUUID();
    const claim = await this.db.prepare(`UPDATE myob_sandbox_connections SET status='REFRESHING', refresh_claim=?,
      refresh_deadline=?,revision=revision+1 WHERE company_guid=? AND workspace_id=? AND revision=? AND status='CONNECTED'
      AND NOT EXISTS (SELECT 1 FROM myob_oauth_sessions
        WHERE workspace_id=? AND consumed_at>? AND finished_at IS NULL)`)
      .bind(claimNonce, now + 30_000, row.company_guid, workspaceId, row.revision, workspaceId, now - 30_000).run();
    if (claim.meta.changes !== 1) throw new MyobError('REFRESH_IN_PROGRESS', 2);
    try {
      const rotated = await requestTokens(this.settings, { refreshToken: tokens.refreshToken }, this.fetcher, now);
      const ciphertext = await this.vault.seal(workspaceId, row.company_guid, rotated);
      const saved = await this.db.prepare(`UPDATE myob_sandbox_connections SET token_ciphertext=?,expires_at=?,status='CONNECTED',
        refresh_claim=NULL,refresh_deadline=NULL,revision=revision+1 WHERE workspace_id=? AND refresh_claim=?`)
        .bind(ciphertext, rotated.expiresAt, workspaceId, claimNonce).run();
      if (saved.meta.changes !== 1) throw new MyobError('AUTHORIZATION_REQUIRED');
      return rotated.accessToken;
    } catch (error) {
      const rateLimited = error instanceof MyobError && error.code === 'RATE_LIMITED';
      // A timeout can conceal a successful rotation. Never reuse its old refresh token.
      await this.db.prepare(`UPDATE myob_sandbox_connections SET status=?,token_ciphertext=CASE WHEN ?=1 THEN token_ciphertext ELSE NULL END,
        refresh_claim=NULL,refresh_deadline=NULL,revision=revision+1 WHERE workspace_id=? AND refresh_claim=?`)
        .bind(rateLimited ? 'CONNECTED' : 'REAUTH_REQUIRED', Number(rateLimited), workspaceId, claimNonce).run();
      throw error;
    }
  }
}
