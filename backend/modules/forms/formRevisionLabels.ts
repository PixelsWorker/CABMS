function comparePublishedRevisions(a: Record<string, unknown>, b: Record<string, unknown>): number {
  const approvedA = String(a.approved_at || '');
  const approvedB = String(b.approved_at || '');
  if (approvedA !== approvedB) return approvedA.localeCompare(approvedB);
  const createdA = String(a.created_at || '');
  const createdB = String(b.created_at || '');
  if (createdA !== createdB) return createdA.localeCompare(createdB);
  return String(a.id || '').localeCompare(String(b.id || ''));
}

export function computeDisplayVersions(revisions: Array<Record<string, unknown>>): void {
  const published = revisions.filter(rev => rev.status === 'PUBLISHED').sort(comparePublishedRevisions);
  published.forEach((rev, index) => {
    rev.display_version = `Revision ${index + 1}`;
  });
  for (const rev of revisions) {
    if (rev.status === 'PUBLISHED') continue;
    if (rev.status === 'REVIEW') {
      rev.display_version = 'Awaiting approval';
    } else if (rev.status === 'DRAFT') {
      rev.display_version = 'Draft revision';
    } else {
      rev.display_version = typeof rev.version === 'string' && !rev.version.startsWith('draft-') ? rev.version : 'Revision';
    }
  }
}

