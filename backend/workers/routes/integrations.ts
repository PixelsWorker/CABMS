import type { Env } from '../../types.ts';
import { authorizeWorkspaceAccess, productionAuthenticationService, type AuthenticationService } from '../auth.ts';
import { generateStrongETag, parseIfMatchHeader } from '../http.ts';
import { accessDeniedResponse, authenticationRequiredResponse, preconditionFailedResponse,
  preconditionRequiredResponse, resourceNotFoundResponse, validationErrorResponse, internalErrorResponse } from '../problem.ts';
import { readIntegrationMappings, saveIntegrationMapping, hasIntegrationConnectionOwnerAuthority, hasIntegrationMappingOwnerAuthority, hasIntegrationMappingTargetAuthority, type IntegrationProvider, type MappingKind } from '../../modules/integrations/connectionManager.ts';
import { createIntegrationConnection, listIntegrationConnections, saveEncryptedCredential, getIntegrationConnectionStatus, disconnectIntegrationConnection, prepareIntegrationReconnect } from '../../modules/integrations/connectionManager.ts';
import { decryptCredential, encryptCredential, type CredentialEnvironment, type CredentialProvider, type CredentialPurpose } from '../../modules/integrations/credentialVault.ts';
import { approvedMembership } from '../privilegedApproval.ts';

export interface IntegrationRuntime {
  /** Test/owner supplied resolver only. Never read from request data. */
  resolveKey?: (keyId:string) => Promise<CryptoKey | null>;
  activeKeyId?: string;
  oauthAdapters?: Partial<Record<'google_calendar'|'gmail', OAuthAdapter>>;
}
export interface OAuthAdapter {
  provider:'google_calendar'|'gmail';
  /** Values are fixed by the server adapter, never accepted from HTTP input. */
  redirectUri:string;
  requiredScopes:readonly string[];
  configDigest:string;
  simulated:boolean;
  authorizationUrl(input:{state:string;codeChallenge:string;redirectUri:string;scopes:readonly string[]}):Promise<string>;
  exchange(input:{code:string;codeVerifier:string;redirectUri:string}):Promise<{accessToken:string;refreshToken?:string;scopes:readonly string[];providerAccountId?:string}>;
  refresh?(input:{refreshToken:string}):Promise<{accessToken:string;refreshToken?:string;scopes:readonly string[];providerAccountId?:string}>;
}

const toBase64Url=(bytes:Uint8Array)=>{
  let binary=''; for(const byte of bytes) binary+=String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'');
};
const sha256=async(value:string)=>toBase64Url(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(value))));
const envelopeKeyId=(value:string):string|null=>{try{const parsed=JSON.parse(value) as {kid?:unknown};return typeof parsed.kid==='string'?parsed.kid:null;}catch{return null;}};
const credentialEnvironment=(env:Env):CredentialEnvironment|null => (env.ENVIRONMENT==='test'||env.ENVIRONMENT==='development'||env.ENVIRONMENT==='staging'||env.ENVIRONMENT==='production'?env.ENVIRONMENT:null);
async function markProviderOperationUncertain(db:Env['DB'],connectionId:string,operationId:string,workspaceId:string,actorUserId:string,nowMs:number):Promise<void>{
  await db.batch([
    db.prepare(`UPDATE integration_connections SET state='REAUTH_REQUIRED',revision=revision+1,updated_at_ms=?,updated_by_user_id=? WHERE connection_id=? AND authorized_workspace_id=? AND state<>'DISCONNECTED' AND EXISTS(SELECT 1 FROM integration_provider_operation_claims WHERE connection_id=? AND operation_id=?)`).bind(nowMs,actorUserId,connectionId,workspaceId,connectionId,operationId),
    db.prepare(`INSERT INTO integration_provider_operation_events(event_id,connection_id,operation_id,operation_type,event_type,workspace_id,actor_user_id,occurred_at_ms) SELECT lower(hex(randomblob(16))),connection_id,operation_id,operation_type,'UNCERTAIN',workspace_id,actor_user_id,? FROM integration_provider_operation_claims WHERE connection_id=? AND operation_id=?`).bind(nowMs,connectionId,operationId),
  ]);
}

const providers = new Set<IntegrationProvider>(['google_calendar','gmail']);
const kinds = new Set<MappingKind>(['calendar_target','sender_identity']);
const validPair = (provider: IntegrationProvider, kind: MappingKind) =>
  (provider === 'google_calendar' && kind === 'calendar_target') || (provider === 'gmail' && kind === 'sender_identity');

/** Shared integration route; callers register exact /integrations paths in the Worker router. */
export async function handleIntegrations(
  request: Request, env: Env, workspaceId: string, operation: string[], requestId: string,
  authentication: AuthenticationService = productionAuthenticationService,
  runtime: IntegrationRuntime = {},
): Promise<Response> {
  const auth = await authentication.authenticateRequest(env.DB, request, env);
  if (!auth) return authenticationRequiredResponse('Valid staff authentication token is required', requestId);
  const membership = await authorizeWorkspaceAccess(env.DB, workspaceId, auth);
  if (!membership) return accessDeniedResponse('You do not have access to this workspace', requestId);
  if (membership.role !== 'super_admin') return accessDeniedResponse('Integration connection administration is restricted to Super Admin', requestId);

  if (operation[0]==='oauth' && operation.length===3 && operation[2]==='start' && request.method==='POST') {
    const environment=credentialEnvironment(env);
    if (!environment) return new Response(JSON.stringify({code:'INTEGRATION_OAUTH_UNAVAILABLE',request_id:requestId}),{status:503,headers:{'Content-Type':'application/json','Cache-Control':'no-store','X-Request-Id':requestId}});
    const provider=operation[1] as 'google_calendar'|'gmail';
    const adapter=runtime.oauthAdapters?.[provider];
    if (!adapter || adapter.provider!==provider || !runtime.resolveKey || !runtime.activeKeyId) return new Response(JSON.stringify({code:'INTEGRATION_OAUTH_UNAVAILABLE',request_id:requestId}),{status:503,headers:{'Content-Type':'application/json','Cache-Control':'no-store','X-Request-Id':requestId}});
    let body:unknown; try { body=await request.json(); } catch { body=null; }
    const connectionId=body && typeof body==='object' && !Array.isArray(body) ? (body as Record<string,unknown>).connection_id : undefined;
    if (typeof connectionId!=='string' || !connectionId) return validationErrorResponse('Connection id is required',[{pointer:'/connection_id',code:'INVALID_VALUE',message:'Connection id is required'}],requestId);
    const connection=await env.DB.prepare('SELECT provider,state,revision FROM integration_connections WHERE connection_id=? AND authorized_workspace_id=?').bind(connectionId,workspaceId).first<{provider:string;state:string;revision:number}>();
    if (!connection || connection.provider!==provider || connection.state==='DISCONNECTED') return resourceNotFoundResponse('Integration connection not found',requestId);
    let key:CryptoKey|null; try { key=await runtime.resolveKey(runtime.activeKeyId); } catch { key=null; }
    if (!key) return new Response(JSON.stringify({code:'INTEGRATION_OAUTH_UNAVAILABLE',request_id:requestId}),{status:503,headers:{'Content-Type':'application/json','Cache-Control':'no-store','X-Request-Id':requestId}});
    const state=toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
    const verifier=toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
    const codeChallenge=await sha256(verifier);
    const nowMs=Date.now(); const sessionId=crypto.randomUUID();
    const pkceEnvelope=await encryptCredential(verifier,key,runtime.activeKeyId,{environment,provider,connectionId:`${connectionId}:${sessionId}`,purpose:'oauth-pkce',version:1});
    let authorizationUrl:string;
    try { authorizationUrl=await adapter.authorizationUrl({state,codeChallenge,redirectUri:adapter.redirectUri,scopes:adapter.requiredScopes}); }
    catch { return new Response(JSON.stringify({code:'INTEGRATION_OAUTH_UNAVAILABLE',request_id:requestId}),{status:503,headers:{'Content-Type':'application/json','Cache-Control':'no-store','X-Request-Id':requestId}}); }
    let parsedUrl:URL; try { parsedUrl=new URL(authorizationUrl); } catch { return new Response(JSON.stringify({code:'INTEGRATION_OAUTH_UNAVAILABLE',request_id:requestId}),{status:503,headers:{'Content-Type':'application/json','Cache-Control':'no-store','X-Request-Id':requestId}}); }
    const requestedScopes=(parsedUrl.searchParams.get('scope')||'').split(/\s+/).filter(Boolean).sort();
    if (parsedUrl.protocol!=='https:' || parsedUrl.origin!=='https://accounts.google.com' || parsedUrl.pathname!=='/o/oauth2/v2/auth'
      || parsedUrl.searchParams.get('response_type')!=='code' || parsedUrl.searchParams.get('state')!==state
      || parsedUrl.searchParams.get('redirect_uri')!==adapter.redirectUri || parsedUrl.searchParams.get('code_challenge')!==codeChallenge
      || parsedUrl.searchParams.get('code_challenge_method')!=='S256'
      || JSON.stringify(requestedScopes)!==JSON.stringify([...adapter.requiredScopes].sort())) return new Response(JSON.stringify({code:'INTEGRATION_OAUTH_UNAVAILABLE',request_id:requestId}),{status:503,headers:{'Content-Type':'application/json','Cache-Control':'no-store','X-Request-Id':requestId}});
    const inserted=await env.DB.prepare(`INSERT INTO integration_oauth_sessions(session_id,workspace_id,connection_id,provider,actor_user_id,state_digest,config_digest,simulated,pkce_verifier_envelope,expires_at_ms,created_at_ms,connection_revision)
      SELECT ?,?,?,?,?,?,?,?,?,?,?,? WHERE EXISTS (SELECT 1 FROM integration_connections c WHERE c.connection_id=? AND c.authorized_workspace_id=? AND c.provider=? AND c.revision=? AND c.state<>'DISCONNECTED') AND EXISTS (SELECT 1 FROM workspace_memberships wm
      JOIN users u ON u.id=wm.user_id AND u.disabled=0 JOIN user_identity_mappings im ON im.user_id=u.id AND im.provider_id='firebase'
      WHERE wm.workspace_id=? AND wm.user_id=? AND im.provider_subject_id=? AND wm.role='super_admin' AND ${approvedMembership})`)
      .bind(sessionId,workspaceId,connectionId,provider,auth.userId,await sha256(state),adapter.configDigest,adapter.simulated?1:0,pkceEnvelope,nowMs+5*60_000,nowMs,connection.revision,connectionId,workspaceId,provider,connection.revision,workspaceId,auth.userId,auth.providerSubjectId).run();
    if(inserted.meta.changes!==1)return accessDeniedResponse('OAuth start is no longer authorized',requestId);
    return Response.json({authorization_url:authorizationUrl,expires_at_ms:nowMs+5*60_000,simulated:adapter.simulated},{status:201,headers:{'Cache-Control':'no-store','X-Request-Id':requestId}});
  }
  if (operation[0]==='oauth' && operation.length===3 && operation[2]==='callback' && request.method==='POST') {
    const environment=credentialEnvironment(env);
    if (!environment) return new Response(JSON.stringify({code:'INTEGRATION_OAUTH_UNAVAILABLE',request_id:requestId}),{status:503,headers:{'Content-Type':'application/json','Cache-Control':'no-store','X-Request-Id':requestId}});
    const provider=operation[1] as 'google_calendar'|'gmail'; const adapter=runtime.oauthAdapters?.[provider];
    if (!adapter || adapter.provider!==provider || !runtime.resolveKey || !runtime.activeKeyId) return new Response(JSON.stringify({code:'INTEGRATION_OAUTH_UNAVAILABLE',request_id:requestId}),{status:503,headers:{'Content-Type':'application/json','Cache-Control':'no-store','X-Request-Id':requestId}});
    let body:unknown; try { body=await request.json(); } catch { body=null; }
    const value=body && typeof body==='object' && !Array.isArray(body)?body as Record<string,unknown>:{};
    if (typeof value.state!=='string' || typeof value.code!=='string' || !value.state || !value.code) return validationErrorResponse('OAuth callback state and code are required',[{pointer:'/state',code:'INVALID_VALUE',message:'State and code are required'}],requestId);
    const digest=await sha256(value.state);
    const session=await env.DB.prepare(`SELECT session_id,connection_id,pkce_verifier_envelope,config_digest,expires_at_ms,claimed_at_ms,simulated,connection_revision
      FROM integration_oauth_sessions WHERE state_digest=? AND workspace_id=? AND provider=? AND actor_user_id=?`)
      .bind(digest,workspaceId,provider,auth.userId).first<{session_id:string;connection_id:string;pkce_verifier_envelope:string;config_digest:string;expires_at_ms:number;claimed_at_ms:number|null;simulated:number;connection_revision:number}>();
    const nowMs=Date.now();
    if (!session || session.claimed_at_ms!==null || session.expires_at_ms<=nowMs || session.config_digest!==adapter.configDigest || session.simulated!==(adapter.simulated?1:0)) return accessDeniedResponse('OAuth session is invalid, expired, already used, or adapter mode changed',requestId);
    const operationId=session.session_id;
    let claimSession:{session_id:string}|null;
    try{claimSession=await env.DB.prepare(`UPDATE integration_oauth_sessions SET claimed_at_ms=? WHERE session_id=? AND workspace_id=? AND connection_id=? AND provider=? AND actor_user_id=? AND state_digest=? AND config_digest=? AND claimed_at_ms IS NULL AND finished_at_ms IS NULL AND expires_at_ms>?
      AND EXISTS (SELECT 1 FROM integration_connections c WHERE c.connection_id=? AND c.authorized_workspace_id=? AND c.provider=? AND c.revision=? AND c.state<>'DISCONNECTED')
      AND EXISTS (SELECT 1 FROM workspace_memberships wm JOIN users u ON u.id=wm.user_id AND u.disabled=0 JOIN user_identity_mappings im ON im.user_id=u.id AND im.provider_id='firebase'
        WHERE wm.workspace_id=? AND wm.user_id=? AND im.provider_subject_id=? AND wm.role='super_admin' AND ${approvedMembership}) RETURNING session_id`)
      .bind(nowMs,session.session_id,workspaceId,session.connection_id,provider,auth.userId,digest,adapter.configDigest,nowMs,session.connection_id,workspaceId,provider,session.connection_revision,workspaceId,auth.userId,auth.providerSubjectId).first<{session_id:string}>();}
    catch{return accessDeniedResponse('OAuth session or connection operation is already claimed',requestId);}
    if (!claimSession) return accessDeniedResponse('OAuth session or connection operation is already claimed',requestId);
    const pkceKeyId=envelopeKeyId(session.pkce_verifier_envelope);
    let key:CryptoKey|null; try { key=pkceKeyId?await runtime.resolveKey(pkceKeyId):null; } catch { key=null; }
    if (!key) {await markProviderOperationUncertain(env.DB,session.connection_id,operationId,workspaceId,auth.userId,Date.now());return new Response(JSON.stringify({code:'INTEGRATION_OAUTH_UNAVAILABLE',request_id:requestId}),{status:503,headers:{'Content-Type':'application/json','Cache-Control':'no-store','X-Request-Id':requestId}});}
    let verifier:string; try { verifier=await decryptCredential(session.pkce_verifier_envelope,key,pkceKeyId!,{environment,provider,connectionId:`${session.connection_id}:${session.session_id}`,purpose:'oauth-pkce',version:1}); }
    catch { await markProviderOperationUncertain(env.DB,session.connection_id,operationId,workspaceId,auth.userId,Date.now());return accessDeniedResponse('OAuth session cannot be verified',requestId); }
    let tokens:{accessToken:string;refreshToken?:string;scopes:readonly string[];providerAccountId?:string};
    // A timeout is ambiguous: the provider may still finish remotely. Keep the
    // connection unavailable and require a later, freshly authorized exchange;
    // this local audit does not claim that the provider stopped processing.
    try { tokens=await adapter.exchange({code:value.code,codeVerifier:verifier,redirectUri:adapter.redirectUri}); }
    catch { await markProviderOperationUncertain(env.DB,session.connection_id,operationId,workspaceId,auth.userId,Date.now()); return new Response(JSON.stringify({code:'OAUTH_EXCHANGE_FAILED',request_id:requestId}),{status:502,headers:{'Content-Type':'application/json','Cache-Control':'no-store','X-Request-Id':requestId}}); }
    if (typeof tokens.accessToken!=='string' || !tokens.accessToken.trim() || typeof tokens.providerAccountId!=='string' || !tokens.providerAccountId.trim()
      || !Array.isArray(tokens.scopes) || tokens.scopes.some(scope=>typeof scope!=='string')
      || new Set(tokens.scopes).size!==tokens.scopes.length
      || JSON.stringify([...tokens.scopes].sort())!==JSON.stringify([...adapter.requiredScopes].sort())) {
      await markProviderOperationUncertain(env.DB,session.connection_id,operationId,workspaceId,auth.userId,Date.now());
      return new Response(JSON.stringify({code:'OAUTH_SCOPE_OR_IDENTITY_INVALID',request_id:requestId}),{status:403,headers:{'Content-Type':'application/json','Cache-Control':'no-store','X-Request-Id':requestId}});
    }
    const boundAccount=await env.DB.prepare(`SELECT provider_account_id,state FROM integration_connections
      WHERE connection_id=? AND provider=? AND state<>'DISCONNECTED'`).bind(session.connection_id,provider).first<{provider_account_id:string|null;state:string}>();
    if (!boundAccount || (boundAccount.provider_account_id!==null && boundAccount.provider_account_id!==tokens.providerAccountId)) {
      await markProviderOperationUncertain(env.DB,session.connection_id,operationId,workspaceId,auth.userId,Date.now());
      return new Response(JSON.stringify({code:'OAUTH_ACCOUNT_MISMATCH',request_id:requestId}),{status:403,headers:{'Content-Type':'application/json','Cache-Control':'no-store','X-Request-Id':requestId}});
    }
    // Stub adapters may exercise the callback protocol, but must never replace
    // a real credential envelope or imply provider verification.
    if (adapter.simulated) {
      const finished=await env.DB.prepare(`UPDATE integration_oauth_sessions SET finished_at_ms=?
        WHERE session_id=? AND workspace_id=? AND connection_id=? AND provider=? AND actor_user_id=?
          AND claimed_at_ms IS NOT NULL AND finished_at_ms IS NULL AND expires_at_ms>?
          AND EXISTS (SELECT 1 FROM integration_connections c WHERE c.connection_id=? AND c.authorized_workspace_id=? AND c.provider=? AND c.revision=? AND c.state<>'DISCONNECTED')
          AND EXISTS (SELECT 1 FROM workspace_memberships wm JOIN users u ON u.id=wm.user_id AND u.disabled=0 JOIN user_identity_mappings im ON im.user_id=u.id AND im.provider_id='firebase'
            WHERE wm.workspace_id=? AND wm.user_id=? AND im.provider_subject_id=? AND wm.role='super_admin' AND ${approvedMembership})`)
        .bind(Date.now(),session.session_id,workspaceId,session.connection_id,provider,auth.userId,Date.now(),session.connection_id,workspaceId,provider,session.connection_revision,workspaceId,auth.userId,auth.providerSubjectId).run();
      if (finished.meta.changes<1) {await markProviderOperationUncertain(env.DB,session.connection_id,operationId,workspaceId,auth.userId,Date.now()); return new Response(JSON.stringify({code:'OAUTH_COMPLETION_UNCERTAIN',request_id:requestId}),{status:409,headers:{'Content-Type':'application/json','Cache-Control':'no-store','X-Request-Id':requestId}});}
      return Response.json({connection_id:session.connection_id,state:boundAccount.state,verification:'SIMULATED_NOT_CONNECTED',simulated:true},
        {headers:{'Cache-Control':'no-store','X-Request-Id':requestId}});
    }
    // The write below is a CAS, so a concurrent callback cannot replace a newer token.
    let refreshToken=tokens.refreshToken;
    const prior=await env.DB.prepare(`SELECT envelope,key_id,revision FROM integration_credentials WHERE connection_id=? AND purpose='oauth-token'`).bind(session.connection_id).first<{envelope:string;key_id:string;revision:number}>();
    const priorRevision=prior?.revision??0;
    // A callback must supply a new nonempty refresh token. Reusing an old one
    // after an uncertain exchange could replay a token rotated by the provider.
    if(typeof refreshToken!=='string'||!refreshToken.trim()){await markProviderOperationUncertain(env.DB,session.connection_id,operationId,workspaceId,auth.userId,Date.now());return new Response(JSON.stringify({code:'OAUTH_REFRESH_TOKEN_REQUIRED',request_id:requestId}),{status:403,headers:{'Content-Type':'application/json','Cache-Control':'no-store','X-Request-Id':requestId}});}
    let activeKey:CryptoKey|null; try { activeKey=await runtime.resolveKey(runtime.activeKeyId); } catch { activeKey=null; }
    if(!activeKey){await markProviderOperationUncertain(env.DB,session.connection_id,operationId,workspaceId,auth.userId,Date.now());return new Response(JSON.stringify({code:'INTEGRATION_OAUTH_UNAVAILABLE',request_id:requestId}),{status:503,headers:{'Content-Type':'application/json','Cache-Control':'no-store','X-Request-Id':requestId}});}
    let encrypted:string;
    try { encrypted=await encryptCredential(JSON.stringify({access_token:tokens.accessToken,refresh_token:refreshToken??null,scopes:tokens.scopes,provider_account_id:tokens.providerAccountId??null}),activeKey,runtime.activeKeyId,{environment,provider,connectionId:session.connection_id,purpose:'oauth-token',version:1}); }
    catch { await markProviderOperationUncertain(env.DB,session.connection_id,operationId,workspaceId,auth.userId,Date.now());return new Response(JSON.stringify({code:'INTEGRATION_OAUTH_UNAVAILABLE',request_id:requestId}),{status:503,headers:{'Content-Type':'application/json','Cache-Control':'no-store','X-Request-Id':requestId}}); }
    const completionNowMs=Date.now();
    const credentialStatement=env.DB.prepare(`INSERT INTO integration_credentials(connection_id,purpose,revision,key_id,envelope,request_id,created_at_ms,updated_at_ms,updated_by_user_id)
      SELECT ?, 'oauth-token',?, ?,?,?,?,?,? WHERE EXISTS (SELECT 1 FROM integration_oauth_sessions s WHERE s.session_id=? AND s.claimed_at_ms IS NOT NULL AND s.finished_at_ms IS NULL AND s.expires_at_ms>? AND s.actor_user_id=? AND s.workspace_id=?)
        AND EXISTS (SELECT 1 FROM integration_connections c WHERE c.connection_id=? AND c.provider=? AND c.revision=? AND c.state<>'DISCONNECTED'
          AND (c.provider_account_id IS NULL OR c.provider_account_id=?))
        AND ((?=0 AND NOT EXISTS (SELECT 1 FROM integration_credentials old WHERE old.connection_id=? AND old.purpose='oauth-token'))
          OR EXISTS (SELECT 1 FROM integration_credentials old WHERE old.connection_id=? AND old.purpose='oauth-token' AND old.revision=?))
        AND EXISTS (SELECT 1 FROM workspace_memberships wm JOIN users u ON u.id=wm.user_id AND u.disabled=0 JOIN user_identity_mappings im ON im.user_id=u.id AND im.provider_id='firebase'
          WHERE wm.workspace_id=? AND wm.user_id=? AND im.provider_subject_id=? AND wm.role='super_admin' AND ${approvedMembership})
      ON CONFLICT(connection_id,purpose) DO UPDATE SET revision=excluded.revision,key_id=excluded.key_id,envelope=excluded.envelope,request_id=excluded.request_id,updated_at_ms=excluded.updated_at_ms,updated_by_user_id=excluded.updated_by_user_id
      WHERE integration_credentials.revision=?`)
      .bind(session.connection_id,priorRevision+1,runtime.activeKeyId,encrypted,session.session_id,completionNowMs,completionNowMs,auth.userId,session.session_id,completionNowMs,auth.userId,workspaceId,
        session.connection_id,provider,session.connection_revision,tokens.providerAccountId,
        priorRevision,session.connection_id,session.connection_id,priorRevision,
        workspaceId,auth.userId,auth.providerSubjectId,priorRevision);
    const linkedStatement=env.DB.prepare(`UPDATE integration_connections SET provider_account_id=?,state='ACTIVE',revision=revision+1,updated_at_ms=?,updated_by_user_id=?
      WHERE connection_id=? AND provider=? AND revision=? AND state<>'DISCONNECTED' AND (provider_account_id IS NULL OR provider_account_id=?)
        AND EXISTS (SELECT 1 FROM integration_credentials cr WHERE cr.connection_id=? AND cr.purpose='oauth-token' AND cr.request_id=?)
        AND EXISTS (SELECT 1 FROM integration_oauth_sessions s WHERE s.session_id=? AND s.claimed_at_ms IS NOT NULL AND s.finished_at_ms IS NULL AND s.expires_at_ms>?)
        AND EXISTS (SELECT 1 FROM workspace_memberships wm JOIN users u ON u.id=wm.user_id AND u.disabled=0 JOIN user_identity_mappings im ON im.user_id=u.id AND im.provider_id='firebase'
          WHERE wm.workspace_id=? AND wm.user_id=? AND im.provider_subject_id=? AND wm.role='super_admin' AND ${approvedMembership})`)
      .bind(tokens.providerAccountId,completionNowMs,auth.userId,session.connection_id,provider,session.connection_revision,tokens.providerAccountId,session.connection_id,session.session_id,session.session_id,completionNowMs,workspaceId,auth.userId,auth.providerSubjectId);
    const finishedStatement=env.DB.prepare(`UPDATE integration_oauth_sessions SET finished_at_ms=?
      WHERE session_id=? AND workspace_id=? AND connection_id=? AND provider=? AND actor_user_id=?
        AND claimed_at_ms IS NOT NULL AND finished_at_ms IS NULL AND expires_at_ms>?
        AND EXISTS (SELECT 1 FROM workspace_memberships wm JOIN users u ON u.id=wm.user_id AND u.disabled=0 JOIN user_identity_mappings im ON im.user_id=u.id AND im.provider_id='firebase'
          WHERE wm.workspace_id=? AND wm.user_id=? AND im.provider_subject_id=? AND wm.role='super_admin' AND ${approvedMembership})`)
      .bind(completionNowMs,session.session_id,workspaceId,session.connection_id,provider,auth.userId,completionNowMs,workspaceId,auth.userId,auth.providerSubjectId);
    // Credential CAS, account link, then session finish. The database trigger
    // makes finish an SQL assertion for real sessions; do not infer atomicity
    // from D1 batch result counts alone.
    let completion:Awaited<ReturnType<typeof env.DB.batch>>;
    try { completion=await env.DB.batch([credentialStatement,linkedStatement,finishedStatement]); }
    catch { await markProviderOperationUncertain(env.DB,session.connection_id,operationId,workspaceId,auth.userId,Date.now()); return new Response(JSON.stringify({code:'OAUTH_COMPLETION_UNCERTAIN',request_id:requestId}),{status:409,headers:{'Content-Type':'application/json','Cache-Control':'no-store','X-Request-Id':requestId}}); }
    if (completion.some(result=>result.meta.changes<1)) { await markProviderOperationUncertain(env.DB,session.connection_id,operationId,workspaceId,auth.userId,Date.now()); return new Response(JSON.stringify({code:'OAUTH_COMPLETION_UNCERTAIN',request_id:requestId}),{status:409,headers:{'Content-Type':'application/json','Cache-Control':'no-store','X-Request-Id':requestId}}); }
    return Response.json({connection_id:session.connection_id,state:'ACTIVE',verification:'PROVIDER_SCOPE_VERIFIED'},{headers:{'Cache-Control':'no-store','X-Request-Id':requestId}});
  }

  if (request.method === 'GET' && operation.length === 1 && operation[0] === 'connections') {
    return Response.json({connections:await listIntegrationConnections(env.DB,{workspaceId,actorUserId:auth.userId,actorSubjectId:auth.providerSubjectId})}, {headers:{'Cache-Control':'private, no-store','X-Request-Id':requestId}});
  }
  if (operation[0]==='connections' && operation.length===3 && operation[2]==='status' && request.method==='GET') {
    const status=await getIntegrationConnectionStatus(env.DB,operation[1],workspaceId);
    if(!status)return resourceNotFoundResponse('Integration connection not found',requestId);
    // A claim can outlive a crashed worker. It is not reported as complete;
    // recovery requires operator-confirmed resolution of the provider outcome.
    return Response.json({connection_id:status.connection_id,provider:status.provider,state:status.state,revision:status.revision,updated_at_ms:status.updated_at_ms,
      provider_operation_status:status.provider_operation_status,provider_operation_id:status.provider_operation_id,
      provider_operation_claimed_at_ms:status.provider_operation_claimed_at_ms,verification:'NOT_EXPOSED'},
      {headers:{'Cache-Control':'private, no-store','X-Request-Id':requestId}});
  }
  if (operation[0]==='connections' && operation.length===3 && operation[2]==='recover' && request.method==='POST') {
    let body:unknown;try{body=await request.json();}catch{body=null;}
    const value=!!body&&typeof body==='object'&&!Array.isArray(body)?body as Record<string,unknown>:{};
    if(value.provider_may_still_be_processing!==true || typeof value.operation_id!=='string' || !value.operation_id
      || !Number.isSafeInteger(value.claimed_at_ms) || (value.claimed_at_ms as number)<0)
      return validationErrorResponse('Exact operation generation and risk acknowledgement are required.',[
        {pointer:'/provider_may_still_be_processing',code:'ACKNOWLEDGEMENT_REQUIRED',message:'Set true only after accepting the risk and requiring fresh provider authorization.'},
        {pointer:'/operation_id',code:'INVALID_VALUE',message:'Use the operation id observed in the current connection status.'},
        {pointer:'/claimed_at_ms',code:'INVALID_VALUE',message:'Use the claim time observed with that operation id.'}],requestId);
    // The durable event trigger changes the connection to REAUTH_REQUIRED and
    // removes the lease atomically. It records acknowledgement, not provider
    // termination. Never release a claim based on elapsed time or worker loss.
    const acknowledgedAtMs=Date.now();
    const acknowledgementId=crypto.randomUUID();
    try {
      await env.DB.prepare(`INSERT INTO integration_provider_operation_events
        (event_id,connection_id,operation_id,operation_type,event_type,workspace_id,actor_user_id,occurred_at_ms)
        SELECT ?,p.connection_id,p.operation_id,p.operation_type,'RECOVERY_ACKNOWLEDGED',p.workspace_id,?,?
        FROM integration_provider_operation_claims p JOIN integration_connections c ON c.connection_id=p.connection_id
        WHERE p.connection_id=? AND p.workspace_id=? AND p.operation_id=? AND p.claimed_at_ms=?
          AND c.authorized_workspace_id=? AND c.state<>'DISCONNECTED'
          AND EXISTS(SELECT 1 FROM workspace_memberships wm JOIN users u ON u.id=wm.user_id AND u.disabled=0
            JOIN user_identity_mappings im ON im.user_id=u.id AND im.provider_id='firebase'
            WHERE wm.workspace_id=? AND wm.user_id=? AND im.provider_subject_id=? AND wm.role='super_admin' AND ${approvedMembership})`)
        .bind(acknowledgementId,auth.userId,acknowledgedAtMs,operation[1],workspaceId,value.operation_id,value.claimed_at_ms,workspaceId,workspaceId,auth.userId,auth.providerSubjectId).run();
    } catch {
      // D1 can reject after the storage boundary has committed. Do not claim
      // rollback or invite replay; force the caller to reload current status.
      return new Response(JSON.stringify({code:'OAUTH_RECOVERY_OUTCOME_UNKNOWN',request_id:requestId}),{status:503,headers:{'Content-Type':'application/json','Cache-Control':'no-store','X-Request-Id':requestId}});
    }
    // SQLite trigger work can replace D1's reported `changes` count with the
    // AFTER trigger's DELETE count. The event is the durable receipt: its
    // existence proves the exact claim passed the INSERT SELECT guards and
    // the atomic trigger retired it. Do not turn a committed acknowledgement
    // into a false conflict (or infer success from a stale pre-read).
    let receipt:{acknowledged:number}|null;
    try {
      receipt=await env.DB.prepare(`SELECT 1 AS acknowledged FROM integration_provider_operation_events
        WHERE event_id=? AND connection_id=? AND operation_id=? AND event_type='RECOVERY_ACKNOWLEDGED'
          AND workspace_id=? AND actor_user_id=? AND occurred_at_ms=? LIMIT 1`)
        .bind(acknowledgementId,operation[1],value.operation_id,workspaceId,auth.userId,acknowledgedAtMs)
        .first<{acknowledged:number}>();
    } catch {
      return new Response(JSON.stringify({code:'OAUTH_RECOVERY_OUTCOME_UNKNOWN',request_id:requestId}),{status:503,headers:{'Content-Type':'application/json','Cache-Control':'no-store','X-Request-Id':requestId}});
    }
    if(!receipt)return new Response(JSON.stringify({code:'OAUTH_RECOVERY_CONFLICT',request_id:requestId}),{status:409,headers:{'Content-Type':'application/json','Cache-Control':'no-store','X-Request-Id':requestId}});
    return Response.json({connection_id:operation[1],recovery_acknowledgement:{event_id:acknowledgementId,operation_id:value.operation_id,
      claimed_at_ms:value.claimed_at_ms,outcome:'ACKNOWLEDGED'},provider_may_still_be_processing:true},
      {headers:{'Cache-Control':'no-store','X-Request-Id':requestId}});
  }
  if (operation[0]==='connections' && operation.length===3 && operation[2]==='refresh' && request.method==='POST') {
    const connectionId=operation[1];
    const conn=await env.DB.prepare(`SELECT provider,state,provider_account_id,revision FROM integration_connections WHERE connection_id=? AND authorized_workspace_id=?`)
      .bind(connectionId,workspaceId).first<{provider:'google_calendar'|'gmail';state:string;provider_account_id:string|null;revision:number}>();
    if(!conn||conn.state==='DISCONNECTED')return resourceNotFoundResponse('Integration connection not found',requestId);
    if(conn.state!=='ACTIVE')return new Response(JSON.stringify({code:'OAUTH_REFRESH_CONFLICT',request_id:requestId}),{status:409,headers:{'Content-Type':'application/json','Cache-Control':'no-store','X-Request-Id':requestId}});
    const adapter=runtime.oauthAdapters?.[conn.provider];
    if(!adapter||adapter.provider!==conn.provider||adapter.simulated||!adapter.refresh||!runtime.resolveKey||!runtime.activeKeyId)
      return new Response(JSON.stringify({code:'INTEGRATION_REFRESH_UNAVAILABLE',request_id:requestId}),{status:503,headers:{'Content-Type':'application/json','Cache-Control':'no-store','X-Request-Id':requestId}});
    const prior=await env.DB.prepare(`SELECT envelope,key_id,revision FROM integration_credentials WHERE connection_id=? AND purpose='oauth-token'`).bind(connectionId).first<{envelope:string;key_id:string;revision:number}>();
    if(!prior)return new Response(JSON.stringify({code:'OAUTH_REFRESH_TOKEN_REQUIRED',request_id:requestId}),{status:409,headers:{'Content-Type':'application/json','Cache-Control':'no-store','X-Request-Id':requestId}});
    const envName=credentialEnvironment(env);let oldKey:CryptoKey|null=null;let nextKey:CryptoKey|null=null;
    try{oldKey=await runtime.resolveKey(prior.key_id);nextKey=await runtime.resolveKey(runtime.activeKeyId);}catch{}
    if(!envName||!oldKey||!nextKey)return new Response(JSON.stringify({code:'INTEGRATION_REFRESH_UNAVAILABLE',request_id:requestId}),{status:503,headers:{'Content-Type':'application/json','Cache-Control':'no-store','X-Request-Id':requestId}});
    let token:{refresh_token?:unknown;provider_account_id?:unknown};
    try{token=JSON.parse(await decryptCredential(prior.envelope,oldKey,prior.key_id,{environment:envName,provider:conn.provider,connectionId,purpose:'oauth-token',version:1}));}catch{return accessDeniedResponse('Stored credential cannot be verified',requestId);}
    if(typeof token.refresh_token!=='string'||!token.refresh_token)return new Response(JSON.stringify({code:'OAUTH_REFRESH_TOKEN_REQUIRED',request_id:requestId}),{status:409,headers:{'Content-Type':'application/json','Cache-Control':'no-store','X-Request-Id':requestId}});
    const guard=`EXISTS (SELECT 1 FROM workspace_memberships wm JOIN users u ON u.id=wm.user_id AND u.disabled=0 JOIN user_identity_mappings im ON im.user_id=u.id AND im.provider_id='firebase' WHERE wm.workspace_id=? AND wm.user_id=? AND im.provider_subject_id=? AND wm.role='super_admin' AND ${approvedMembership})`;
    const leaseAt=Date.now();
    const operationId=crypto.randomUUID();
    try{await env.DB.prepare(`INSERT INTO integration_provider_operation_claims(connection_id,operation_id,operation_type,workspace_id,actor_user_id,actor_subject_id,connection_revision,claimed_at_ms) VALUES(? ,?,'OAUTH_REFRESH',?,?,?,?,?)`)
      .bind(connectionId,operationId,workspaceId,auth.userId,auth.providerSubjectId,conn.revision+1,leaseAt).run();}
    catch{return new Response(JSON.stringify({code:'OAUTH_REFRESH_CONFLICT',request_id:requestId}),{status:409,headers:{'Content-Type':'application/json','Cache-Control':'no-store','X-Request-Id':requestId}});}
    let refreshed;try{refreshed=await adapter.refresh({refreshToken:token.refresh_token});}catch{await markProviderOperationUncertain(env.DB,connectionId,operationId,workspaceId,auth.userId,Date.now());return new Response(JSON.stringify({code:'OAUTH_REFRESH_FAILED',request_id:requestId}),{status:502,headers:{'Content-Type':'application/json','Cache-Control':'no-store','X-Request-Id':requestId}});}
    if(typeof refreshed.accessToken!=='string'||!refreshed.accessToken.trim()||typeof refreshed.providerAccountId!=='string'||!refreshed.providerAccountId.trim()||!Array.isArray(refreshed.scopes)||refreshed.scopes.some(scope=>typeof scope!=='string')||JSON.stringify([...refreshed.scopes].sort())!==JSON.stringify([...adapter.requiredScopes].sort())||refreshed.providerAccountId!==conn.provider_account_id
      ||(refreshed.refreshToken!==undefined&&(typeof refreshed.refreshToken!=='string'||!refreshed.refreshToken.trim()))){await markProviderOperationUncertain(env.DB,connectionId,operationId,workspaceId,auth.userId,Date.now());
      return new Response(JSON.stringify({code:'OAUTH_SCOPE_OR_IDENTITY_INVALID',request_id:requestId}),{status:403,headers:{'Content-Type':'application/json','Cache-Control':'no-store','X-Request-Id':requestId}});
    }
    const refreshToken=refreshed.refreshToken??token.refresh_token;const now=Date.now();
    let envelope:string;try{envelope=await encryptCredential(JSON.stringify({access_token:refreshed.accessToken,refresh_token:refreshToken,scopes:refreshed.scopes,provider_account_id:refreshed.providerAccountId}),nextKey,runtime.activeKeyId,{environment:envName,provider:conn.provider,connectionId,purpose:'oauth-token',version:1});}
    catch{await markProviderOperationUncertain(env.DB,connectionId,operationId,workspaceId,auth.userId,Date.now());return new Response(JSON.stringify({code:'OAUTH_REFRESH_CONFLICT',request_id:requestId}),{status:409,headers:{'Content-Type':'application/json','Cache-Control':'no-store','X-Request-Id':requestId}});}
    const rotate=env.DB.prepare(`UPDATE integration_credentials SET revision=revision+1,key_id=?,envelope=?,request_id=?,updated_at_ms=?,updated_by_user_id=? WHERE connection_id=? AND purpose='oauth-token' AND revision=? AND ${guard}
      AND EXISTS(SELECT 1 FROM integration_connections c WHERE c.connection_id=? AND c.authorized_workspace_id=? AND c.state='REAUTH_REQUIRED' AND c.revision=?)
      AND EXISTS(SELECT 1 FROM integration_provider_operation_claims p WHERE p.connection_id=? AND p.operation_id=? AND p.operation_type='OAUTH_REFRESH')`)
      .bind(runtime.activeKeyId,envelope,requestId,now,auth.userId,connectionId,prior.revision,workspaceId,auth.userId,auth.providerSubjectId,connectionId,workspaceId,conn.revision+1,connectionId,operationId);
    const activate=env.DB.prepare(`UPDATE integration_connections SET state='ACTIVE',revision=revision+1,updated_at_ms=?,updated_by_user_id=?
      WHERE connection_id=? AND authorized_workspace_id=? AND state='REAUTH_REQUIRED' AND revision=? AND provider_account_id=? AND ${guard}
        AND EXISTS(SELECT 1 FROM integration_provider_operation_claims p WHERE p.connection_id=? AND p.operation_id=? AND p.operation_type='OAUTH_REFRESH')
        AND EXISTS(SELECT 1 FROM integration_credentials cr WHERE cr.connection_id=? AND cr.purpose='oauth-token' AND cr.revision=? AND cr.request_id=?)`)
      .bind(now,auth.userId,connectionId,workspaceId,conn.revision+1,refreshed.providerAccountId,workspaceId,auth.userId,auth.providerSubjectId,connectionId,operationId,connectionId,prior.revision+1,requestId);
    // D1 batches commit when a guarded UPDATE affects zero rows. Force an SQL
    // constraint failure inside the same batch unless the exact rotation and
    // activation both completed and the success trigger released this claim.
    // The sentinel event type is deliberately prohibited by the table CHECK.
    const assertCompletion=env.DB.prepare(`INSERT INTO integration_provider_operation_events(event_id,connection_id,operation_id,operation_type,event_type,workspace_id,actor_user_id,occurred_at_ms)
      SELECT lower(hex(randomblob(16))),?,?,'OAUTH_REFRESH','REFRESH_COMPLETION_ASSERTION_FAILED',?,?,?
      WHERE NOT EXISTS (SELECT 1 FROM integration_connections c JOIN integration_credentials cr ON cr.connection_id=c.connection_id AND cr.purpose='oauth-token'
        WHERE c.connection_id=? AND c.authorized_workspace_id=? AND c.state='ACTIVE' AND c.revision=? AND c.provider_account_id=?
          AND cr.revision=? AND cr.request_id=? AND NOT EXISTS (SELECT 1 FROM integration_provider_operation_claims p WHERE p.connection_id=c.connection_id AND p.operation_id=?))`)
      .bind(connectionId,operationId,workspaceId,auth.userId,now,connectionId,workspaceId,conn.revision+2,refreshed.providerAccountId,prior.revision+1,requestId,operationId);
    let completed:Awaited<ReturnType<typeof env.DB.batch>>;try{completed=await env.DB.batch([rotate,activate,assertCompletion]);}catch{await markProviderOperationUncertain(env.DB,connectionId,operationId,workspaceId,auth.userId,Date.now());return new Response(JSON.stringify({code:'OAUTH_REFRESH_CONFLICT',request_id:requestId}),{status:409,headers:{'Content-Type':'application/json','Cache-Control':'no-store','X-Request-Id':requestId}});}
    if(completed.slice(0,2).some(result=>result.meta.changes<1)){await markProviderOperationUncertain(env.DB,connectionId,operationId,workspaceId,auth.userId,Date.now());return new Response(JSON.stringify({code:'OAUTH_REFRESH_CONFLICT',request_id:requestId}),{status:409,headers:{'Content-Type':'application/json','Cache-Control':'no-store','X-Request-Id':requestId}});}
    return Response.json({connection_id:connectionId,state:'ACTIVE',verification:'PROVIDER_SCOPE_VERIFIED'},{headers:{'Cache-Control':'no-store','X-Request-Id':requestId}});
  }
  if (operation[0]==='connections' && operation.length===3 && operation[2]==='disconnect' && request.method==='POST') {
    const changed=await disconnectIntegrationConnection(env.DB,{connectionId:operation[1],workspaceId,actorUserId:auth.userId,actorSubjectId:auth.providerSubjectId,nowMs:Date.now()});
    if(!changed)return resourceNotFoundResponse('Integration connection not found or already disconnected',requestId);
    return Response.json({connection_id:operation[1],state:'DISCONNECTED',verification:'LOCAL_DISCONNECT_ONLY',provider_revocation:'NOT_ATTEMPTED'},
      {headers:{'Cache-Control':'no-store','X-Request-Id':requestId}});
  }
  if (operation[0]==='connections' && operation.length===3 && operation[2]==='reconnect' && request.method==='POST') {
    const conn=await env.DB.prepare(`SELECT provider FROM integration_connections WHERE connection_id=? AND authorized_workspace_id=? AND state='DISCONNECTED'`).bind(operation[1],workspaceId).first<{provider:'google_calendar'|'gmail'}>();
    if(!conn)return resourceNotFoundResponse('Disconnected integration connection not found',requestId);
    const existing=await env.DB.prepare(`SELECT 1 AS found FROM integration_credentials WHERE connection_id=? AND purpose='oauth-token'`).bind(operation[1]).first<{found:number}>();
    let retiredEnvelope:string|undefined;
    if(existing){const envName=credentialEnvironment(env);if(!envName||!runtime.resolveKey||!runtime.activeKeyId)return new Response(JSON.stringify({code:'INTEGRATION_OAUTH_UNAVAILABLE',request_id:requestId}),{status:503,headers:{'Content-Type':'application/json','Cache-Control':'no-store','X-Request-Id':requestId}});
      let key:CryptoKey|null;try{key=await runtime.resolveKey(runtime.activeKeyId);}catch{key=null;}if(!key)return new Response(JSON.stringify({code:'INTEGRATION_OAUTH_UNAVAILABLE',request_id:requestId}),{status:503,headers:{'Content-Type':'application/json','Cache-Control':'no-store','X-Request-Id':requestId}});
      try{retiredEnvelope=await encryptCredential(JSON.stringify({retired:true}),key,runtime.activeKeyId,{environment:envName,provider:conn.provider,connectionId:operation[1],purpose:'oauth-token',version:1});}catch{return new Response(JSON.stringify({code:'INTEGRATION_OAUTH_UNAVAILABLE',request_id:requestId}),{status:503,headers:{'Content-Type':'application/json','Cache-Control':'no-store','X-Request-Id':requestId}});}}
    const changed=await prepareIntegrationReconnect(env.DB,{connectionId:operation[1],workspaceId,actorUserId:auth.userId,actorSubjectId:auth.providerSubjectId,nowMs:Date.now(),keyId:existing?runtime.activeKeyId:undefined,retiredEnvelope,requestId});
    if(!changed)return resourceNotFoundResponse('Disconnected integration connection not found',requestId);
    return Response.json({connection_id:operation[1],state:'REAUTH_REQUIRED',next:'Start a new OAuth authorization'},
      {headers:{'Cache-Control':'no-store','X-Request-Id':requestId}});
  }
  if (request.method === 'POST' && operation.length === 1 && operation[0] === 'connections') {
    let body:unknown; try { body=await request.json(); } catch { body=null; }
    if (!body || typeof body!=='object' || Array.isArray(body)) return validationErrorResponse('Connection body must be an object',[{pointer:'/',code:'INVALID_TYPE',message:'Expected JSON object'}],requestId);
    const value=body as Record<string,unknown>;
    const provider=value.provider;
    if (provider!=='google_calendar' && provider!=='gmail' && provider!=='smtp') return validationErrorResponse('Provider is invalid',[{pointer:'/provider',code:'INVALID_VALUE',message:'Unsupported provider'}],requestId);
    if (value.display_label!==undefined && value.display_label!==null && (typeof value.display_label!=='string' || value.display_label.length>160)) return validationErrorResponse('Display label is invalid',[{pointer:'/display_label',code:'INVALID_VALUE',message:'Label must be null or at most 160 characters'}],requestId);
    const connectionId=crypto.randomUUID();
    const created=await createIntegrationConnection(env.DB,{connectionId,provider,label:typeof value.display_label==='string'?value.display_label.trim()||null:null,workspaceId,actorUserId:auth.userId,actorSubjectId:auth.providerSubjectId,nowMs:Date.now()});
    if (!created) return accessDeniedResponse('Current Super Admin authority changed',requestId);
    return Response.json({connection_id:connectionId,provider,state:'REAUTH_REQUIRED',revision:1}, {status:201,headers:{'Cache-Control':'no-store','X-Request-Id':requestId}});
  }
  if (request.method === 'PUT' && operation.length === 4 && operation[0] === 'connections' && operation[2] === 'credentials') {
    const connectionId=operation[1];
    const purpose=operation[3] as Exclude<CredentialPurpose,'oauth-pkce'>;
    if (!['oauth-token','api-key','refresh-token'].includes(purpose)) return resourceNotFoundResponse('Credential endpoint not found',requestId);
    // OAuth token envelopes are only written by the verified callback's
    // transactional completion. A caller-supplied envelope is never a grant.
    if (purpose==='oauth-token') return accessDeniedResponse('OAuth tokens can only be written by a validated callback',requestId);
    if (!runtime.resolveKey || !runtime.activeKeyId) return new Response(JSON.stringify({code:'INTEGRATION_CREDENTIAL_VAULT_UNAVAILABLE',request_id:requestId}),{status:503,headers:{'Content-Type':'application/json','Cache-Control':'no-store','X-Request-Id':requestId}});
    const match=parseIfMatchHeader(request.headers.get('If-Match'));
    if (!match.isPresent) return preconditionRequiredResponse('Exact If-Match version is required',requestId);
    if (match.isMalformed || match.isWeak || match.isWildcard || match.strongVersions.length!==1) return validationErrorResponse('If-Match must contain one strong version tag',[{pointer:'/headers/if-match',code:'INVALID_ETAG',message:'Use one strong version tag'}],requestId);
    let body:unknown; try { body=await request.json(); } catch { body=null; }
    if (!body || typeof body!=='object' || Array.isArray(body) || typeof (body as Record<string,unknown>).credential!=='string') return validationErrorResponse('Credential body is invalid',[{pointer:'/credential',code:'INVALID_TYPE',message:'Credential must be a string'}],requestId);
    const plaintext=(body as {credential:string}).credential;
    let conn=await env.DB.prepare('SELECT provider FROM integration_connections WHERE connection_id=? AND authorized_workspace_id=? AND state<>\'DISCONNECTED\'').bind(connectionId,workspaceId).first<{provider:CredentialProvider}>();
    if (!conn) return resourceNotFoundResponse('Integration connection not found',requestId);
    let key:CryptoKey|null;
    try { key=await runtime.resolveKey(runtime.activeKeyId); } catch { key=null; }
    if (!key) return new Response(JSON.stringify({code:'INTEGRATION_CREDENTIAL_VAULT_UNAVAILABLE',request_id:requestId}),{status:503,headers:{'Content-Type':'application/json','Cache-Control':'no-store','X-Request-Id':requestId}});
    const environment=credentialEnvironment(env);
    if (!['test','development','staging','production'].includes(env.ENVIRONMENT ?? '') || !runtime.resolveKey || !runtime.activeKeyId) return new Response(JSON.stringify({code:'INTEGRATION_CREDENTIAL_VAULT_UNAVAILABLE',request_id:requestId}),{status:503,headers:{'Content-Type':'application/json','Cache-Control':'no-store','X-Request-Id':requestId}});
    const nowMs=Date.now();
    let envelope:string;
    try { envelope=await encryptCredential(plaintext,key,runtime.activeKeyId,{environment:environment as CredentialEnvironment,provider:conn.provider,connectionId,purpose,version:1}); }
    catch { return validationErrorResponse('Credential could not be encrypted',[{pointer:'/credential',code:'INVALID_VALUE',message:'Credential is invalid'}],requestId); }
    const saved=await saveEncryptedCredential(env.DB,{connectionId,provider:conn.provider as 'google_calendar'|'gmail'|'smtp',purpose,revision:match.strongVersions[0]+1,keyId:runtime.activeKeyId,envelope,requestId,actorUserId:auth.userId,actorSubjectId:auth.providerSubjectId,workspaceId,nowMs});
    if (!saved) return preconditionFailedResponse('Credential version or current Super Admin authority changed',requestId);
    return new Response(null,{status:204,headers:{'Cache-Control':'no-store','ETag':generateStrongETag(match.strongVersions[0]+1),'X-Request-Id':requestId}});
  }

  if (request.method === 'GET' && operation.length === 0) {
    const actor={workspaceId,actorUserId:auth.userId,actorSubjectId:auth.providerSubjectId};
    const snapshot=await readIntegrationMappings(env.DB,actor);
    return Response.json({ mappings:snapshot.mappings, provider_status: 'NOT_VERIFIED', mapping_status:snapshot.authorityAvailable?'AVAILABLE':'UNAVAILABLE_OWNER_AUTHORITY' }, {
      headers: { 'Cache-Control':'private, no-store', 'X-Request-Id': requestId },
    });
  }
  if (operation[0] !== 'mappings' || operation.length !== 3 || request.method !== 'PUT') {
    return resourceNotFoundResponse('Integration endpoint not found', requestId);
  }
  const provider = operation[1] as IntegrationProvider;
  const kind = operation[2] as MappingKind;
  if (!providers.has(provider) || !kinds.has(kind) || !validPair(provider, kind)) {
    return resourceNotFoundResponse('Integration mapping endpoint not found', requestId);
  }
  const match = parseIfMatchHeader(request.headers.get('If-Match'));
  if (!match.isPresent) return preconditionRequiredResponse('Exact If-Match version is required', requestId);
  if (match.isMalformed || match.isWeak || match.isWildcard || match.strongVersions.length !== 1) {
    return validationErrorResponse('If-Match must contain one strong version tag', [{pointer:'/headers/if-match',code:'INVALID_ETAG',message:'Use one strong version tag'}], requestId);
  }
  let body: unknown;
  try { body = await request.json(); } catch { body = null; }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return validationErrorResponse('Mapping body must be an object', [{pointer:'/',code:'INVALID_TYPE',message:'Expected JSON object'}],requestId);
  }
  const value = body as Record<string, unknown>;
  const errors: Array<{pointer:string;code:string;message:string}> = [];
  if (typeof value.provider_resource_id !== 'string' || !value.provider_resource_id.trim() || value.provider_resource_id.trim().length > 512)
    errors.push({pointer:'/provider_resource_id',code:'INVALID_VALUE',message:'A resource identifier up to 512 characters is required'});
  if (value.display_label !== undefined && value.display_label !== null && (typeof value.display_label !== 'string' || value.display_label.length > 160))
    errors.push({pointer:'/display_label',code:'INVALID_VALUE',message:'Display label must be null or at most 160 characters'});
  if (typeof value.connection_id !== 'string' || !value.connection_id.trim() || value.connection_id.length > 128)
    errors.push({pointer:'/connection_id',code:'INVALID_VALUE',message:'An authorized connection id is required'});
  if (typeof value.enabled !== 'boolean') errors.push({pointer:'/enabled',code:'INVALID_TYPE',message:'Enabled must be boolean'});
  if (errors.length) return validationErrorResponse('Integration mapping is invalid',errors,requestId);

  const connectionId=(value.connection_id as string).trim();
  const authorityInput={workspaceId,provider,kind,actorUserId:auth.userId,actorSubjectId:auth.providerSubjectId};
  if (!await hasIntegrationMappingTargetAuthority(env.DB,{workspaceId,actorUserId:auth.userId,actorSubjectId:auth.providerSubjectId})
    || !await hasIntegrationConnectionOwnerAuthority(env.DB,{connectionId,actorUserId:auth.userId,actorSubjectId:auth.providerSubjectId})
    || !await hasIntegrationMappingOwnerAuthority(env.DB,authorityInput)) {
    return accessDeniedResponse('Mapping unavailable — owner-business authorization required.',requestId);
  }

  const saved = await saveIntegrationMapping(env.DB, {
    workspaceId, actorUserId:auth.userId, actorSubjectId:auth.providerSubjectId, provider, kind,
    resourceId:(value.provider_resource_id as string).trim(),
    label:typeof value.display_label === 'string' ? value.display_label.trim() || null : null,
    connectionId, enabled:value.enabled as boolean,
    expectedVersion:match.strongVersions[0], nowMs:Date.now(),
  });
  if (!saved) {
    if (!await hasIntegrationMappingTargetAuthority(env.DB,{workspaceId,actorUserId:auth.userId,actorSubjectId:auth.providerSubjectId})
      || !await hasIntegrationConnectionOwnerAuthority(env.DB,{connectionId,actorUserId:auth.userId,actorSubjectId:auth.providerSubjectId})
      || !await hasIntegrationMappingOwnerAuthority(env.DB,authorityInput))
      return accessDeniedResponse('Mapping unavailable — owner-business authorization required.',requestId);
    return preconditionFailedResponse('Mapping version or current Super Admin authority changed',requestId);
  }
  return new Response(null,{status:204,headers:{'Cache-Control':'no-store','ETag':generateStrongETag(match.strongVersions[0]+1),'X-Request-Id':requestId}});
}
