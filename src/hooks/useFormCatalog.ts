import { useState, useEffect, useCallback, useRef } from 'react';
import { useG01Session } from '../context/G01Session.tsx';
import { apiFormCatalog } from '../services/g01Client.ts';

export type PublishedFormDefinition = {
  id: string;
  title: string;
  code: string;
  category: string;
  brand_id: string;
  status: string;
  published_revision_id: string;
  display_version?: string;
  updated_at?: string;
};

export function useFormCatalog(brandId?: string) {
  const session = useG01Session();
  const workspace = brandId ?? session?.workspaceId;
  const [forms, setForms] = useState<PublishedFormDefinition[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const generation = useRef(0);
  const scopeKey = `${session?.profile?.user.id ?? ''}:${workspace ?? ''}`;
  const currentScope = useRef(scopeKey);
  if (currentScope.current !== scopeKey) { currentScope.current = scopeKey; generation.current += 1; setForms([]); setError(null); setLoading(false); }

  const fetchForms = useCallback(async () => {
    const requestScope = scopeKey;
    const requestGeneration = ++generation.current;
    if (!workspace || !session?.profile) { setForms([]); setError(null); setLoading(false); return; }
    setLoading(true);
    setError(null);
    try {
      const result = await apiFormCatalog<PublishedFormDefinition[]>(
        workspace,
        await session.token(),
        '?published=1'
      );
      if (currentScope.current !== requestScope || generation.current !== requestGeneration) return;
      if (result.ok && Array.isArray(result.data)) {
        // Filter to only published forms (have published_revision_id) and not archived
        const publishedForms = result.data.filter(
          (form) => form.published_revision_id && form.status !== 'ARCHIVED'
        );
        setForms(publishedForms.filter((form) => form.brand_id === workspace));
      } else {
        setError(result.problem?.detail || 'Failed to load form definitions');
        setForms([]);
      }
    } catch (err) {
      if (currentScope.current !== requestScope || generation.current !== requestGeneration) return;
      setError(err instanceof Error ? err.message : 'Failed to load form definitions');
      setForms([]);
    } finally {
      if (currentScope.current === requestScope && generation.current === requestGeneration) setLoading(false);
    }
  }, [workspace, session]);

  useEffect(() => {
    fetchForms();
  }, [fetchForms]);

  useEffect(() => {
    const refreshOnFocus = () => { if (document.visibilityState === 'visible') void fetchForms(); };
    window.addEventListener('focus', refreshOnFocus);
    document.addEventListener('visibilitychange', refreshOnFocus);
    return () => { window.removeEventListener('focus', refreshOnFocus); document.removeEventListener('visibilitychange', refreshOnFocus); };
  }, [fetchForms]);

  // Listen for form catalog updates from other tabs/windows
  useEffect(() => {
    const handleFormCatalogUpdate = (event: Event) => {
      const detail = (event as CustomEvent<{ workspaceId?: string }>).detail;
      if (detail?.workspaceId === workspace) {
        fetchForms();
      }
    };
    window.addEventListener('cabms:form-catalog-updated', handleFormCatalogUpdate);
    return () => {
      window.removeEventListener('cabms:form-catalog-updated', handleFormCatalogUpdate);
    };
  }, [workspace, fetchForms]);

  return { forms, loading, error, refetch: fetchForms };
}