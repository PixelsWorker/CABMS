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
