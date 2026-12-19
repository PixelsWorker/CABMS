import React, { useState } from 'react';
import { getJobFormPage } from '../utils/jobFormPagination.ts';

export type FormCatalogItem = {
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

const businessNames: Record<string, string> = {
  solarcell: 'Solarcell',
  smart_home: 'Gold Coast Smart Home Solutions',
  cctv: 'Gold Coast CCTV',
};

export function JobFormSelector({
  forms,
  selected,
  onChange,
  mandatoryRevisionIds = [],
}: {
  forms: FormCatalogItem[];
  selected: string[];
  onChange: (ids: string[]) => void;
  mandatoryRevisionIds?: string[];
}) {
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const result = getJobFormPage(forms, search, page);
  const button = 'px-2 py-1 cabms-surface-subtle border cabms-border text-(--cabms-text-primary) rounded text-[11px] font-semibold hover:border-amber-500 transition disabled:opacity-50';

  const isMandatory = (revisionId: string) => mandatoryRevisionIds.includes(revisionId);

  return (
    <div className="space-y-2">
      <input
        type="search"
        aria-label="Search required forms"
        placeholder="Search forms by name or code"
        value={search}
        onChange={(e) => {
          setSearch(e.target.value);
          setPage(1);
        }}
        className="w-full p-2 cabms-card-subtle rounded border cabms-border text-(--cabms-text-primary)"
      />
      <p className="text-[11px] text-(--cabms-text-secondary)">
        {selected.length} selected across all pages. Only approved, published forms are available here.
      </p>
      {result.items.length ? (
        <div className="space-y-1.5" aria-label="Published forms available for this job type">
          {result.items.map((form) => (
            <label
              key={form.id}
              className={`flex items-start gap-2 cursor-pointer text-(--cabms-text-secondary) ${
                isMandatory(form.published_revision_id)
                  ? 'bg-slate-900/80 border-sky-800/60 text-sky-300 rounded p-2'
                  : ''
              }`}
            >
              <input
                type="checkbox"
                data-testid={`form-checkbox-${form.code}`}
                value={form.published_revision_id}
                checked={selected.includes(form.published_revision_id)}
                disabled={isMandatory(form.published_revision_id)}
                onChange={(e) =>
                  onChange(
                    e.target.checked
                      ? [...selected, form.published_revision_id]
                      : selected.filter((id) => id !== form.published_revision_id)
                  )
                }
              />
              <span>
                {form.title} ({form.code})
                {form.brand_id && (
                  <span className="ml-2 inline-flex rounded-full border cabms-border px-2 py-0.5 text-[10px]">
                    {businessNames[form.brand_id] ?? form.brand_id}
                  </span>
                )}
                {isMandatory(form.published_revision_id) && (
                  <span className="ml-1.5 text-[10px] uppercase font-bold text-sky-400 bg-sky-950/60 px-1.5 py-0.5 rounded border border-sky-800/40">
                    Mandatory
                  </span>
                )}
              </span>
            </label>
          ))}
        </div>
      ) : (
        <p className="text-(--cabms-text-secondary)">No published forms match your search.</p>
      )}
      <div
        className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-(--cabms-text-secondary)"
        aria-label="Required forms pagination"
      >
        <span>
          {result.total
            ? `Showing ${(result.page - 1) * 10 + 1}–${Math.min(result.page * 10, result.total)} of ${result.total}`
            : 'No matching forms'}
        </span>
        <div className="flex items-center gap-2">
          <button
            type="button"
            className={button}
            disabled={result.page <= 1}
            onClick={() => setPage(result.page - 1)}
          >
            Previous
          </button>
          <span>Page {result.page} of {result.pages}</span>
          <button
            type="button"
            className={button}
            disabled={result.page >= result.pages}
            onClick={() => setPage(result.page + 1)}
          >
            Next
          </button>
        </div>
      </div>
    </div>
  );
}
