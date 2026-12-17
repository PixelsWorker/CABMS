import { buildApiUrl } from './g01Client.ts';

export interface SyntheticPreviewTemplate {
  template_revision_id: string;
  template_version: string;
  template_id: string;
  template_name: string;
  document_type_id: string;
  document_type_code: string;
  document_title: string;
  linked_form_revision_id: string | null;
  compatible_signoff_keys: string[];
}

export interface SyntheticPreviewSignoff {
  job_id: string;
  job_title: string;
  occurrence_key: string;
  answer_version: number;
  form_revision_id: string;
}

export interface SyntheticPreviewOptions {
  workspace_id: string;
  status: 'SYNTHETIC_PREVIEW_MODE';
  notice: string;
  published_template_count: number;
  verified_signoff_count: number;
  compatible_pair_count: number;
  template_revisions: SyntheticPreviewTemplate[];
  completed_signoffs: SyntheticPreviewSignoff[];
}

export interface SyntheticPreviewReceipt {
  receipt_id: string;
  workspace_id: string;
  job_id: string;
  template_revision_id: string;
  document_type_id: string;
  issuer_label: 'SYNTHETIC TEST ISSUER (NO LEGAL ENTITY)';
  source_sha256: string;
  content_sha256: string;
  byte_length: number;
  status: 'PREVIEW_ONLY';
  delivery_eligible?: false;
  preview_state: 'READY_FOR_TEST_DELIVERY';
  retention_until_ms: number;
  content_path: string;
}

async function tokenValue(token: () => Promise<string>): Promise<string> {
  try { return await token(); }
  catch { throw new Error('Sign in again to continue.'); }
}

async function jsonRequest<T>(token: () => Promise<string>, path: string, method = 'GET', body?: unknown): Promise<T> {
  const response = await fetch(buildApiUrl(path), {
    method,
    signal: AbortSignal.timeout(20000),
    cache: 'no-store',
    headers: { Authorization: `Bearer ${await tokenValue(token)}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await response.json().catch(() => ({})) as { detail?: string; code?: string };
  if (!response.ok) throw new Error(data.detail || `Synthetic preview request failed (${response.status}).`);
  return data as T;
}

function base(workspaceId: string): string {
  return `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/documents/previews`;
}

export const syntheticDocumentPreviewsClient = {
  options(token: () => Promise<string>, workspaceId: string) {
    return jsonRequest<SyntheticPreviewOptions>(token, `${base(workspaceId)}/options`);
  },
  create(token: () => Promise<string>, workspaceId: string, input: {
    job_id: string; occurrence_key: string; answer_version: number; template_revision_id: string; idempotency_key: string;
  }) {
    return jsonRequest<SyntheticPreviewReceipt>(token, base(workspaceId), 'POST', input);
  },
  async retrieve(token: () => Promise<string>, workspaceId: string, receiptId: string): Promise<Blob> {
    const response = await fetch(buildApiUrl(`${base(workspaceId)}/${encodeURIComponent(receiptId)}/content`), {
      cache: 'no-store', signal: AbortSignal.timeout(20000), headers: { Authorization: `Bearer ${await tokenValue(token)}` },
    });
    if (!response.ok || response.headers.get('X-Preview-Status') !== 'PREVIEW_ONLY') {
      const problem = await response.json().catch(() => ({})) as { detail?: string };
      throw new Error(problem.detail || `Private preview retrieval failed (${response.status}).`);
    }
    return response.blob();
  },
};
