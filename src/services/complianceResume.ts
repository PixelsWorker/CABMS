export interface ComplianceResumeTarget {
  actorId: string;
  workspaceId: string;
  jobId: string;
  occurrenceKey: string;
  answerVersion: number;
  savedAt: number;
}

export type ComplianceResumeResult =
  | { status: 'none' }
  | { status: 'ready'; target: ComplianceResumeTarget }
  | { status: 'cannot_resume'; reason: 'invalid' | 'expired' | 'account_changed' | 'workspace_unavailable' };

/** A pending resume owns the application view until it succeeds or reports why it cannot. */
export function complianceResumeScreen<T extends string>(current: T, resume: ComplianceResumeResult): T | 'compliance' {
  return resume.status === 'none' ? current : 'compliance';
}

const STORAGE_KEY = 'cabms:compliance-resume:v1';
const MAX_AGE_MS = 30 * 60 * 1000;

type StorageLike = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

function browserStorage(): StorageLike | null {
  try { return typeof window === 'undefined' ? null : window.sessionStorage; }
  catch { return null; }
}

export function saveComplianceResume(
  input: Omit<ComplianceResumeTarget, 'savedAt'>,
  storage: StorageLike | null = browserStorage(),
  now = Date.now(),
): boolean {
  if (!storage || !input.actorId || !input.workspaceId || !input.jobId || !input.occurrenceKey ||
      !Number.isSafeInteger(input.answerVersion) || input.answerVersion < 0) return false;
  try {
    storage.setItem(STORAGE_KEY, JSON.stringify({ ...input, savedAt: now } satisfies ComplianceResumeTarget));
    return true;
  } catch { return false; }
}

export function inspectComplianceResume(
  actorId: string,
  workspaceIds: readonly string[],
  storage: StorageLike | null = browserStorage(),
  now = Date.now(),
): ComplianceResumeResult {
  if (!storage) return { status: 'none' };
  let raw: string | null;
  try { raw = storage.getItem(STORAGE_KEY); } catch { return { status: 'cannot_resume', reason: 'invalid' }; }
  if (!raw) return { status: 'none' };
  let value: ComplianceResumeTarget;
  try { value = JSON.parse(raw) as ComplianceResumeTarget; }
  catch { return { status: 'cannot_resume', reason: 'invalid' }; }
  if (!value || typeof value.actorId !== 'string' || typeof value.workspaceId !== 'string' ||
      typeof value.jobId !== 'string' || typeof value.occurrenceKey !== 'string' ||
      !Number.isSafeInteger(value.answerVersion) || !Number.isFinite(value.savedAt)) {
    return { status: 'cannot_resume', reason: 'invalid' };
  }
  if (now - value.savedAt < 0 || now - value.savedAt > MAX_AGE_MS) {
    return { status: 'cannot_resume', reason: 'expired' };
  }
  if (value.actorId !== actorId) {
    return { status: 'cannot_resume', reason: 'account_changed' };
  }
  if (!workspaceIds.includes(value.workspaceId)) {
    return { status: 'cannot_resume', reason: 'workspace_unavailable' };
  }
  return { status: 'ready', target: value };
}

export function clearComplianceResume(storage: StorageLike | null = browserStorage()): void {
  try { storage?.removeItem(STORAGE_KEY); } catch { /* Resume state is best-effort; answer drafts use their own storage key. */ }
}

export function complianceResumeFailureMessage(reason: Extract<ComplianceResumeResult, { status: 'cannot_resume' }>['reason']): string {
  switch (reason) {
    case 'account_changed': return 'This form could not be resumed because you signed in with a different account. Sign in with the original account; its saved form draft remains isolated in this browser tab.';
    case 'workspace_unavailable': return 'This form could not be resumed because this account no longer has access to its workspace. The saved form draft remains in this browser tab.';
    case 'expired': return 'This form resume request expired. Reopen the job and form; any saved draft remains in this browser tab.';
    default: return 'This form could not be resumed. Reopen the job and form; any saved draft remains in this browser tab.';
  }
}
