import { buildApiUrl } from './g01Client.ts';

export interface CustomerDocumentDeliveryCandidate {
  job_id: string;
  job_title: string;
  customer_id: string;
  customer_name: string;
  customer_email_masked: string;
  artifact_id: string;
  document_type_id: string;
  document_title: string;
  sha256: string;
  byte_length: number;
}

export interface CustomerDocumentDeliveryOptions {
  mode: 'MOCK_ONLY';
  live_delivery_enabled: false;
  sender: { sender_name: string; sender_email: string };
  documents: CustomerDocumentDeliveryCandidate[];
  blocked_reason: string | null;
}

export interface CustomerDocumentDeliveryResult {
  mode: 'MOCK_ONLY';
  delivery_status: 'SIMULATED_NOT_DELIVERED';
  simulated_outcome: 'SENT' | 'FAILED' | 'UNCERTAIN';
  delivery_id: string;
  audit_event_id?: string;
  idempotent_replay: boolean;
  live_delivery_enabled: false;
  attachment_manifest: Array<{ artifact_id: string; sha256: string; byte_length: number }>;
  attachments_transmitted: false;
  error_code?: string | null;
  note: string;
}

async function requestJson<T>(token: () => Promise<string>, workspace: string, method: 'GET' | 'POST', body?: object): Promise<T> {
  let bearer: string;
  try { bearer = await token(); } catch { throw new Error('Sign in again to continue.'); }
  const response = await fetch(buildApiUrl(`/api/v1/workspaces/${encodeURIComponent(workspace)}/customer-document-delivery`), {
    method,
    cache: 'no-store',
    signal: AbortSignal.timeout(20000),
    headers: { Authorization: `Bearer ${bearer}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const result = await response.json().catch(() => ({})) as { detail?: string };
  if (!response.ok) throw new Error(result.detail || `Customer document request failed (${response.status}).`);
  return result as T;
}

export const customerDocumentDeliveryClient = {
  options(token: () => Promise<string>, workspace: string) {
    return requestJson<CustomerDocumentDeliveryOptions>(token, workspace, 'GET');
  },
  simulate(token: () => Promise<string>, workspace: string, input: { job_id: string; artifact_ids: string[]; idempotency_key: string }) {
    return requestJson<CustomerDocumentDeliveryResult>(token, workspace, 'POST', input);
  },
};
