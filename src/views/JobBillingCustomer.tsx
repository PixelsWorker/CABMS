import { useEffect, useRef, useState } from 'react';
import type { BillingCustomer, Job, JobsClient } from '../services/complianceJobsClient.ts';
import { generateUuid } from '../utils/uuid.ts';

type Choice = {id: string; name: string};
type PickerProps = {api: JobsClient; workspace: string; brand: string; value: string; select(id: string): void; disabled: boolean; rejectUnavailablePrefill?: boolean; onUnavailablePrefill?: () => void; onValueVerified?: (valid: boolean) => void};

export function BillingCustomerPicker({api, workspace, brand, value, select, disabled, rejectUnavailablePrefill=false, onUnavailablePrefill, onValueVerified}: PickerProps) {
  const scope = `${workspace}\u001f${brand}`;
  const scopeRef = useRef(scope);
  scopeRef.current = scope;
  const [loaded, setLoaded] = useState<{scope: string; customers: Choice[]} | null>(null);
  const customers = loaded?.scope === scope ? loaded.customers : null;
  const [query, setQuery] = useState('');
  const [pickerOpen, setPickerOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const operation = useRef<{input: string; key: string} | null>(null);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    let live = true;
    setError('');
    api.billingCustomers(workspace, brand).then(result => {
      if (live) setLoaded({scope, customers: result.customers});
    }).catch(() => {
      if (live) { setError('Billing customers could not be loaded.'); onValueVerified?.(false); }
    });
    return () => { live = false; mounted.current = false; };
  }, [api, workspace, brand, scope, onValueVerified]);
  useEffect(() => {
    if (!customers) return;
    const selected = customers.find(customer => customer.id === value);
    setQuery(selected?.name || '');
    setPickerOpen(false);
    onValueVerified?.(!!selected);
    if (rejectUnavailablePrefill && value && !selected) {
      // A Manual Workflow selection is only a prefill. The authenticated brand-scoped
      // billing list is authoritative; clear a customer that is not valid for this job type.
      select('');
      onUnavailablePrefill?.();
    }
  }, [customers, value, scope, rejectUnavailablePrefill, select, onUnavailablePrefill, onValueVerified]);

  const filteredCustomers = (customers ?? []).filter(customer => {
    const search = query.trim().toLocaleLowerCase();
    return !search || customer.name.toLocaleLowerCase().includes(search) || customer.id.toLocaleLowerCase().includes(search);
  });

  async function create() {
    if (pending || disabled || !name.trim() || !email.trim()) return;
    setPending(true);
    setError('');
    try {
      const input = JSON.stringify([name.trim(), email.trim()]);
      if (operation.current?.input !== input) operation.current = {input, key: generateUuid()};
      const {customer} = await api.createBillingCustomer(workspace,brand,name.trim(),email.trim(),operation.current.key);
      if (!mounted.current || scopeRef.current !== scope) return;
      setLoaded(current => ({scope, customers: [...(current?.scope === scope ? current.customers : []).filter(item => item.id!==customer.id),customer]}));
      select(customer.id); onValueVerified?.(true);
      setCreating(false);
    } catch (e) {
      if (mounted.current) setError(e instanceof Error ? e.message : 'Customer creation could not be confirmed.');
    } finally {
      if (mounted.current) setPending(false);
    }
  }

  return <div className="space-y-2">
    <div className="cw-field">
      <label htmlFor="billing-customer-search">Billing customer</label>
      <div className="relative">
        <input
          id="billing-customer-search"
          type="search"
          role="combobox"
          aria-autocomplete="list"
          aria-controls="billing-customer-options"
          aria-expanded={pickerOpen}
          autoComplete="off"
          placeholder={customers ? 'Search customers in this business' : 'Loading customers…'}
          value={query}
          disabled={disabled || pending || !customers}
          onFocus={() => setPickerOpen(true)}
          onKeyDown={event => { if (event.key === 'Escape') setPickerOpen(false); }}
          onChange={event => { setQuery(event.target.value); setPickerOpen(true); }}
        />
        {pickerOpen && customers && (
          <ul id="billing-customer-options" role="listbox" aria-label="Billing customer results" className="absolute z-30 mt-1 max-h-56 w-full overflow-y-auto rounded border cabms-border cabms-surface shadow-xl">
            {filteredCustomers.length ? filteredCustomers.map(customer => (
              <li key={customer.id} role="presentation">
                <button
                  type="button"
                  role="option"
                  aria-selected={customer.id === value}
                  onMouseDown={event => event.preventDefault()}
                  onClick={() => { select(customer.id); onValueVerified?.(true); setQuery(customer.name); setPickerOpen(false); }}
                  className="w-full min-h-11 px-3 py-2 text-left text-(--cabms-text-primary) hover:bg-(--cabms-surface-raised) focus:bg-(--cabms-surface-raised)"
                >
                  <span className="block font-medium">{customer.name}</span>
                  <span className="block text-sm text-(--cabms-text-secondary)">{customer.id}</span>
                </button>
              </li>
            )) : <li role="option" aria-disabled="true" className="px-3 py-3 text-sm text-(--cabms-text-secondary)">No matching customers in this business.</li>}
          </ul>
        )}
      </div>
      {value && customers?.some(customer => customer.id === value) && <p className="text-sm text-(--cabms-text-secondary)">Selected: {customers.find(customer => customer.id === value)?.name}</p>}
    </div>
    {customers && !creating && <button type="button" disabled={disabled} onClick={()=>setCreating(true)}>Create billing customer</button>}
    {creating && <fieldset disabled={disabled || pending}>
      <legend>New billing customer</legend>
      <label className="cw-field">New customer name<input maxLength={160} value={name} onChange={e=>setName(e.target.value)}/></label>
      <label className="cw-field">New customer email<input type="email" maxLength={160} value={email} onChange={e=>setEmail(e.target.value)}/></label>
      <button type="button" disabled={!name.trim() || !email.trim()} onClick={()=>void create()}>Save billing customer</button>
      <button type="button" onClick={()=>setCreating(false)}>Cancel customer creation</button>
    </fieldset>}
    {error && <p role="alert">{error}</p>}
  </div>;
}

export function JobBillingCustomer({job, billing, api, canEdit, disabled, refresh}: {
  job: Job; billing: BillingCustomer; api: JobsClient; canEdit: boolean; disabled: boolean; refresh(): Promise<void>;
}) {
  const [editing, setEditing] = useState(false);
  const [customer, setCustomer] = useState('');
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error,setError] = useState('');
  async function save() {
    if (busy || disabled || !customer || !reason.trim()) return;
    setBusy(true);
    setError('');
    try {
      await api.setBillingCustomer(job,customer,reason.trim(),billing.version);
      await refresh();
      setEditing(false);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Billing link could not be saved.');
    } finally {
      setBusy(false);
    }
  }
  return <section className="cabms-card cw-panel" aria-label="Billing customer">
    <h2>Billing customer</h2>
    <p>{billing.state==='CONFLICT'?'Conflicting customer records require review.':billing.customer_name??'No billing customer selected.'}</p>
    {billing.frozen!==0 && <p>The invoice has frozen the billing customer.</p>}
    {canEdit && billing.frozen===0 && !editing && <button type="button" disabled={disabled} onClick={()=>setEditing(true)}>Set billing customer</button>}
    {editing && billing.frozen===0 && <>
      <BillingCustomerPicker api={api} workspace={job.workspace_id} brand={billing.brand_id} value={customer} select={setCustomer} disabled={disabled||busy}/>
      <label className="cw-field">Reason<input maxLength={500} value={reason} onChange={e=>setReason(e.target.value)} disabled={busy||disabled}/></label>
      <button type="button" disabled={busy||disabled||!customer||!reason.trim()} onClick={()=>void save()}>Save billing link</button>
      <button type="button" disabled={busy} onClick={()=>setEditing(false)}>Cancel billing edit</button>
    </>}
    {error&&<p role="alert">{error}</p>}
  </section>;
}
