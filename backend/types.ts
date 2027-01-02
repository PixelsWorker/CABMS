/**
 * CABMS Worker Backend Types
 */

import { D1Database } from './db/d1.ts';
export * from '../contracts/settings.ts';

export interface Env {
  DB: D1Database;
  PRIVATE_EVIDENCE?: import('./modules/compliance/photoEvidence.ts').PrivateEvidenceStore & {
    delete(key:string):Promise<void>;
    list?(options:{prefix:string;cursor?:string;limit:number}):Promise<{objects:Array<{key:string;uploaded:Date}>;truncated:boolean;cursor?:string}>;
  };
  FIREBASE_PROJECT_ID?: string;
  FIREBASE_API_KEY?: string;
  ENVIRONMENT?: string;
  CORS_ALLOWED_ORIGINS?: string;
  /** Enables synthetic compliance document previews only in test/development/sandbox deployments. */
  SYNTHETIC_DOCUMENT_PREVIEWS_ENABLED?: string;
  /** Scheduled quotation follow-ups remain disabled unless explicitly enabled with sandbox-only email. */
  QUOTE_FOLLOWUP_AUTOMATION_ENABLED?: string;
  EMAIL_SANDBOX_ONLY?: string;
  SMTP_HOST?: string;
  SMTP_PORT?: string;
  SMTP_USE_TLS?: string;
  SMTP_USER?: string;
  SMTP_PASS?: string;
  CALENDAR_SYNC_ENABLED?: string;
  GOOGLE_CALENDAR_LIVE_ENABLED?: string;
  GOOGLE_CALENDAR_WRITES_ENABLED?: string;
  GOOGLE_CALENDAR_IDS_JSON?: string;
  GOOGLE_CALENDAR_OAUTH_SCOPE?: string;
  GOOGLE_OAUTH_CLIENT_ID?: string;
  GOOGLE_OAUTH_CLIENT_SECRET?: string;
  /** Comma-separated exact HTTPS OAuth redirect URIs; adapters fail closed unless a provider URI is listed. */
  GOOGLE_OAUTH_REDIRECT_URI_ALLOWLIST?: string;
  /** Integration-specific OAuth callback URLs; unset until reviewed deployment configuration is approved. */
  GOOGLE_CALENDAR_OAUTH_REDIRECT_URI?: string;
  GOOGLE_GMAIL_OAUTH_REDIRECT_URI?: string;
  GOOGLE_OAUTH_REFRESH_TOKEN?: string;
  GOOGLE_GMAIL_LIVE_ENABLED?: string;
  GOOGLE_GMAIL_WORKSPACES_JSON?: string;
  GOOGLE_GMAIL_OAUTH_REFRESH_TOKEN?: string;
  GOOGLE_GMAIL_DELIVERY_SCHEMA_READY?: string;
  GOOGLE_GMAIL_SENDER_EMAIL?: string;
  ASSETS?: { fetch: (request: Request) => Promise<Response> };
}

export interface AuthContext {
  userId: string;
  email: string;
  displayName: string | null;
  providerId: string;
  providerSubjectId: string;
}

export interface WorkspaceAuthContext extends AuthContext {
  workspaceId: string;
  role: 'super_admin' | 'owner_admin' | 'office_staff' | 'technician';
}
