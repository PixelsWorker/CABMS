/**
 * CABMS Modular Cloudflare Worker Entrypoint
 *
 * Exposes canonical API v1 routes:
 * - /api/v1/auth/me
 * - /api/v1/workspaces
 * - /api/v1/workspaces/:workspaceId/settings
 * - /api/v1/workspaces/:workspaceId/legal-details
 */

import { Env } from './types.ts';
import {
  handleGetWorkspaceSettings,
  handlePatchWorkspaceSettings,
  handleGetLegalDetails,
  handlePatchLegalDetails,
} from './workers/routes/settings.ts';
import { productionAuthenticationService, AuthenticationUnavailable, type AuthenticationService } from './workers/auth.ts';
import {
  resourceNotFoundResponse,
  authenticationRequiredResponse,
  internalErrorResponse,
  createProblemResponse,
} from './workers/problem.ts';
import { StructuredLogger } from './workers/logger.ts';
import { approvedMembership } from './workers/privilegedApproval.ts';
import { handleDemoJourney, handleDemoJob } from './workers/routes/demoJourney.ts';
import { handleDemoAppointments } from './workers/routes/demoAppointments.ts';
import { handleJobTypesRoute, handleTemplatesRoute } from './workers/routes/templatesAndContent.ts';
import { handleFormDefinitions } from './workers/routes/formDefinitions.ts';
import {handleCalendarConfig,handleVisits} from './workers/routes/visits.ts';
import { handleIntegrations } from './workers/routes/integrations.ts';
import type { IntegrationRuntime } from './workers/routes/integrations.ts';
import { createProductionIntegrationRuntime } from './modules/integrations/googleOAuthAdapters.ts';
import { assignStaffRole } from './workers/routes/staffRoles.ts';
import { handleSignComplete } from './workers/routes/signComplete.ts';
import { handleComplianceSigningSessions } from './workers/routes/complianceSigningSessions.ts';
import { handleFormOperation } from './workers/routes/formOperation.ts';
import { handleEvidence } from './workers/routes/evidence.ts';
import { handleComplianceJobs, handleJobBillingCustomer } from './workers/routes/complianceJobs.ts';
import { handleJobOperationalData } from './workers/routes/jobOperationalData.ts';
import { handleDocumentTypes } from './workers/routes/documentTypes.ts';
import { handleSyntheticDocumentPreviews } from './workers/routes/syntheticDocumentPreviews.ts';
import { handleCustomerDocumentDelivery } from './workers/routes/customerDocumentDelivery.ts';
import { handleSettingsProviders } from './workers/routes/settingsProviders.ts';
import { dispatchCalendarOutbox } from './modules/calendar/sync.ts';
import { handleCommunications } from './workers/routes/communications.ts';
import { handleCustomers } from './workers/routes/customers.ts';
import {
  createWorkspaceMyobConnection,
} from './modules/accounting/myob/routes.ts';
import { handleQuotations, handlePublicQuotationToken } from './workers/routes/quotations.ts';
import { handleEnquiries, handlePublicEnquiryIntake } from './workers/routes/enquiries.ts';
import { sendEmail, type EmailEnv } from './services/emailService.ts';
import { cleanStagedEvidence } from './modules/compliance/stagedEvidenceCleanup.ts';
import { routeAccounting } from './modules/accounting/routeAccounting.ts';
import { handleWorkspaceUserManagement, requestWorkspaceAccess } from './workers/routes/userManagement.ts';
import { dispatchDueQuotationFollowUps } from './modules/accounting/quotationFollowUpScheduler.ts';

export function createWorker(
  authentication: AuthenticationService = productionAuthenticationService,
  communicationClock = Date.now,
  myobConnectionFactory: typeof createWorkspaceMyobConnection = createWorkspaceMyobConnection,
  accountingRouter: typeof routeAccounting = routeAccounting,
  quotationFollowUpDispatcher: typeof dispatchDueQuotationFollowUps = dispatchDueQuotationFollowUps,
  integrationRuntime: IntegrationRuntime | ((env: Env) => IntegrationRuntime) = createProductionIntegrationRuntime,
) {
  return {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const pathname = url.pathname;
    const method = request.method;

    // Generate or retain correlation request ID
    // Correlation is server-owned; caller strings cannot inject values into logs/audit.
    const requestId = `req_${crypto.randomUUID()}`;
    authentication.setRequestDiagnostics?.(request, requestId);
    const logger = new StructuredLogger(requestId);
    const addCors = (response: Response, scope: Env = env) =>
      applyCors(response, scope, request.headers.get('Origin'));

    // Handle CORS preflight in development / test
    if (method === 'OPTIONS') {
      if (env.ENVIRONMENT === 'production') {
        return new Response(null, { status: 405 });
      }
      const preflight = applyCors(new Response(null, {
        status: 204,
        headers: {
          'Access-Control-Allow-Methods': 'GET, POST, PATCH, PUT, DELETE, OPTIONS',
          'Access-Control-Allow-Headers': 'Authorization, Content-Type, If-Match, Idempotency-Key, X-Answer-Version, X-File-Name, X-Request-Id, X-CABMS-Signing-Session',
          'Access-Control-Expose-Headers': 'ETag, X-Request-Id, X-Preview-Status',
        },
      }), env, request.headers.get('Origin'));
      if (env.ENVIRONMENT === 'development' && !preflight.headers.has('Access-Control-Allow-Origin')) {
        return new Response(null, { status: 403, headers: preflight.headers });
      }
      return preflight;
    }

    try {
      if (pathname === '/api/v1/access-requests' && method === 'POST') {
        return addCors(await requestWorkspaceAccess(request, env, authentication, requestId), env);
      }
      const userManagementMatch = /^\/api\/v1\/workspaces\/([\w-]+)\/user-management(?:\/(pending|audit|requests\/([\w-]+)|members\/([\w-]+)|technician-profiles\/([\w-]+)))?$/.exec(pathname);
      if (userManagementMatch) {
        const [, workspaceId, section, requestIdOrMember, memberId, technicianProfileUserId] = userManagementMatch;
        const action = !section ? 'list' : section === 'pending' ? 'pending' : section === 'audit' ? 'audit' : section.startsWith('requests/') ? 'review' : section.startsWith('technician-profiles/') ? 'technician-profile' : 'membership-event';
        return addCors(await handleWorkspaceUserManagement(
          request, env, authentication, workspaceId, action, requestId,
          section === 'requests/' + requestIdOrMember ? requestIdOrMember : section?.startsWith('technician-profiles/') ? technicianProfileUserId : memberId,
        ), env);
      }
      // 1. GET /api/v1/auth/me (returns current user & memberships)
      if (pathname === '/api/v1/auth/me' && method === 'GET') {
        const auth = await authentication.authenticateRequest(env.DB, request, env, { requestId, route: 'auth/me' });
        if (!auth) {
          return addCors(authenticationRequiredResponse('Valid staff authentication token is required', requestId), env);
        }

        // Fetch memberships
        const mems = await env.DB.prepare(
          `SELECT wm.workspace_id, wm.role, w.name, w.slug
           FROM workspace_memberships wm
           JOIN workspaces w ON wm.workspace_id = w.id
           JOIN users u ON u.id = wm.user_id AND u.disabled = 0
           JOIN user_identity_mappings im ON im.user_id = u.id AND im.provider_id = 'firebase'
           WHERE wm.user_id = ? AND im.provider_subject_id = ? AND ${approvedMembership}`
        ).bind(auth.userId, auth.providerSubjectId).all<{ workspace_id: string; role: string; name: string; slug: string }>();

        return addCors(
          new Response(
            JSON.stringify({
              user: {
                id: auth.userId,
                email: auth.email,
                display_name: auth.displayName,
              },
              memberships: mems.results,
            }),
            {
              status: 200,
              headers: {
                'Content-Type': 'application/json',
                'X-Request-Id': requestId,
              },
            }
          ), env
        );
      }

      // 2. GET /api/v1/workspaces (returns accessible workspaces)
      if (pathname === '/api/v1/workspaces' && method === 'GET') {
        const auth = await authentication.authenticateRequest(env.DB, request, env);
        if (!auth) {
          return addCors(authenticationRequiredResponse('Valid staff authentication token is required', requestId), env);
        }

        const res = await env.DB.prepare(
          `SELECT w.id, w.name, w.slug, wm.role
           FROM workspaces w
           JOIN workspace_memberships wm ON w.id = wm.workspace_id
           JOIN users u ON u.id = wm.user_id AND u.disabled = 0
           JOIN user_identity_mappings im ON im.user_id = u.id AND im.provider_id = 'firebase'
           WHERE wm.user_id = ? AND im.provider_subject_id = ? AND ${approvedMembership}`
        ).bind(auth.userId, auth.providerSubjectId).all<{ id: string; name: string; slug: string; role: string }>();

        return addCors(
          new Response(JSON.stringify(res.results), {
            status: 200,
            headers: {
              'Content-Type': 'application/json',
              'X-Request-Id': requestId,
            },
          }), env
        );
      }

      const staffRole = /^\/api\/v1\/workspaces\/([^/]+)\/staff\/([^/]+)\/role$/.exec(pathname);
      if (staffRole && method === 'PATCH') {
        return addCors(await assignStaffRole(request, env, authentication, staffRole[1], staffRole[2], requestId), env);
      }

      // 3. /api/v1/workspaces/:workspaceId/settings
      const settingsMatch = /^\/api\/v1\/workspaces\/([^/]+)\/settings$/.exec(pathname);
      if (settingsMatch) {
        const workspaceId = settingsMatch[1];
        let resp: Response;
        if (method === 'GET') {
          resp = await handleGetWorkspaceSettings(request, env.DB, workspaceId, requestId, env, authentication);
        } else if (method === 'PATCH') {
          resp = await handlePatchWorkspaceSettings(request, env.DB, workspaceId, requestId, env, authentication);
        } else {
          return addCors(new Response('Method Not Allowed', { status: 405 }), env);
        }
        return addCors(resp, env);
      }

      // 4. /api/v1/workspaces/:workspaceId/legal-details
      const legalMatch = /^\/api\/v1\/workspaces\/([^/]+)\/legal-details$/.exec(pathname);
      if (legalMatch) {
        const workspaceId = legalMatch[1];
        let resp: Response;
        if (method === 'GET') {
          resp = await handleGetLegalDetails(request, env.DB, workspaceId, requestId, env, authentication);
        } else if (method === 'PATCH') {
          resp = await handlePatchLegalDetails(request, env.DB, workspaceId, requestId, env, authentication);
        } else {
          return addCors(new Response('Method Not Allowed', { status: 405 }), env);
        }
        return addCors(resp, env);
      }

      const accounting = accountingRouter(request, pathname, env, requestId, authentication, myobConnectionFactory);
      if (accounting) return addCors(await accounting, env);
      const billingCustomer = /^\/api\/v1\/workspaces\/([\w-]+)\/compliance-jobs\/([\w-]+)\/billing-customer$/.exec(pathname);
      if (billingCustomer) return addCors(await handleJobBillingCustomer(request, env, billingCustomer[1], billingCustomer[2], requestId, authentication), env);

      const signingSession = /^\/api\/v1\/workspaces\/([\w-]+)\/compliance-jobs\/([\w-]+)\/signing-sessions(?:\/(revoke))?$/.exec(pathname);
      if (signingSession) return addCors(await handleComplianceSigningSessions(request, env, signingSession[1], signingSession[2], requestId, authentication, communicationClock), env);

      const formOperation = /^\/api\/v1\/workspaces\/([\w-]+)\/compliance-jobs\/([\w-]+)\/forms\/([^/]+)\/(answer-receipt|withdrawal-request|withdrawal-decision|finding|finding-resolution)$/.exec(pathname);
      if (formOperation) return addCors(await handleFormOperation(request,env,authentication,requestId,formOperation),env);
      const signComplete = /^\/api\/v1\/workspaces\/([\w-]+)\/compliance-jobs\/([\w-]+)\/(?:(?:forms\/([^/]+)\/sign)|complete)$/.exec(pathname);
      if (signComplete) return addCors(await handleSignComplete(request,env,authentication,requestId,signComplete,communicationClock),env);
      const evidenceMatch = /^\/api\/v1\/workspaces\/([\w-]+)\/compliance-jobs\/([\w-]+)\/forms\/([^/]+)\/evidence(?:\/([a-f0-9-]{36}|[a-f0-9]{64})(?:\/(finalize|content|carry-forward))?)?$/.exec(pathname);
      if (evidenceMatch) return addCors(await handleEvidence(request,env,authentication,requestId,evidenceMatch),env);
      if(pathname==='/api/v1/compliance-jobs')return addCors(await handleComplianceJobs(request,env,undefined,undefined,requestId,authentication,communicationClock),env);
      const complianceMatch = /^\/api\/v1\/workspaces\/([A-Za-z0-9_-]+)\/compliance-jobs(?:\/([A-Za-z0-9_-]+))?$/.exec(pathname);
      if (complianceMatch) return addCors(await handleComplianceJobs(request, env, complianceMatch[1], complianceMatch[2], requestId, authentication, communicationClock), env);

      const visitsMatch=/^\/api\/v1\/workspaces\/([\w-]+)\/visits$/.exec(pathname);
      if(visitsMatch)return addCors(await handleVisits(request,env,visitsMatch[1],requestId,authentication,communicationClock),env);

      const integrationsMatch = /^\/api\/v1\/workspaces\/([\w-]+)\/integrations(?:\/(.*))?$/.exec(pathname);
      if (integrationsMatch) return addCors(await handleIntegrations(request, env, integrationsMatch[1],
        integrationsMatch[2] ? integrationsMatch[2].split('/') : [], requestId, authentication,
        typeof integrationRuntime === 'function' ? integrationRuntime(env) : integrationRuntime), env);

      const calendarConfigMatch=/^\/api\/v1\/workspaces\/([\w-]+)\/calendar-config$/.exec(pathname);
      if(calendarConfigMatch)return addCors(await handleCalendarConfig(request,env,calendarConfigMatch[1],requestId,authentication),env);

      const appointmentMatch = /^\/api\/v1\/workspaces\/([^/]+)\/demo-appointments(?:\/([^/]+))?$/.exec(pathname);
      if (appointmentMatch) return addCors(await handleDemoAppointments(request, env, appointmentMatch[1], appointmentMatch[2], requestId, authentication), env);

      const jobMatch = /^\/api\/v1\/workspaces\/([^/]+)\/jobs\/([^/]+)(?:\/steps\/([^/]+))?$/.exec(pathname);
      if (jobMatch) {
        let jobId: string, stepId: string | undefined;
        try { jobId = decodeURIComponent(jobMatch[2]); stepId = jobMatch[3] ? decodeURIComponent(jobMatch[3]) : undefined; }
        catch (error) { if (error instanceof URIError) return addCors(createProblemResponse(400, 'VALIDATION_FAILED', 'validation-failed', 'Bad Request', 'Invalid path encoding', requestId), env); throw error; }
        return addCors(await handleDemoJob(request, env, jobMatch[1], jobId, stepId, requestId, authentication), env);
      }

      const journeyMatch = /^\/api\/v1\/workspaces\/([^/]+)\/(enquiries|jobs)(?:\/([^/]+)\/conversion)?$/.exec(pathname);
      if (journeyMatch && !(journeyMatch[2] === 'jobs' && journeyMatch[3])) {
        return addCors(await handleDemoJourney(request, env, journeyMatch[1], journeyMatch[2], journeyMatch[3], requestId, authentication), env);
      }

      const formsMatch = /^\/api\/v1\/workspaces\/([^/]+)\/form-definitions(?:\/([^/]+)(?:\/(revisions)(?:\/([^/]+)(?:\/(review|approve|signer-grants)(?:\/([^/]+))?)?)?)?)?$/.exec(pathname);
      if (formsMatch) return addCors(await handleFormDefinitions(request, env, formsMatch[1], formsMatch[2], formsMatch[4], formsMatch[3] && !formsMatch[4] ? 'new-revision' : formsMatch[5], requestId, authentication, formsMatch[6]), env);

      const documentTypesMatch = /^\/api\/v1\/workspaces\/([^/]+)\/document-types(?:\/([^/]+)(?:\/(review|publish))?)?$/.exec(pathname);
      if (documentTypesMatch) return addCors(await handleDocumentTypes(request,env,documentTypesMatch[1],documentTypesMatch[2],documentTypesMatch[3],requestId,authentication),env);

      const syntheticPreviewsMatch = /^\/api\/v1\/workspaces\/([^/]+)\/documents\/previews(?:\/([^/]+)(?:\/([^/]+))?)?$/.exec(pathname);
      if (syntheticPreviewsMatch) {
        const isOptionsAction = syntheticPreviewsMatch[2] === 'options' && !syntheticPreviewsMatch[3];
        return addCors(await handleSyntheticDocumentPreviews(
          request,
          env,
          syntheticPreviewsMatch[1],
          isOptionsAction ? undefined : syntheticPreviewsMatch[2],
          isOptionsAction ? 'options' : syntheticPreviewsMatch[3],
          requestId,
          authentication,
        ), env);
      }

      // Job Types & Compliance Policies
      const jobTypesMatch = /^\/api\/v1\/workspaces\/([^/]+)\/job-types(?:\/([^/]+)(?:\/(policies)(?:\/([^/]+)(?:\/(review|approve))?)?)?)?$/.exec(pathname);
      if (jobTypesMatch) {
        return addCors(await handleJobTypesRoute(request, env, jobTypesMatch[1], jobTypesMatch[2], jobTypesMatch[3], jobTypesMatch[4], jobTypesMatch[5], requestId, authentication), env);
      }

      // Document Templates & Revisions
      const templatesMatch = /^\/api\/v1\/workspaces\/([^/]+)\/templates(?:\/([^/]+)(?:\/(revisions|preview)(?:\/([^/]+)(?:\/(review|approve))?)?)?)?$/.exec(pathname);
      if (templatesMatch) {
        return addCors(await handleTemplatesRoute(request, env, templatesMatch[1], templatesMatch[2], templatesMatch[3], templatesMatch[4], templatesMatch[5], requestId, authentication), env);
      }

      // Provider & System Settings
      const providerSettingsMatch = /^\/api\/v1\/workspaces\/([^/]+)\/provider-settings(?:\/(test|audit))?$/.exec(pathname);
      if (providerSettingsMatch) {
        return addCors(await handleSettingsProviders(request, env, providerSettingsMatch[1], providerSettingsMatch[2], requestId, authentication), env);
      }

      // Customer document delivery is currently a development-only, mock-transport workflow.
      const customerDocumentDeliveryMatch = /^\/api\/v1\/workspaces\/([^/]+)\/customer-document-delivery$/.exec(pathname);
      if (customerDocumentDeliveryMatch) {
        return addCors(await handleCustomerDocumentDelivery(request, env, customerDocumentDeliveryMatch[1], requestId, authentication), env);
      }

      // Communications & Shared Email Service
      const commsMatch = /^\/api\/v1\/workspaces\/([^/]+)\/communications(.*)$/.exec(pathname);
      if (commsMatch) {
        return addCors(await handleCommunications(request, env, commsMatch[1], commsMatch[2] || '', requestId, authentication, communicationClock), env);
      }

      // Customers (MYOB Sandbox)
      const customersMatch = /^\/api\/v1\/workspaces\/([^/]+)\/customers(?:\/([^/]+))?(?:\/(check-duplicate|retry-sync|reconcile|investigations))?$/.exec(pathname);
      if (customersMatch) {
        const custId = customersMatch[2] === 'check-duplicate' ? undefined : customersMatch[2];
        const custAction = customersMatch[2] === 'check-duplicate' ? 'check-duplicate' : customersMatch[3];
        return addCors(await handleCustomers(request, env, customersMatch[1], custId, custAction, requestId, authentication), env);
      }

      // Quotations & Public Quotation Token
      const publicQuoteMatch = /^\/api\/v1\/public\/quotations\/([^/]+)(?:\/(accept|refuse))?$/.exec(pathname);
      if (publicQuoteMatch) {
        const pubAction = publicQuoteMatch[2] === 'accept' || publicQuoteMatch[2] === 'refuse' ? publicQuoteMatch[2] : undefined;
        return addCors(await handlePublicQuotationToken(request, env, publicQuoteMatch[1], pubAction, requestId), env);
      }
      const quotesMatch = /^\/api\/v1\/workspaces\/([^/]+)\/quotations(?:\/([^/]+)(?:\/(send|resend|recover-link|dispatch-recovery|reconcile-dispatch|accept|refuse|revoke|revise|create-job|follow-ups\/(?:dispatch|reconcile)))?)?$/.exec(pathname);
      if (quotesMatch) {
        return addCors(await handleQuotations(request, env, quotesMatch[1], quotesMatch[2], quotesMatch[3], requestId, authentication, {
          fencedDispatcher: true,
          emailDispatcher: async req => {
            const res = await sendEmail(env.DB, env as unknown as EmailEnv, {
              workspaceId: req.workspaceId,
              category: 'QUOTE',
              toEmail: req.to,
              subject: req.subject,
              bodyText: req.textBody,
              bodyHtml: req.htmlBody ?? null,
              requestId,
              beforeProviderDispatch: req.beginDispatch,
            });
            const quoteDispatchStatus =
              res.delivery.status === 'FAILED'
                ? (res.is_synthetic ? 'FAILED' : 'UNCERTAIN')
                : res.delivery.status === 'UNCERTAIN'
                  ? 'UNCERTAIN'
                  : res.is_synthetic
                    ? 'SANDBOX_LOGGED'
                    : res.delivery.status === 'QUEUED'
                      ? 'QUEUED'
                      : 'SENT';
            return {
              deliveryId: res.delivery.id,
              status: quoteDispatchStatus,
              transport: res.transport_mode,
            };
          },
        }), env);
      }

      // Website Enquiries (Public Intake & Authenticated Management)
      const operationalData = /^\/api\/v1\/workspaces\/([^/]+)\/primary-workspaces\/([^/]+)\/compliance-jobs\/([^/]+)\/operational(?:\/(detail|notes|archive))?$/.exec(pathname);
      if (operationalData) {
        return addCors(await handleJobOperationalData(request,env,operationalData[1],operationalData[2],operationalData[3],
          operationalData[4],operationalData[5],operationalData[6],requestId,authentication),env);
      }

      // Website Enquiries (Public Intake & Authenticated Management)
      if (pathname === '/api/v1/public/enquiries') {
        return addCors(await handlePublicEnquiryIntake(request, env, requestId), env);
      }
      const websiteEnquiriesMatch = /^\/api\/v1\/workspaces\/([^/]+)\/website-enquiries(?:\/([^/]+)(?:\/(convert|dismiss|check-acknowledgement|archive|restore|lifecycle-audit))?)?$/.exec(pathname);
      if (websiteEnquiriesMatch) {
        return addCors(await handleEnquiries(request, env, websiteEnquiriesMatch[1], websiteEnquiriesMatch[2], websiteEnquiriesMatch[3], requestId, authentication), env);
      }

      // Unknown API route
      if (pathname.startsWith('/api/')) {
        return addCors(resourceNotFoundResponse(`Route '${pathname}' not found`, requestId), env);
      }

      // Serve static frontend assets from Vite build output if configured
      if (/^\/(?:stage|private)\//.test(pathname)) {
        return addCors(resourceNotFoundResponse('Resource unavailable', requestId), env);
      }
      if (env.ASSETS) {
        return env.ASSETS.fetch(request);
      }

      return new Response('Not Found', { status: 404 });
    } catch (err) {
      if (err instanceof AuthenticationUnavailable) return addCors(createProblemResponse(503, 'SERVICE_UNAVAILABLE', 'service-unavailable', 'Service Unavailable', 'Identity verification is temporarily unavailable. Retry later.', requestId), env);
      logger.error('WORKER_UNHANDLED_EXCEPTION', 'Unhandled exception in Worker fetch', {
        error: err instanceof Error ? err : new Error(String(err)),
      });
      return addCors(internalErrorResponse('Unexpected server error', requestId), env);
    }
  },
  async scheduled(_controller:{scheduledTime:number;cron:string},env:Env,context:{waitUntil(promise:Promise<unknown>):void}):Promise<void> {
    const store=env.PRIVATE_EVIDENCE;
    if(store?.list) context.waitUntil(cleanStagedEvidence(env.DB,store as NonNullable<typeof store> & {list:NonNullable<typeof store.list>}).catch(error=>{
      // Keep the scheduled invocation retryable. Do not log object keys or user data.
      console.error('STAGED_EVIDENCE_CLEANUP_FAILED',error instanceof Error?error.message:'unknown');
    }));
    if(env.CALENDAR_SYNC_ENABLED==='true' && env.GOOGLE_CALENDAR_LIVE_ENABLED==='true' && env.GOOGLE_CALENDAR_WRITES_ENABLED==='true') {
      context.waitUntil(dispatchCalendarOutbox(env).catch(error=>{
        console.error('CALENDAR_SYNC_DISPATCH_FAILED',error instanceof Error?error.message:'unknown');
      }));
    }
    if(env.QUOTE_FOLLOWUP_AUTOMATION_ENABLED==='true' && env.EMAIL_SANDBOX_ONLY==='true') {
      context.waitUntil(quotationFollowUpDispatcher(env).catch(error=>{
        console.error('QUOTE_FOLLOWUP_DISPATCH_FAILED',error instanceof Error?error.message:'unknown');
      }));
    }
  },
  };
}

export default createWorker();

function applyCors(resp: Response, env: Env | undefined, origin: string | null): Response {
  const headers = new Headers(resp.headers);
  if (env?.ENVIRONMENT === 'development') {
    headers.append('Vary', 'Origin');
    const configuredOrigins = new Set((env.CORS_ALLOWED_ORIGINS ?? '').split(',').map(value => value.trim()).filter(Boolean));
    const allowedOrigin = origin === 'http://localhost:3000' ||
      (origin === 'https://cabms-dev.web.app' && configuredOrigins.has(origin))
      ? origin
      : null;
    if (allowedOrigin) headers.set('Access-Control-Allow-Origin', allowedOrigin);
    else headers.delete('Access-Control-Allow-Origin');
    headers.set('Access-Control-Expose-Headers', 'ETag, X-Request-Id, X-Preview-Status');

  } else if (env?.ENVIRONMENT === 'test') {
    headers.set('Access-Control-Allow-Origin', '*');
    headers.set('Access-Control-Expose-Headers', 'ETag, X-Request-Id');

  }

  const preserveVersionedPrivateResponse = resp.status === 200 && headers.has('ETag') &&
    headers.get('Cache-Control')?.trim().toLowerCase() === 'private, no-store, no-transform';
  if (!preserveVersionedPrivateResponse) headers.set('Cache-Control', 'no-store');
  return new Response(resp.body, {
    status: resp.status,
    statusText: resp.statusText,
    headers,
  });
}
