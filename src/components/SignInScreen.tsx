/**
 * Simulated Authentication Access Screen
 * Presented when user is logged out or session expires (G00 persona security gate).
 */

import React from 'react';
import { useG01Session } from '../context/G01Session.tsx';
import { useCabms } from '../context/CabmsContext.tsx';
import { Persona } from '../types/cabms.ts';
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import type { IconDefinition } from '@fortawesome/fontawesome-svg-core';
import {
  faBuilding,
  faUserCheck,
  faWrench,
  faShield,
  faLock,
  faArrowRight,
} from '@fortawesome/free-solid-svg-icons';

export const SignInScreen: React.FC = () => {
  const session = useG01Session();
  const { simulateSignIn } = useCabms();
  const [requestWorkspace, setRequestWorkspace] = React.useState('solarcell');
  const [requestRole, setRequestRole] = React.useState<'office_staff' | 'technician'>('office_staff');
  const [requestPending, setRequestPending] = React.useState(false);
  const [requestMessage, setRequestMessage] = React.useState('');

  if (session) return <div className="max-w-4xl mx-auto px-4 py-12 space-y-8">
    <div className="cabms-card p-8 text-center space-y-3">
      <h1 className="text-3xl font-extrabold text-(--cabms-text-primary)">CABMS Session Access</h1>
      <p className="text-sm text-(--cabms-text-secondary)">Sign in with your authorized Google account. Workspace access is verified by CABMS.</p>
      {session.loading && <p role="status">Verifying session and workspace access...</p>}
      {session.error && <p role="alert">{session.error}</p>}
      <button type="button" disabled={session.loading} onClick={() => void session.login().catch(() => {})} className="px-5 py-2.5 rounded-lg font-semibold cursor-pointer border-2 border-(--cabms-border-base) bg-(--cabms-brand-primary,#ffae14) text-(--cabms-brand-text,#020617) hover:opacity-90 shadow-sm transition">Sign in with Google</button>
      {!session.loading && !session.profile && <form className="mx-auto mt-6 max-w-xl space-y-3 text-left" onSubmit={event => {
        event.preventDefault();
        setRequestPending(true);
        setRequestMessage('');
        if (!session.requestAccess) {
          setRequestMessage('Workspace access requests are unavailable in this session.');
          setRequestPending(false);
          return;
        }
        void session.requestAccess(requestWorkspace as 'solarcell' | 'smart_home' | 'cctv', requestRole).then(result => {
          setRequestMessage(result.ok
            ? 'Request submitted. A workspace administrator must approve it before you can access CABMS.'
            : result.problem?.detail || 'The request could not be submitted. Sign in and try again.');
        }).catch(() => setRequestMessage('Sign in with Google before requesting workspace access.')).finally(() => setRequestPending(false));
      }}>
        <h2 className="text-lg font-bold text-(--cabms-text-primary)">Request workspace access</h2>
        <p className="text-sm text-(--cabms-text-secondary)">Your verified Google account and request are sent to a workspace administrator. Submitting this request does not grant access.</p>
        <label className="block text-sm font-medium">Workspace
          <select aria-label="Workspace" value={requestWorkspace} onChange={event => setRequestWorkspace(event.target.value)} className="mt-1 block w-full rounded border p-2 text-slate-900">
            <option value="solarcell">Solar Cell</option><option value="smart_home">Smart Home</option><option value="cctv">CCTV</option>
          </select>
        </label>
        <label className="block text-sm font-medium">Requested role
          <select aria-label="Requested role" value={requestRole} onChange={event => setRequestRole(event.target.value as 'office_staff' | 'technician')} className="mt-1 block w-full rounded border p-2 text-slate-900">
            <option value="office_staff">Office Staff</option><option value="technician">Technician</option>
          </select>
        </label>
        <button type="submit" disabled={requestPending} className="rounded border px-4 py-2 font-semibold disabled:opacity-50">{requestPending ? 'Submitting…' : 'Submit access request'}</button>
        {requestMessage && <p role="status" aria-live="polite">{requestMessage}</p>}
      </form>}
    </div>
  </div>;

  const personas: {
    role: Persona;
    title: string;
    description: string;
    icon: IconDefinition;
    accentColor: string;
    badge: string;
  }[] = [
    {
      role: 'owner_admin',
      title: 'Admin (Primary Operator)',
      description: 'Full business operations, job creation, template editing, customer linkage, and MYOB invoice synchronization.',
      icon: faBuilding,
      accentColor: 'border-amber-500/80 text-amber-400 bg-amber-950/20',
      badge: 'Recommended',
    },
    {
      role: 'office_staff',
      title: 'Office Staff (Operations & Dispatch)',
      description: 'Work order dispatch, quotation generation, calendar appointment scheduling, and website enquiry triage.',
      icon: faUserCheck,
      accentColor: 'border-sky-500/80 text-sky-400 bg-sky-950/20',
      badge: 'Operational',
    },
    {
      role: 'technician',
      title: 'Field Technician (Dave Miller)',
      description: 'On-site field mode: safety risk assessment (JSA), test readings, compliance certificate signing, and evidence capture.',
      icon: faWrench,
      accentColor: 'border-emerald-500/80 text-emerald-400 bg-emerald-950/20',
      badge: 'Field Tech',
    },
    {
      role: 'super_admin',
      title: 'Super Admin (System Governance)',
      description: 'Multi-business tenant profile creation, template version publishing, and simulated integrations configuration.',
      icon: faShield,
      accentColor: 'border-purple-500/80 text-purple-400 bg-purple-950/20',
      badge: 'System Admin',
    },
  ];

  return (
    <div className="max-w-4xl mx-auto px-4 py-12 space-y-8">
      <div className="text-center space-y-3">
        <div className="inline-flex items-center space-x-2 cabms-surface-subtle border cabms-border px-3 py-1.5 rounded-full text-xs text-(--cabms-text-secondary)">
          <FontAwesomeIcon icon={faLock} className="w-3.5 h-3.5 text-amber-400" />
          <span>Role-Based Authentication Gateway</span>
        </div>
        <h1 className="text-3xl font-extrabold text-(--cabms-text-primary) tracking-tight">
          CABMS Session Access
        </h1>
        <p className="text-sm text-(--cabms-text-secondary) max-w-xl mx-auto">
          The application requires an authenticated session. Authentication backend pending — select a preview persona below to explore role-based permissions.
        </p>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        {personas.map(p => {
          return (
            <div
              key={p.role}
              className={`p-6 rounded-xl border cabms-card transition flex flex-col justify-between space-y-4 shadow-lg`}
            >
              <div className="space-y-3">
                <div className="flex items-center justify-between">
                  <div className="flex items-center space-x-2.5">
                    <div className="p-2 cabms-surface-subtle rounded-lg border cabms-border">
                      <FontAwesomeIcon icon={p.icon} className="w-5 h-5" />
                    </div>
                    <span className="font-bold text-(--cabms-text-primary) text-base">{p.title}</span>
                  </div>
                  <span className="text-[10px] font-bold uppercase tracking-wider px-2 py-0.5 rounded cabms-surface-subtle border cabms-border text-(--cabms-text-secondary)">
                    {p.badge}
                  </span>
                </div>
                <p className="text-xs text-(--cabms-text-secondary) leading-relaxed">
                  {p.description}
                </p>
              </div>

              <button
                onClick={() => simulateSignIn(p.role)}
                className="w-full py-2.5 cabms-surface-subtle hover:bg-sky-700 hover:text-white text-(--cabms-text-primary) font-bold text-xs rounded-lg transition border cabms-border flex items-center justify-center space-x-2 cursor-pointer shadow-sm"
              >
                <span>Sign In as {p.title.split(' (')[0].toUpperCase()}</span>
                <FontAwesomeIcon icon={faArrowRight} className="w-3.5 h-3.5" />
              </button>
            </div>
          );
        })}
      </div>

      <div className="cabms-card p-4 text-xs text-(--cabms-text-secondary) flex items-center justify-between">
        <span>Authentication backend pending — local role-based preview active.</span>
        <span className="font-mono text-[11px] text-slate-500">CABMS-AUTH-SIM-V1</span>
      </div>
    </div>
  );
};
