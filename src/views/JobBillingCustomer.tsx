import { useEffect, useRef, useState } from 'react';
import type { BillingCustomer, Job, JobsClient } from '../services/complianceJobsClient.ts';
import { generateUuid } from '../utils/uuid.ts';

type Choice = {id: string; name: string};
type PickerProps = {api: JobsClient; workspace: string; brand: string; value: string; select(id: string): void; disabled: boolean};

export function BillingCustomerPicker({api, workspace, brand, value, select, disabled}: PickerProps) {
  const scope = `${workspace}\u001f${brand}`;
  const scopeRef = useRef(scope);
  scopeRef.current = scope;
  const [loaded, setLoaded] = useState<{scope: string; customers: Choice[]} | null>(null);
  const customers = loaded?.scope === scope ? loaded.customers : null;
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
      if (live) setError('Billing customers could not be loaded.');
    });
    return () => { live = false; mounted.current = false; };
  }, [api, workspace, brand, scope]);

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
      select(customer.id);
      setCreating(false);
    } catch (e) {
      if (mounted.current) setError(e instanceof Error ? e.message : 'Customer creation could not be confirmed.');
    } finally {
      if (mounted.current) setPending(false);
    }
  }

  return <div className="space-y-2">
    <label className="cw-field">Billing customer
      <select value={value} onChange={e=>select(e.target.value)} disabled={disabled || pending || !customers}>
        <option value="">Choose a customer</option>
        {customers?.map(customer=><option key={customer.id} value={customer.id}>{customer.name} ({customer.id})</option>)}
      </select>
    </label>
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
