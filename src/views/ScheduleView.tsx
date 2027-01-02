import {isConfirmedRejection,jobsClient,JobError,type Visit,type Job as PersistentJob,type VisitWrite} from '../services/complianceJobsClient.ts';
import { buildApiUrl } from '../services/g01Client.ts';
/**
 * Area E: Scheduling and Maps
 * Day/Agenda calendar view, multi-calendar sync, rescheduling/cancellation with
 * reminder suppression, demo clock advance (G00-020), and safe public Google Maps navigation (G00-023).
 */

import React, { useEffect,useMemo,useRef,useState } from 'react';
import { useG01Session } from '../context/G01Session.tsx';
import { G04AppointmentsView } from './G04AppointmentsView.tsx';
import { formatBusinessTime, formatBusinessCalendarDate } from '../utils/businessTime.ts';
import { generateUuid } from '../utils/uuid.ts';
import { technicianDisplayLabel } from '../utils/technicianDisplayLabel.ts';
import { readGoogleCalendar, type GoogleCalendarReadEvent } from '../services/googleCalendarReadClient.ts';
import { useCabms } from '../context/CabmsContext.tsx';
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import {
  faArrowUpRightFromSquare,
  faBell,
  faBuilding,
  faCalendar,
  faCalendarDays,
  faCircleCheck,
  faCircleXmark,
  faClock,
  faForward,
  faLocationDot,
  faRotateLeft,
  faTriangleExclamation,
  faUser,
} from '@fortawesome/free-solid-svg-icons';
import { Job } from '../types/cabms.ts';
import { DatePicker } from '../components/DatePicker.tsx';

type OpenJob=(j:{id:string;workspace_id:string})=>void;
type SavedVisit=(v:{visit_id:string;job_id:string;workspace_id:string})=>void;
export type ScheduleWorkflowContext={workspaceId:string;date:string;time:string};
export function manualDraftOpenConflictMessage(error:unknown):string|null{
 if(!(error instanceof JobError)||error.status!==409||error.problem.code!=='JOB_STATE_CONFLICT')return null;
 return 'The manual work order could not be opened. Refresh to check whether its status changed. If it is still a draft, ask a workspace administrator to confirm an approved manual requirements baseline is configured for this business and context before scheduling.';
}
export function resolveScheduleWorkflowWorkspace(scope:'all'|string,activeWorkspace:string,memberships:readonly {workspace_id:string;role:string}[],selectedWorkspace:string|null){
 const allowed=memberships.filter(m=>m.role!=='technician').map(m=>m.workspace_id);
 if(scope==='all')return selectedWorkspace&&allowed.includes(selectedWorkspace)?selectedWorkspace:null;
 return scope===activeWorkspace&&allowed.includes(activeWorkspace)?activeWorkspace:null;
}
type AutoSaveAppointmentAttempt={identity:string;workspaceId:string;actorId:string;role:string;jobId:string;date:string;time:string;visitId:string;key:string;openKey:string};
const frozenAutoVisitPayloads=new Map<string,VisitWrite>();
export const ScheduleView: React.FC<{onJob?:OpenJob;onVisitSaved?:SavedVisit;initialJobId?:string;workOrderVersion?:number;initialVisitId?:string;initialAppointment?:Pick<ScheduleWorkflowContext,'date'|'time'>;autoSaveAttempt?:AutoSaveAppointmentAttempt;businessScope?:'all'|string;onStartManualWorkflow?:(context:ScheduleWorkflowContext)=>void;embedded?:boolean}> = ({onJob,onVisitSaved,initialJobId,workOrderVersion,initialVisitId,initialAppointment,autoSaveAttempt,businessScope,onStartManualWorkflow,embedded=false}) => {
 const session=useG01Session();
 if(!session)return <SimulatedScheduleView/>;
 if(!session.workspaceId||!session.profile)return <p role="alert">Select an authorized workspace to view visits.</p>;
 return <PersistentCalendar key={session.workspaceId+session.profile.user.id} workspace={session.workspaceId} onJob={onJob} onVisitSaved={onVisitSaved} initialJobId={initialJobId} workOrderVersion={workOrderVersion} initialVisitId={initialVisitId} initialAppointment={initialAppointment} autoSaveAttempt={autoSaveAttempt} businessScope={businessScope} onStartManualWorkflow={onStartManualWorkflow} embedded={embedded}/>;
};

export const SyntheticScheduleFixture: React.FC = () => {
  const session = useG01Session();
  const workspace = session?.workspaceId;
  const role = session?.profile?.memberships.find(m => m.workspace_id === workspace)?.role;
  const eligible = !!role && role !== 'technician';

  return session && eligible ? (
    <G04AppointmentsView
      key={JSON.stringify([session.workspaceId, session.profile?.user.id])}
      fallback={<SimulatedScheduleView />}
    />
  ) : (
    <SimulatedScheduleView />
  );
};

const SimulatedScheduleView: React.FC = () => {
  const {
    jobs,
    activeBrandId,
    brands,
    persona,
    demoClock,
    advanceClock,
    rescheduleJobAppointment,
    cancelJobAppointment,
    setSelectedJobId,
    setActiveTab,
  } = useCabms();

  const [selectedDay, setSelectedDay] = useState<string>('2026-11-02');
  const [rescheduleTarget, setRescheduleTarget] = useState<Job | null>(null);
  const [newDate, setNewDate] = useState('2026-11-03');
  const [newTime, setNewTime] = useState('14:00');
  const [rescheduleDateError, setRescheduleDateError] = useState('');
  const [cancelTarget, setCancelTarget] = useState<Job | null>(null);
  const [cancelReason, setCancelReason] = useState('Customer requested later date');

  useEffect(() => {
    setRescheduleDateError('');
  }, [rescheduleTarget]);

  // Filter jobs by selected date and persona restrictions
  const scheduledJobs = jobs.filter(j => {
    if (persona === 'technician' && j.assignedTechId !== 'TECH-001') {
      return false;
    }
    return j.scheduledDate === selectedDay && j.appointmentStatus !== 'UNSCHEDULED';
  });

  const unscheduledJobs = jobs.filter(j => {
    if (persona === 'technician' && j.assignedTechId !== 'TECH-001') {
      return false;
    }
    return j.appointmentStatus === 'UNSCHEDULED' || !j.scheduledDate;
  });

  const handleRescheduleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!rescheduleTarget) return;
    // FC-10: Guard terminal jobs from rescheduling in UI
    if (rescheduleTarget.status === 'COMPLETED' || rescheduleTarget.status === 'CANCELLED') {
      setRescheduleTarget(null);
      return;
    }
    if (!isValidCalendarDate(newDate)) {
      setRescheduleDateError('Choose a valid appointment date before rescheduling.');
      return;
    }
    setRescheduleDateError('');
    rescheduleJobAppointment(rescheduleTarget.id, newDate, newTime);
    setRescheduleTarget(null);
  };

  const handleCancelSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!cancelTarget) return;
    // FC-10: Guard terminal jobs from cancellation in UI
    if (cancelTarget.status === 'COMPLETED' || cancelTarget.status === 'CANCELLED') {
      setCancelTarget(null);
      return;
    }
    cancelJobAppointment(cancelTarget.id, cancelReason);
    setCancelTarget(null);
  };

  return (
    <div className="space-y-6">
      <p role="note" className="cabms-card border border-amber-700 p-3 text-sm text-amber-200">Preview schedule — synthetic sample data only. Day changes and visit actions are not operational or persistent. Persistent Day/Week/Month schedule views are not available in this preview.</p>
      {/* Top Header */}
      <div className="cabms-card p-5 shadow-sm">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div>
            <div className="flex items-center space-x-2">
              <FontAwesomeIcon icon={faCalendar} className="w-5 h-5 text-indigo-400" />
              <h1 className="text-xl font-bold text-(--cabms-text-primary) tracking-tight">
                Schedule
              </h1>
            </div>
            <p className="text-xs text-(--cabms-text-secondary) mt-1">
              Synthetic preview only. Calendar synchronization and email delivery are simulated.
            </p>
          </div>

          {/* Demo Clock Advance Control (G00-020) */}
          <div className="flex flex-wrap items-center gap-2 cabms-card-subtle p-2 text-xs">
            <div className="flex items-center space-x-1.5 text-(--cabms-text-secondary)">
              <FontAwesomeIcon icon={faClock} className="w-3.5 h-3.5 text-amber-400" />
              <span className="font-mono text-(--cabms-text-primary) font-bold">{formatBusinessTime(demoClock)}</span>
            </div>
            <div className="flex items-center space-x-1 pl-2 border-l border-slate-800">
              <button
                onClick={() => advanceClock(1)}
                className="px-2 py-1 cabms-surface-subtle border cabms-border text-(--cabms-text-primary) rounded text-[11px] font-semibold transition cursor-pointer"
                title="Advance clock by 1 hour"
              >
                +1h
              </button>
              <button
                onClick={() => advanceClock(2)}
                className="px-2 py-1 cabms-surface-subtle border cabms-border text-(--cabms-text-primary) rounded text-[11px] font-semibold transition cursor-pointer"
                title="Advance clock by 2 hours (triggers 2hr reminders)"
              >
                +2h
              </button>
              <button
                onClick={() => advanceClock(24)}
                className="px-2 py-1 bg-sky-900/60 hover:bg-sky-800 text-sky-200 border border-sky-700 rounded text-[11px] font-semibold transition cursor-pointer"
                title="Advance clock by 24 hours"
              >
                +24h
              </button>
            </div>
          </div>
        </div>

        {/* Date Selector Pills */}
        <CalendarDays days={['2026-11-01','2026-11-02','2026-11-03','2026-11-04']} selectedDay={selectedDay} setSelectedDay={setSelectedDay}/>
        {/* Calendar Mappings Status & Simulated Error Recovery */}
        <div className="mt-4 pt-4 border-t cabms-border space-y-3 text-xs">
          <div className="grid grid-cols-2 md:grid-cols-4 gap-2">
            <div className="cabms-card-subtle p-2.5">
              <span className="text-[10px] text-slate-500 uppercase font-bold block">Primary Master Calendar</span>
              <span className="text-(--cabms-text-primary) font-semibold">CABMS Operations Hub</span>
              <div className="text-[10px] text-amber-400 flex items-center gap-1 mt-0.5">
                <FontAwesomeIcon icon={faClock} className="w-3 h-3" /> Calendar integration pending
              </div>
            </div>

            {Object.entries(brands).map(([brandId, b], index) => (
              <div key={brandId} className="cabms-card-subtle p-2.5">
                <span className="text-[10px] text-slate-500 uppercase font-bold block">Calendar Map #{index + 1}</span>
                <span className="font-semibold" style={{ color: b.accentColor || b.primaryColor }}>{b.calendarMappingName}</span>
                <div className="text-[10px] text-emerald-400 flex items-center gap-1 mt-0.5">
                  <FontAwesomeIcon icon={faCircleCheck} className="w-3 h-3" /> Synced
                </div>
              </div>
            ))}
          </div>
        </div>
      </div>

      {/* Daily Dispatch Agenda View */}
      <div className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-bold text-(--cabms-text-primary) uppercase tracking-wider flex items-center space-x-2">
            <FontAwesomeIcon icon={faCalendarDays} className="w-4 h-4 cabms-brand-icon" />
            <span>
              Agenda for {formatBusinessCalendarDate(selectedDay, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })}
            </span>
          </h2>
          <span className="text-xs text-(--cabms-text-secondary)">
            {scheduledJobs.length} work order(s) scheduled
          </span>
        </div>

        {scheduledJobs.length === 0 ? (
          <div className="cabms-card p-8 text-center text-(--cabms-text-secondary) text-xs">
            No technician appointments scheduled for this day. Switch dates above or advance the demo clock.
          </div>
        ) : (
          <div className="space-y-4">
            {scheduledJobs.map(job => (
              <div
                key={job.id}
                className={`cabms-card p-5 space-y-4 hover:border-(--cabms-border-focus) transition ${
                  job.appointmentStatus === 'CANCELLED'
                    ? 'border-(--cabms-badge-danger-border)'
                    : ''
                }`}
              >
                {/* Cancelled Appointment Alert Banner (Active Jobs Only) */}
                {job.status !== 'COMPLETED' && job.status !== 'CANCELLED' && job.appointmentStatus === 'CANCELLED' && (
                  <div className="cabms-badge-danger rounded-lg p-3 text-xs flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center space-x-2">
                      <FontAwesomeIcon icon={faCircleXmark} className="w-4 h-4 text-red-400 shrink-0" />
                      <span>
                        <strong>Visit Cancelled</strong> — Customer reminders have been suppressed. Work order remains open for rescheduling.
                      </span>
                    </div>
                    <button
                      onClick={() => {
                        setRescheduleTarget(job);
                        setNewDate(job.scheduledDate || '2026-11-03');
                        setNewTime(job.scheduledTime || '09:00');
                      }}
                      className="px-2.5 py-1 bg-red-900 hover:bg-red-800 text-white font-bold text-[11px] rounded transition cursor-pointer"
                    >
                      Reschedule Now
                    </button>
                  </div>
                )}

                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                  <div className="flex min-w-0 items-start space-x-3">
                    <div className="cabms-card-subtle p-2.5 rounded-lg text-center shrink-0">
                      <FontAwesomeIcon icon={faClock} className="w-4 h-4 text-amber-400 mx-auto" />
                      <span className="font-mono text-xs font-bold text-(--cabms-text-primary) block mt-1">
                        {job.scheduledTime}
                      </span>
                      <span className="text-[10px] text-slate-500">{job.estimatedDurationHours}h duration</span>
                    </div>

                    <div className="min-w-0 flex-1">
                      <div className="flex min-w-0 flex-wrap items-center gap-2">
                        <span className="font-mono text-xs font-bold text-amber-400">{job.id}</span>
                        <span className="text-(--cabms-text-primary) font-bold text-sm md:text-base">{job.title}</span>
                        <span
                          className="text-[10px] font-bold px-1.5 py-0.5 rounded text-white"
                          style={{ backgroundColor: brands[job.brandId]?.primaryColor }}
                        >
                          {brands[job.brandId]?.name}
                        </span>
                        {job.appointmentStatus && job.appointmentStatus !== 'SCHEDULED' && (
                          <span
                            className={`text-[10px] font-bold px-1.5 py-0.5 rounded ${
                              job.appointmentStatus === 'CANCELLED'
                                ? 'bg-red-950 text-red-400 border border-red-800'
                                : 'bg-sky-950 text-sky-400 border border-sky-800'
                            }`}
                          >
                            {job.appointmentStatus}
                          </span>
                        )}
                      </div>
                      <div className="text-xs text-(--cabms-text-secondary) mt-1 flex flex-wrap items-center gap-3">
                        <span className="flex items-center gap-1">
                          <FontAwesomeIcon icon={faUser} className="w-3.5 h-3.5 text-slate-500" />
                          {job.siteContact} ({job.sitePhone})
                        </span>
                        <span>•</span>
                        <span className="flex items-center gap-1 text-sky-400">
                          Tech: {job.assignedTechName || 'Unassigned'}
                        </span>
                        <span>•</span>
                        <span className="font-mono text-[11px] text-slate-500">
                          Calendar: {job.calendarMapping || 'Fleet Calendar'} ({job.calendarSyncStatus || 'SYNCED'})
                        </span>
                      </div>
                    </div>
                  </div>

                  {/* Actions: Reschedule, Cancel, Open Job */}
                  <div className="flex flex-wrap items-center gap-2 self-start sm:self-center">
                    {/* FC-10: Hide reschedule / re-book controls for terminal jobs (COMPLETED or CANCELLED) */}
                    {job.status !== 'COMPLETED' && job.status !== 'CANCELLED' ? (
                      <>
                        <button
                          onClick={() => {
                            setRescheduleTarget(job);
                            setNewDate(job.scheduledDate || '2026-11-03');
                            setNewTime(job.scheduledTime || '09:00');
                          }}
                          className="px-2.5 py-1.5 cabms-surface-subtle border cabms-border text-(--cabms-text-primary) text-xs font-semibold rounded-lg transition cursor-pointer flex items-center space-x-1"
                        >
                          <FontAwesomeIcon icon={faRotateLeft} className="w-3.5 h-3.5 text-sky-400" />
                          <span>{job.appointmentStatus === 'CANCELLED' ? 'Re-book Visit' : 'Reschedule'}</span>
                        </button>

                        {job.appointmentStatus !== 'CANCELLED' && (
                          <button
                            onClick={() => setCancelTarget(job)}
                            className="px-2.5 py-1.5 bg-red-950/40 hover:bg-red-900/60 text-red-300 border border-red-800/60 text-xs font-semibold rounded-lg transition cursor-pointer flex items-center space-x-1"
                          >
                            <FontAwesomeIcon icon={faCircleXmark} className="w-3.5 h-3.5" />
                            <span>Cancel Visit</span>
                          </button>
                        )}
                      </>
                    ) : (
                      <span className="px-2 py-0.5 rounded text-[11px] font-mono font-semibold cabms-surface-subtle border cabms-border text-(--cabms-text-secondary)">
                        Closed ({job.status})
                      </span>
                    )}

                    <button
                      onClick={() => {
                        setSelectedJobId(job.id);
                        setActiveTab('jobs');
                      }}
                      className="px-3 py-1.5 bg-amber-600 hover:bg-amber-500 text-slate-950 text-xs font-bold rounded-lg transition cursor-pointer"
                    >
                      View Job Details
                    </button>
                  </div>
                </div>

                {/* Site Address & Safe Google Maps Demonstration Link (G00-023) */}
                <div className="cabms-card-subtle p-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs">
                  <div className="flex items-center space-x-2 text-(--cabms-text-secondary)">
                    <FontAwesomeIcon icon={faLocationDot} className="w-4 h-4 text-red-400 shrink-0" />
                    <div>
                      <span className="text-(--cabms-text-secondary) text-[11px] block">Job Installation Site:</span>
                      <span className="text-(--cabms-text-primary) font-medium">{job.siteAddress}</span>
                    </div>
                  </div>

                  {/* Safe Public Demo Destination Link: Sydney Opera House strictly per specification */}
                  <a
                    href="https://www.google.com/maps/dir/?api=1&destination=Sydney+Opera+House"
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-slate-800 hover:bg-slate-700 text-sky-300 border border-slate-700 rounded-lg font-semibold text-xs transition cursor-pointer self-start sm:self-center"
                    title="Opens safe public Google Maps navigation example"
                  >
                    <FontAwesomeIcon icon={faArrowUpRightFromSquare} className="w-3.5 h-3.5" />
                    <span>Open in Google Maps (Safe Public Destination Preview)</span>
                  </a>
                </div>

                {/* Scheduled Reminders & Suppression Log (G00-019, G00-041) */}
                {job.reminders.length > 0 && (
                  <div className="pt-2 border-t border-slate-800/80 text-xs space-y-1.5">
                    <span className="text-[11px] font-bold text-(--cabms-text-secondary) uppercase tracking-wider flex items-center space-x-1">
                      <FontAwesomeIcon icon={faBell} className="w-3 h-3 text-amber-400" />
                      <span>Automated Email Reminders & Suppression History</span>
                    </span>
                    <div className="space-y-1">
                      {job.reminders.map(rem => (
                        <div
                          key={rem.id}
                          className={`p-2 rounded flex items-center justify-between text-[11px] font-mono ${
                            rem.suppressed
                              ? 'bg-red-950/30 text-red-300 border border-red-900/40 line-through'
                              : rem.delivered
                              ? 'bg-emerald-950/30 text-emerald-300 border border-emerald-900/40'
                              : 'cabms-surface-subtle border cabms-border text-(--cabms-text-secondary)'
                          }`}
                        >
                          <div>
                            <span className="font-bold">{rem.type}</span> • Scheduled for {rem.scheduledFor} (Email)
                            {rem.suppressionReason && (
                              <span className="text-red-400 block no-underline font-sans mt-0.5 font-normal">
                                ↳ Suppressed: {rem.suppressionReason}
                              </span>
                            )}
                          </div>
                          <div>
                            {rem.suppressed ? (
                              <span className="no-underline text-red-400 font-bold">SUPPRESSED</span>
                            ) : rem.delivered ? (
                              <span className="text-emerald-400 font-bold">SENT</span>
                            ) : (
                              <span className="px-2 py-0.5 rounded text-[10px] font-bold cabms-surface-subtle border cabms-border text-(--cabms-text-secondary)">
                                QUEUED
                              </span>
                            )}
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Reschedule Modal */}
      {rescheduleTarget && (
        <div className="fixed inset-0 z-50 bg-slate-950/80 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="cabms-card max-w-md w-full p-6 shadow-2xl space-y-4">
            <h3 className="text-base font-bold text-(--cabms-text-primary) flex items-center space-x-2">
              <FontAwesomeIcon icon={faRotateLeft} className="w-5 h-5 text-sky-400" />
              <span>Reschedule Appointment ({rescheduleTarget.id})</span>
            </h3>

            <p className="text-xs text-(--cabms-text-secondary)">
              Rescheduling recalculates reminder lead times (2h & 24h prior) and marks earlier scheduled reminders as suppressed.
            </p>

            <form onSubmit={handleRescheduleSubmit} className="space-y-3 text-xs">
              <div>
                <DatePicker id="reschedule-appointment-date" label="New Appointment Date" value={newDate} required allowClear onChange={value => { setNewDate(value); setRescheduleDateError(''); }} className="text-xs" />
                {rescheduleDateError && <p role="alert">{rescheduleDateError}</p>}
              </div>

              <div>
                <label className="block text-(--cabms-text-secondary) font-semibold mb-1">New Scheduled Time</label>
                <input
                  type="time"
                  required
                  value={newTime}
                  onChange={e => setNewTime(e.target.value)}
                  className="w-full p-2 cabms-input rounded text-(--cabms-text-primary) focus:outline-none focus:border-sky-500"
                />
              </div>

              <div className="flex items-center justify-end space-x-2 pt-3 border-t border-slate-800">
                <button
                  type="button"
                  onClick={() => setRescheduleTarget(null)}
                  className="px-4 py-2 cabms-surface-subtle border cabms-border text-(--cabms-text-secondary) rounded font-semibold transition cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="px-4 py-2 bg-sky-600 hover:bg-sky-500 text-white rounded font-bold transition shadow-sm cursor-pointer"
                >
                  Confirm Reschedule
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Cancel Modal */}
      {cancelTarget && (
        <div className="fixed inset-0 z-50 bg-slate-950/80 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="cabms-card border-red-900/60 max-w-md w-full p-6 shadow-2xl space-y-4">
            <h3 className="text-base font-bold text-(--cabms-text-primary) flex items-center space-x-2">
              <FontAwesomeIcon icon={faCircleXmark} className="w-5 h-5 text-red-400" />
              <span>Cancel Appointment ({cancelTarget.id})</span>
            </h3>

            <p className="text-xs text-(--cabms-text-secondary)">
              Cancelling appointment marks the visit as cancelled and invalidates all queued reminders with clear suppression notices.
            </p>

            <form onSubmit={handleCancelSubmit} className="space-y-3 text-xs">
              <div>
                <label className="block text-(--cabms-text-secondary) font-semibold mb-1">Reason for Cancellation</label>
                <textarea
                  required
                  rows={3}
                  value={cancelReason}
                  onChange={e => setCancelReason(e.target.value)}
                  className="w-full p-2 cabms-input rounded text-(--cabms-text-primary) focus:outline-none focus:border-red-500"
                />
              </div>

              <div className="flex items-center justify-end space-x-2 pt-3 border-t border-slate-800">
                <button
                  type="button"
                  onClick={() => setCancelTarget(null)}
                  className="px-4 py-2 cabms-surface-subtle border cabms-border text-(--cabms-text-secondary) rounded font-semibold transition cursor-pointer"
                >
                  Go Back
                </button>
                <button
                  type="submit"
                  className="px-4 py-2 bg-red-600 hover:bg-red-500 text-white rounded font-bold transition shadow-sm cursor-pointer"
                >
                  Confirm Cancellation
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};

function CalendarDays({days,selectedDay,setSelectedDay}:{days:string[];selectedDay:string;setSelectedDay:(s:string)=>void}){return (        <div className="mt-4 pt-4 border-t border-slate-800 flex items-center justify-between flex-wrap gap-2 text-xs">
          <div className="flex flex-wrap items-center gap-1 cabms-card-subtle p-1">
            {days.map(dateStr => (
              <button
                key={dateStr}
                onClick={() => setSelectedDay(dateStr)}
                aria-pressed={selectedDay===dateStr}
                className={`min-h-control px-3 font-semibold rounded-md transition cursor-pointer ${
                  selectedDay === dateStr
                    ? 'cabms-surface-subtle border cabms-border text-(--cabms-text-primary) shadow-sm'
                    : 'text-(--cabms-text-secondary) hover:text-(--cabms-text-primary)'
                }`}
              >
                {formatBusinessCalendarDate(dateStr, { weekday: 'short', day: 'numeric', month: 'short' })}
              </button>
            ))}
          </div>
          <span className="text-(--cabms-text-secondary) text-xs">
            Viewing appointments for: <strong className="text-(--cabms-text-primary) font-mono">{selectedDay}</strong>
          </span>
        </div>

);}

function isValidCalendarDate(value: string): boolean {
  if (typeof value !== 'string') return false;
  const match = value.trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 1900 || year > 9999 || month < 1 || month > 12 || day < 1 || day > 31) return false;
  const d = new Date(Date.UTC(year, month - 1, day));
  return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day;
}

export function normalizeCalendarDate(value: string, fallback?: string): string {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  if (isValidCalendarDate(trimmed)) return trimmed;
  if (fallback && isValidCalendarDate(fallback.trim())) return fallback.trim();
  const today = businessDay(new Date());
  return isValidCalendarDate(today) ? today : '2026-11-02';
}

export function buildCalendarDays(anchor: string, count = 4, fallback?: string): string[] {
  const base = normalizeCalendarDate(anchor, fallback);
  const [year, month, day] = base.split('-').map(Number);
  return Array.from({ length: count }, (_, i) =>
    new Date(Date.UTC(year, month - 1, day + i)).toISOString().slice(0, 10)
  );
}

export function monthLength(anchor: string): number {
  const [year, month] = normalizeCalendarDate(anchor).split('-').map(Number);
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

export function buildMonthGrid(anchor: string, fallback?: string): string[] {
  const [year, month] = normalizeCalendarDate(anchor, fallback).split('-').map(Number);
  const first = new Date(Date.UTC(year, month - 1, 1));
  const mondayOffset = (first.getUTCDay() + 6) % 7;
  const start = new Date(Date.UTC(year, month - 1, 1 - mondayOffset));
  return Array.from({length:42},(_,index)=>new Date(Date.UTC(start.getUTCFullYear(),start.getUTCMonth(),start.getUTCDate()+index)).toISOString().slice(0,10));
}

export function parseVisitDateTimeIso(dateStr: string, timeStr: string): string | null {
  const cleanDate = typeof dateStr === 'string' ? dateStr.trim() : '';
  const cleanTime = typeof timeStr === 'string' ? timeStr.trim() : '';
  if (!isValidCalendarDate(cleanDate) || !/^([01]\d|2[0-3]):([0-5]\d)$/.test(cleanTime)) {
    return null;
  }
  const timestamp = Date.parse(`${cleanDate}T${cleanTime}:00+10:00`);
  if (!Number.isFinite(timestamp)) return null;
  return new Date(timestamp).toISOString();
}

export { isValidCalendarDate };

function businessDay(time:Date){
 if(Number.isNaN(time.getTime()))return '';
 return new Intl.DateTimeFormat('en-CA',{timeZone:'Australia/Brisbane',year:'numeric',month:'2-digit',day:'2-digit'}).format(time);
}
function localTime(date:string){
 const d=new Date(date);
 if(Number.isNaN(d.getTime()))return '--:--';
 return new Intl.DateTimeFormat('en-GB',{timeZone:'Australia/Brisbane',hour:'2-digit',minute:'2-digit'}).format(d);
}
export function googleEventOverlapsBusinessDay(event:GoogleCalendarReadEvent,day:string){
 if(!isValidCalendarDate(day))return false;
 if('all_day'in event&&event.all_day)return event.start_date<=day&&day<event.end_date;
 if(!('starts_at'in event))return false;
 const dayStart=Date.parse(`${day}T00:00:00+10:00`),dayEnd=dayStart+86_400_000;
 const start=Date.parse(event.starts_at),end=Date.parse(event.ends_at);
 return Number.isFinite(start)&&Number.isFinite(end)&&start<dayEnd&&end>dayStart;
}
export function googleEventTimeLabel(event:GoogleCalendarReadEvent,day:string){
 if('all_day'in event&&event.all_day)return 'All day';
 if(!('starts_at'in event))return 'All day';
 const dayStart=Date.parse(`${day}T00:00:00+10:00`),dayEnd=dayStart+86_400_000;
 const start=Date.parse(event.starts_at),end=Date.parse(event.ends_at);
 const startLabel=start<dayStart?'Continues':localTime(event.starts_at);
 const endLabel=end>dayEnd?'Continues':localTime(event.ends_at);
 return `${startLabel} – ${endLabel}`;
}
function PersistentCalendar({workspace,onJob,onVisitSaved,initialJobId,workOrderVersion,initialVisitId,initialAppointment,autoSaveAttempt,businessScope,onStartManualWorkflow,embedded=false}:{workspace:string;onJob?:OpenJob;onVisitSaved?:SavedVisit;initialJobId?:string;workOrderVersion?:number;initialVisitId?:string;initialAppointment?:Pick<ScheduleWorkflowContext,'date'|'time'>;autoSaveAttempt?:AutoSaveAppointmentAttempt;businessScope?:'all'|string;onStartManualWorkflow?:(context:ScheduleWorkflowContext)=>void;embedded?:boolean}){
 const session=useG01Session()!;
 const api=useMemo(()=>jobsClient(session.token),[session.token]);
 const role=session.profile?.memberships.find(m=>m.workspace_id===workspace)?.role;
 const dispatch=!!role&&role!=='technician';
 const [day,setDay]=useState(()=>normalizeCalendarDate(businessDay(new Date()))),[anchor,setAnchor]=useState(day);
 const [calendarView,setCalendarView]=useState<'day'|'week'|'month'>('week');
 const [dateError,setDateError]=useState('');
 const dayCount=calendarView==='day'?1:calendarView==='week'?7:monthLength(anchor);
 const days=calendarView==='month'?buildMonthGrid(anchor,day):buildCalendarDays(anchor,dayCount,day);
 const [visitData,setVisitData]=useState<{key:string;visits:Visit[];jobs:PersistentJob[];staff:{id:string;display_name?:string|null}[];loading:boolean;error:string}>({key:'',visits:[],jobs:[],staff:[],loading:true,error:''});
 const [notice,setNotice]=useState(''),[tick,refresh]=useState(0);
 const [edit,setEdit]=useState<VisitWrite|null>(null),[time,setTime]=useState(''),[date,setDate]=useState(''),[newJobDate,setNewJobDate]=useState(day);
 const [workflowBusiness,setWorkflowBusiness]=useState('');
 const emptyCalendarConfig={mapped:false,provider:null as string|null,enabled:false,syncEnabled:false,liveEnabled:false,writesEnabled:false,calendarId:null as string|null,calendarUrl:undefined as string|undefined,embedUrl:undefined as string|undefined,loading:true,error:null as string|null};
 const [calendarConfig,setCalendarConfig]=useState<{workspace:string}&typeof emptyCalendarConfig>({workspace,...emptyCalendarConfig});
 const currentCalendarConfig=calendarConfig.workspace===workspace?calendarConfig:{workspace,...emptyCalendarConfig};
 const googleRange=useMemo(()=>{
  const base=normalizeCalendarDate(calendarView==='month'?`${anchor.slice(0,7)}-01`:days[0]??day,day);
  const [y,m,d]=base.split('-').map(Number);
  const span=calendarView==='day'?1:calendarView==='week'?7:Math.min(31,monthLength(base));
  const from=base;
  const to=new Date(Date.UTC(y,m-1,d+span)).toISOString().slice(0,10);
  return {from,to};
 },[calendarView,anchor,day,days]);
 const googleScopeKey=`${session.profile?.user.id??''}|${workspace}|${role??''}|${googleRange.from}|${googleRange.to}`;
 const [googleTick,setGoogleTick]=useState(0);
 const googleInFlight=useRef<string|null>(null);
 const [googleState,setGoogleState]=useState<{key:string;status:'idle'|'loading'|'available'|'disabled'|'error';events:GoogleCalendarReadEvent[];lastUpdated:string|null}>({key:googleScopeKey,status:'idle',events:[],lastUpdated:null});
 const currentGoogleState=dispatch&&googleState.key===googleScopeKey?googleState:{key:googleScopeKey,status:dispatch&&currentCalendarConfig.liveEnabled?'loading':'idle',events:[],lastUpdated:null};
 const appliedAppointment=useRef('');
 const autoAppointmentAttempt=useRef('');
 const openOperationKeys=useRef(new Map<string,string>());
 const visitOperationKeys=useRef(new Map<string,string>());
 const [busy,setBusy]=useState(false),[recovery,setRecovery]=useState<JobError|null>(null),latches=useRef(new Set<string>());
 const recoveryIntent=useRef({identity:'',generation:-1});
 const scopeIdentity=`${session.profile?.user.id??''}|${workspace}|${role??''}`;
 const visitRequestKey=`${scopeIdentity}|${tick}|${initialJobId??''}|${workOrderVersion??''}`;
 const currentVisitData=visitData.key===visitRequestKey?visitData:null;
 const visits=currentVisitData?.visits??[];
 const jobs=currentVisitData?.jobs??[];
 const staff=currentVisitData?.staff??[];
 const loading=!currentVisitData||currentVisitData.loading;
 const error=currentVisitData?.error??'';
 const scopeRef=useRef(scopeIdentity);scopeRef.current=scopeIdentity;
 const intentIdentity=`${scopeIdentity}|${initialJobId??''}|${autoSaveAttempt?.identity??''}|${edit?.job_id??''}|${edit?.visit_id??''}`;
 const intentRef=useRef({identity:intentIdentity,generation:0});
 if(intentRef.current.identity!==intentIdentity)intentRef.current={identity:intentIdentity,generation:intentRef.current.generation+1};
 const mounted=useRef(true);
 useEffect(()=>()=>{mounted.current=false;},[]);
 useEffect(()=>{let live=true;setVisitData({key:visitRequestKey,visits:[],jobs:[],staff:[],loading:true,error:''});
  Promise.all([api.visits(workspace),api.list(workspace),dispatch?api.technicians(workspace):Promise.resolve([])]).then(([v,j,t])=>{
   if(live)setVisitData({key:visitRequestKey,visits:v,jobs:j,staff:t,loading:false,error:''});
  }).catch(e=>{if(live)setVisitData({key:visitRequestKey,visits:[],jobs:[],staff:[],loading:false,error:e.message});});return()=>{live=false;};
 },[api,workspace,session.profile?.user.id,role,dispatch,visitRequestKey]);
 useEffect(()=>{
  let live=true;
  setCalendarConfig({workspace,...emptyCalendarConfig});
  const controller=new AbortController();
  let timedOut=false;
  let rejectTimeout:(error:Error)=>void=()=>{};
  const timeoutPromise=new Promise<never>((_resolve,reject)=>{rejectTimeout=reject;});
  const timeout=setTimeout(()=>{timedOut=true;controller.abort();rejectTimeout(new Error('Calendar configuration request timed out'));},15000);
  const unavailable=(error:string)=>setCalendarConfig({workspace,...emptyCalendarConfig,loading:false,error});
  const load=async()=>{
   const token=await session.token();
   if(!live||controller.signal.aborted)return null;
   const response=await fetch(buildApiUrl(`/api/v1/workspaces/${encodeURIComponent(workspace)}/calendar-config`),{
    method:'GET',cache:'no-store',signal:controller.signal,headers:{Authorization:`Bearer ${token}`},
   });
   if(!live||controller.signal.aborted)return null;
   if(!response.ok)throw new Error(`HTTP ${response.status}`);
   const data=await response.json() as {mapped?:unknown;provider?:unknown;enabled?:unknown;syncEnabled?:unknown;liveEnabled?:unknown;writesEnabled?:unknown;calendarId?:unknown;calendarUrl?:unknown;embedUrl?:unknown};
   if(!live||controller.signal.aborted)return null;
   return {mapped:data.mapped===true,provider:typeof data.provider==='string'?data.provider:null,enabled:data.enabled===true,syncEnabled:data.syncEnabled===true,liveEnabled:data.liveEnabled===true,writesEnabled:data.writesEnabled===true,calendarId:typeof data.calendarId==='string'?data.calendarId:null,calendarUrl:typeof data.calendarUrl==='string'?data.calendarUrl:undefined,embedUrl:typeof data.embedUrl==='string'?data.embedUrl:undefined,loading:false,error:null};
  };
  void (async()=>{
   try{
    const result=await Promise.race([load(),timeoutPromise]);
    if(live&&!controller.signal.aborted&&result)setCalendarConfig({workspace,...result});
   }catch(error){if(live&&(timedOut||!controller.signal.aborted)){const message=timedOut?'Calendar configuration request timed out':error instanceof Error&&/^HTTP \d+$/.test(error.message)?error.message:'Calendar configuration unavailable';unavailable(message);}}
   finally{clearTimeout(timeout);}
  })();
  return()=>{live=false;clearTimeout(timeout);controller.abort();};
 },[workspace,session.token]);
 useEffect(()=>{
  if(!dispatch||currentCalendarConfig.loading||!currentCalendarConfig.liveEnabled||!['solarcell','smart_home','cctv'].includes(workspace)){
   setGoogleState({key:googleScopeKey,status:currentCalendarConfig.loading?'idle':'disabled',events:[],lastUpdated:null});
   return;
  }
  let live=true;
  googleInFlight.current=googleScopeKey;
  setGoogleState(prev=>({key:googleScopeKey,status:'loading',events:prev.key===googleScopeKey?prev.events:[],lastUpdated:prev.key===googleScopeKey?prev.lastUpdated:null}));
  readGoogleCalendar(workspace,googleRange.from,googleRange.to,session.token).then(result=>{
   if(!live)return;
   setGoogleState(prev=>({key:googleScopeKey,status:result.status,events:result.status==='available'?result.events:result.status==='disabled'?[]:(prev.key===googleScopeKey?prev.events:[]),lastUpdated:result.status==='available'?new Date().toLocaleTimeString('en-AU',{hour:'2-digit',minute:'2-digit',second:'2-digit'}):result.status==='disabled'?null:(prev.key===googleScopeKey?prev.lastUpdated:null)}));
  }).catch(()=>{
   if(!live)return;
   setGoogleState(prev=>({key:googleScopeKey,status:'error',events:prev.key===googleScopeKey?prev.events:[],lastUpdated:prev.key===googleScopeKey?prev.lastUpdated:null}));
  }).finally(()=>{if(googleInFlight.current===googleScopeKey)googleInFlight.current=null;});
  return()=>{live=false;};
 },[dispatch,currentCalendarConfig.loading,currentCalendarConfig.liveEnabled,workspace,googleRange.from,googleRange.to,googleScopeKey,session.token,tick,googleTick]);
 useEffect(()=>{
  if(!dispatch||!currentCalendarConfig.liveEnabled||!['solarcell','smart_home','cctv'].includes(workspace))return;
  const id=setInterval(()=>{if(typeof document==='undefined'||document.visibilityState==='visible')setGoogleTick(n=>n+1);},45000);
  const onVisible=()=>{if(document.visibilityState==='visible')setGoogleTick(n=>n+1);};
  if(typeof document!=='undefined')document.addEventListener('visibilitychange',onVisible);
  return()=>{clearInterval(id);if(typeof document!=='undefined')document.removeEventListener('visibilitychange',onVisible);};
 },[dispatch,currentCalendarConfig.liveEnabled,workspace]);
 useEffect(()=>{
  if(!initialVisitId)return;
  const visit=visits.find(item=>item.visit_id===initialVisitId);
  if(!visit)return;
  const visitDay=normalizeCalendarDate(businessDay(new Date(visit.starts_at)),day);
  setDay(visitDay);setAnchor(visitDay);
 },[initialVisitId,visits,workspace]);
 const schedulable=jobs.filter(j=>(j.status==='OPEN'||(j.status==='DRAFT'&&j.workflow_kind==='MANUAL'))&&staff.some(t=>t.id===j.assignee_id));
 useEffect(()=>{
  if(!initialAppointment||loading||!isValidCalendarDate(initialAppointment.date)||!/^([01]\d|2[0-3]):[0-5]\d$/.test(initialAppointment.time))return;
  const key=`${initialJobId??''}|${initialAppointment.date}|${initialAppointment.time}`;
  if(appliedAppointment.current===key&&(!initialJobId||!autoSaveAttempt||edit?.job_id===initialJobId||autoAppointmentAttempt.current===autoSaveAttempt.identity))return;
  setDay(initialAppointment.date);setAnchor(initialAppointment.date);setDate(initialAppointment.date);setTime(initialAppointment.time);setNewJobDate(initialAppointment.date);
  if(!initialJobId){appliedAppointment.current=key;return;}
  const job=schedulable.find(item=>item.id===initialJobId);
  if(!job)return;
  appliedAppointment.current=key;
  const visitId=autoSaveAttempt?.jobId===job.id?autoSaveAttempt.visitId:generateUuid();
  if(autoSaveAttempt?.jobId===job.id)visitOperationKeys.current.set(visitId,autoSaveAttempt.key);
  setDateError('');
  setEdit({visit_id:visitId,version:1,job_id:job.id,technician_id:job.assignee_id??'',starts_at:'',duration_minutes:60,status:'SCHEDULED',reason:''});
 },[initialAppointment?.date,initialAppointment?.time,initialJobId,autoSaveAttempt?.identity,loading,schedulable,edit?.job_id]);
 useEffect(()=>{
  if(!initialJobId||!edit||edit.job_id===initialJobId)return;
  setEdit(null);setRecovery(null);setNotice('');
 },[initialJobId,edit?.job_id]);
 const selectedJob=jobs.find(j=>j.id===edit?.job_id);
 const eligible=staff.find(t=>t.id===selectedJob?.assignee_id);
 const activeAutoAttempt=autoSaveAttempt&&autoSaveAttempt.workspaceId===workspace&&autoSaveAttempt.actorId===session.profile?.user.id&&autoSaveAttempt.role===role&&
  autoSaveAttempt.jobId===edit?.job_id&&autoSaveAttempt.visitId===edit?.visit_id&&edit?.version===1?autoSaveAttempt:undefined;
 const shiftAnchor=(deltaDays:number)=>{
  const base=normalizeCalendarDate(anchor,day);
  const [y,m,d]=base.split('-').map(Number);
  const next=calendarView==='month'?new Date(Date.UTC(y,m-1+deltaDays,1)).toISOString().slice(0,10):new Date(Date.UTC(y,m-1,d+deltaDays)).toISOString().slice(0,10);
  setDateError('');setDay(next);setAnchor(next);
 };
 const changeCalendarView=(next:'day'|'week'|'month')=>{setCalendarView(next);setAnchor(day);};
 const start=(v?:Visit,cancel=false)=>{
  setNotice('');setDate(v?normalizeCalendarDate(businessDay(new Date(v.starts_at)),day):day);setTime(v?localTime(v.starts_at):'09:00');
  const first=initialJobId?schedulable.find(j=>j.id===initialJobId):schedulable[0];
  setEdit({visit_id:v?.visit_id??generateUuid(),version:(v?.version??0)+1,job_id:v?.job_id??first?.id??'',
   technician_id:(v?(cancel?v.technician_id:jobs.find(j=>j.id===v.job_id)?.assignee_id):first?.assignee_id)??'',
   starts_at:v?.starts_at??'',duration_minutes:v?.duration_minutes??60,status:cancel?'CANCELLED':'SCHEDULED',reason:''});
 };
  const saved=()=>{
   if(edit)onVisitSaved?.({visit_id:edit.visit_id,job_id:edit.job_id,workspace_id:workspace});
  if(edit?.status==='SCHEDULED'&&isValidCalendarDate(date)){
   setDateError('');
   setDay(date);
   setAnchor(date);
  }
  setEdit(null);setRecovery(null);setNotice('Visit saved.');refresh(n=>n+1);
 };
 const submit=async(e:React.FormEvent)=>{e.preventDefault();if(!edit||loading)return;
  if(embedded&&initialJobId&&edit.job_id!==initialJobId){setNotice('This visit belongs to a different work order. Refresh the current work order before scheduling.');return;}
  const attemptToken=activeAutoAttempt?.identity??`${workspace}|${edit.job_id}|${edit.visit_id}`;
  let startsAt=edit.starts_at;
  if(edit.status!=='CANCELLED'){
   const parsed=parseVisitDateTimeIso(date,time);
   if(!parsed){setDateError('Choose a valid visit date and time before saving.');setNotice('');return;}
   startsAt=parsed;
  }
  if(latches.current.has(attemptToken))return;
  latches.current.add(attemptToken);
  const capturedIntent=intentRef.current.identity,capturedGeneration=intentRef.current.generation;
  const isCurrentIntent=()=>mounted.current&&scopeRef.current===scopeIdentity&&intentRef.current.identity===capturedIntent&&intentRef.current.generation===capturedGeneration;
  const rawPayload={...edit,starts_at:startsAt};
  const frozen=activeAutoAttempt?frozenAutoVisitPayloads.get(activeAutoAttempt.identity):undefined;
  const payload=frozen??rawPayload;
  if(activeAutoAttempt&&!frozen)frozenAutoVisitPayloads.set(activeAutoAttempt.identity,payload);
  setBusy(true);
  let visitAttempted=false;
  const assertCurrent=()=>{if(!isCurrentIntent())throw new JobError(409,{code:'WORKFLOW_SCOPE_CHANGED',detail:'Work-order selection changed while this visit operation was in progress. The old visit was not continued; check the current work order before retrying.'});};
  try{
   assertCurrent();
   if(payload.status!=='CANCELLED'&&(!eligible||selectedJob?.assignee_id!==payload.technician_id)){
    refresh(n=>n+1);
    throw new Error('The assigned technician changed. Review the work order before saving the appointment.');
   }
   if(selectedJob?.status==='DRAFT'&&selectedJob.workflow_kind==='MANUAL'){
    // The job may have been opened and assigned while this calendar was mounted.
    const latest=await api.detail(workspace,selectedJob.id,isCurrentIntent);
    assertCurrent();
    if(latest.job.id!==selectedJob.id||latest.job.workspace_id!==workspace||latest.job.workflow_kind!=='MANUAL'||
      (latest.job.status!=='DRAFT'&&latest.job.status!=='OPEN')||latest.job.assignee_id!==payload.technician_id||!eligible){
      refresh(n=>n+1);
      throw new Error('The work order or technician changed. Refresh and review the appointment before saving.');
    }
    let currentJob=latest.job;
    if(currentJob.status==='DRAFT'){
     if(currentJob.version!==selectedJob.version){
      refresh(n=>n+1);
      throw new Error('The draft work-order version changed. Review the latest work order before scheduling.');
     }
     let openKey=activeAutoAttempt?.openKey??openOperationKeys.current.get(selectedJob.id);
     if(!openKey){openKey=generateUuid();openOperationKeys.current.set(selectedJob.id,openKey);}
     const opened=await api.openManual(currentJob,openKey,isCurrentIntent);
     assertCurrent();
     if((opened.job_id!==undefined&&opened.job_id!==selectedJob.id)||(opened.status!==undefined&&opened.status!=='OPEN'))throw new Error('The saved manual work order could not be opened for scheduling.');
     const verified=await api.detail(workspace,selectedJob.id,isCurrentIntent);
     assertCurrent();
     const operation=!!opened.operation_id&&verified.history?.some(item=>item.operation_id===opened.operation_id&&item.action==='OPEN');
     if(verified.job.id!==selectedJob.id||verified.job.workspace_id!==workspace||verified.job.workflow_kind!=='MANUAL'||verified.job.status!=='OPEN'||verified.job.assignee_id!==payload.technician_id||!operation)throw new Error('The saved manual work order could not be verified for scheduling. Refresh and try again.');
     currentJob=verified.job;
    }
    setVisitData(prev=>({...prev,jobs:prev.jobs.map(job=>job.id===selectedJob.id&&job.workspace_id===selectedJob.workspace_id?currentJob:job)}));
   }
   let visitKey=visitOperationKeys.current.get(edit.visit_id);
   if(!visitKey){visitKey=generateUuid();visitOperationKeys.current.set(edit.visit_id,visitKey);}
   visitAttempted=true;
   assertCurrent();
   await api.saveVisit(workspace,payload,visitKey,!!activeAutoAttempt,isCurrentIntent);
   if(activeAutoAttempt)frozenAutoVisitPayloads.delete(activeAutoAttempt.identity);
   assertCurrent();
   visitOperationKeys.current.delete(edit.visit_id);saved();
  }
  catch(e){if(!isCurrentIntent())return;setNotice(manualDraftOpenConflictMessage(e)??(e instanceof Error?e.message:'Unable to save visit.'));if(visitAttempted&&e instanceof JobError&&e.reconcile){recoveryIntent.current={identity:capturedIntent,generation:capturedGeneration};setRecovery(e);}if(e instanceof JobError&&e.status===412){if(!activeAutoAttempt)setEdit(null);refresh(n=>n+1);if(activeAutoAttempt&&visitAttempted){void api.visits(workspace,isCurrentIntent).then(rows=>{if(!isCurrentIntent())return;const existing=rows.find(row=>row.visit_id===payload.visit_id);if(existing&&existing.job_id===payload.job_id&&existing.technician_id===payload.technician_id&&existing.starts_at===payload.starts_at&&existing.duration_minutes===payload.duration_minutes&&existing.status===payload.status){frozenAutoVisitPayloads.delete(activeAutoAttempt.identity);visitOperationKeys.current.delete(payload.visit_id);saved();}else setNotice('Visit was not confirmed. The original same-job visit attempt is retained; retry it after reviewing the latest schedule.');}).catch(()=>{if(isCurrentIntent())setNotice('Visit outcome is not confirmed. The original same-job attempt remains available for retry after checking the schedule.');});}}}
  finally{latches.current.delete(attemptToken);setBusy(latches.current.size>0);}
 };
 useEffect(()=>{
  if(!autoSaveAttempt||autoSaveAttempt.workspaceId!==workspace||autoSaveAttempt.actorId!==session.profile?.user.id||autoSaveAttempt.role!==role||autoSaveAttempt.jobId!==initialJobId||!initialJobId||!initialAppointment||initialAppointment.date!==autoSaveAttempt.date||initialAppointment.time!==autoSaveAttempt.time||!edit||edit.job_id!==initialJobId||edit.visit_id!==autoSaveAttempt.visitId||edit.version!==1||loading||!eligible)return;
  const key=autoSaveAttempt.identity;
  if(autoAppointmentAttempt.current===key)return;
  autoAppointmentAttempt.current=key;
  void submit({preventDefault:()=>undefined} as React.FormEvent);
 },[autoSaveAttempt?.identity,autoSaveAttempt?.workspaceId,autoSaveAttempt?.actorId,autoSaveAttempt?.role,autoSaveAttempt?.jobId,initialJobId,initialAppointment?.date,initialAppointment?.time,edit,loading,eligible,workspace,session.profile?.user.id,role,submit]);
 const agenda=visits.filter(v=>businessDay(new Date(v.starts_at))===day&&(!embedded||!initialJobId||v.job_id===initialJobId));
 const googleAgenda=currentGoogleState.status==='available'?currentGoogleState.events.filter(ev=>googleEventOverlapsBusinessDay(ev,day)):[];
 const scheduledCount=agenda.filter(v=>v.status==='SCHEDULED').length;
 const workflowJob=initialJobId?jobs.find(j=>j.id===initialJobId):undefined;
 const workflowJobCanSchedule=!!initialJobId&&schedulable.some(j=>j.id===initialJobId);
 const selectedWorkflowWorkspace=resolveScheduleWorkflowWorkspace(businessScope??workspace,workspace,session.profile?.memberships??[],businessScope==='all'?workflowBusiness||null:workspace);
 return <div className="space-y-6"><p role="note" className="cabms-card p-3 text-sm text-(--cabms-text-secondary)">Persistent workspace visit agenda · Native Google Calendar interface with CABMS visit scheduling. Visits are saved through the authenticated workspace API.</p>
 {initialJobId&&<p role={workflowJobCanSchedule?'status':'alert'} data-testid="manual-workflow-schedule-job-context" className="cabms-card p-3 text-sm text-(--cabms-text-secondary)">{workflowJob?`Complete Job Workflow work order: ${workflowJob.title} · ${workflowJob.id}.`:`Complete Job Workflow work order ${initialJobId} is not available in this workspace.`}{workflowJob&&!workflowJobCanSchedule?' Assign an active eligible technician before scheduling. A saved manual draft will be opened as part of scheduling.':''}</p>}
 <div className="cabms-card p-5 shadow-sm">
 <div className="flex flex-wrap items-center justify-between gap-4">{embedded?<h3 className="text-base font-bold"><FontAwesomeIcon icon={faCalendar}/> Appointment</h3>:<h1 className="text-xl font-bold"><FontAwesomeIcon icon={faCalendar}/> Schedule</h1>}
 <div>
 <div className="flex flex-wrap items-center gap-2 text-xs">
  <div role="group" aria-label="Calendar view" className="flex items-center gap-1">
   <button type="button" aria-pressed={calendarView==='day'} data-testid="calendar-view-day" className="cabms-surface-subtle border cabms-border min-h-control min-w-control px-3 rounded font-semibold cursor-pointer" onClick={()=>changeCalendarView('day')}>Day</button>
   <button type="button" aria-pressed={calendarView==='week'} data-testid="calendar-view-week" className="cabms-surface-subtle border cabms-border min-h-control min-w-control px-3 rounded font-semibold cursor-pointer" onClick={()=>changeCalendarView('week')}>Week</button>
   <button type="button" aria-pressed={calendarView==='month'} data-testid="calendar-view-month" className="cabms-surface-subtle border cabms-border min-h-control min-w-control px-3 rounded font-semibold cursor-pointer" onClick={()=>changeCalendarView('month')}>Month</button>
  </div>
  <button type="button" className="cabms-surface-subtle border cabms-border min-h-control px-3 rounded font-semibold cursor-pointer" aria-label={`Previous ${calendarView}`} onClick={()=>shiftAnchor(calendarView==='month'?-1:-dayCount)}>Previous {calendarView}</button>
  <button type="button" className="cabms-surface-subtle border cabms-border min-h-control px-3 rounded font-semibold cursor-pointer" onClick={()=>{const today=normalizeCalendarDate(businessDay(new Date()));setDateError('');setDay(today);setAnchor(today);setNewJobDate(today);}}>Today</button>
  <button type="button" className="cabms-surface-subtle border cabms-border min-h-control px-3 rounded font-semibold cursor-pointer" aria-label={`Next ${calendarView}`} onClick={()=>shiftAnchor(calendarView==='month'?1:dayCount)}>Next {calendarView}</button>
  <DatePicker id="schedule-calendar-date" label="Calendar date" className="text-xs" min="1900-01-01" max="9999-12-31" value={day} onChange={val=>{if(!isValidCalendarDate(val)){setDateError('Enter a valid 4-digit year date (YYYY-MM-DD).');return;}setDateError('');setDay(val);setAnchor(val);setNewJobDate(val);}}/>
 </div></div></div>
 {dateError&&<p role="alert" className="mt-2 text-xs text-red-400">{dateError}</p>}
 {initialAppointment&&!edit&&<p role="status" data-testid="schedule-restored-appointment-context" className="cabms-card p-3 text-sm text-(--cabms-text-secondary)">Appointment selection restored: {formatBusinessCalendarDate(initialAppointment.date,{weekday:'long',day:'numeric',month:'long'})} at {initialAppointment.time}. Choose an eligible work order before scheduling.</p>}
 {dispatch&&onStartManualWorkflow&&<div className="cabms-card-subtle flex flex-wrap items-end gap-3 p-3" aria-label="Start work order workflow">
  <div className="min-w-56 flex-1"><p className="text-sm font-semibold">Create New Job</p><p className="text-xs text-(--cabms-text-secondary)">Continue in the shared workflow, then return here to schedule the saved visit.</p></div>
  {businessScope==='all'&&<label className="cw-field">Business<select className="cabms-input" aria-label="Business for new job" value={workflowBusiness} onChange={e=>setWorkflowBusiness(e.target.value)}><option value="">Choose an authorized business</option>{session.profile?.memberships.filter(m=>m.role!=='technician').map(m=><option key={m.workspace_id} value={m.workspace_id}>{m.name}</option>)}</select></label>}
  <label className="cw-field">Appointment time <input className="cabms-input" data-testid="schedule-new-job-time" aria-label="Appointment time for new work order" type="time" value={time} disabled={!!edit} onChange={e=>setTime(e.target.value)}/></label>
  <DatePicker id="schedule-new-job-date" label="Appointment date for new work order" className="text-xs" min="1900-01-01" max="9999-12-31" value={newJobDate} allowClear disabled={!!edit} onChange={value=>{setNewJobDate(value);setDateError(isValidCalendarDate(value)?'':'Choose a valid appointment date before creating a work order.');}}/>
  <button type="button" className="cabms-btn-primary min-h-control px-4" disabled={!selectedWorkflowWorkspace||!!edit||!isValidCalendarDate(newJobDate)||!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)} onClick={()=>selectedWorkflowWorkspace&&isValidCalendarDate(newJobDate)&&onStartManualWorkflow({workspaceId:selectedWorkflowWorkspace,date:newJobDate,time})}>Create New Job</button>
 </div>}
 {currentCalendarConfig.loading&&<div className="cabms-card p-4 text-center text-(--cabms-text-secondary) text-xs"><p role="status">Loading Google Calendar configuration…</p></div>}
 {!currentCalendarConfig.loading&&currentCalendarConfig.error&&<div className="cabms-card p-4 space-y-2"><p role="alert" className="text-(--cabms-text-secondary) text-xs">{currentCalendarConfig.error} Appointment synchronization: not verified by this view.</p>{currentCalendarConfig.calendarUrl?<a href={currentCalendarConfig.calendarUrl} target="_blank" rel="noopener noreferrer" className="cabms-btn-primary px-3 py-1.5 rounded-lg text-xs font-semibold cursor-pointer">Open in Google Calendar</a>:null}</div>}
 {!currentCalendarConfig.loading&&!currentCalendarConfig.error&&currentCalendarConfig.mapped&&<div className="flex flex-wrap items-center justify-between gap-2 py-2">
  <p role="status" className="text-xs text-(--cabms-text-secondary)">{currentGoogleState.status==='loading'?'Loading Google Calendar events…':currentGoogleState.status==='available'?`Google Calendar: ${currentGoogleState.events.length} event${currentGoogleState.events.length===1?'':'s'} loaded (${googleRange.from} to ${googleRange.to}, Australia/Brisbane).`:currentGoogleState.status==='error'?'Google Calendar events are currently unavailable. Internal CABMS scheduling remains available.':'Google Calendar live read is disabled.'}</p>
 </div>}
 {!currentCalendarConfig.loading&&!currentCalendarConfig.error&&(!currentCalendarConfig.mapped||!currentCalendarConfig.embedUrl)&&<div className="cabms-card p-4 space-y-2"><p role="note" className="text-(--cabms-text-secondary) text-xs">Google Calendar display is not configured for this business.</p>{currentCalendarConfig.calendarUrl?<a href={currentCalendarConfig.calendarUrl} target="_blank" rel="noopener noreferrer" className="cabms-btn-primary px-3 py-1.5 rounded-lg text-xs font-semibold cursor-pointer">Open in Google Calendar</a>:null}</div>}
 {!currentCalendarConfig.loading&&!currentCalendarConfig.error&&<div className="flex flex-wrap items-center justify-between gap-2 text-xs text-(--cabms-text-secondary)"><p>Provider: {currentCalendarConfig.provider??'unavailable'} · Calendar display mapping: {currentCalendarConfig.mapped?'configured':'not configured'} · Sync enabled: {currentCalendarConfig.syncEnabled?'yes':'no'} · Live enabled: {currentCalendarConfig.liveEnabled?'yes':'no'} · Writes enabled: {currentCalendarConfig.writesEnabled?'yes':'no'}. Appointment synchronization: not verified by this view.{currentGoogleState.lastUpdated?` · Last updated: ${currentGoogleState.lastUpdated}`:''}</p>{dispatch&&currentCalendarConfig.liveEnabled&&<button type="button" className="cabms-surface-subtle border cabms-border px-2.5 py-1 rounded text-xs font-semibold cursor-pointer" onClick={()=>setGoogleTick(n=>n+1)}>{currentGoogleState.status==='loading'?'Refreshing...':currentGoogleState.status==='error'?'Retry Google Calendar':'Refresh Google Calendar'}</button>}</div>}
 <div>{calendarView==='month'?<div data-testid="calendar-date-strip" className="mt-3 grid grid-cols-7 gap-1 sm:gap-2" aria-label="Month calendar"><div className="col-span-7 grid grid-cols-7 text-center text-xs font-semibold text-(--cabms-text-secondary)">{['Mon','Tue','Wed','Thu','Fri','Sat','Sun'].map(x=><span key={x} className="py-1">{x}</span>)}</div>{days.map(d=>{const outside=d.slice(0,7)!==anchor.slice(0,7);const dayGoogleEvents=currentGoogleState.events.filter(ev=>googleEventOverlapsBusinessDay(ev,d));const hasVisit=visits.some(v=>businessDay(new Date(v.starts_at))===d&&v.status==='SCHEDULED')||dayGoogleEvents.length>0;return <button key={d} type="button" aria-pressed={d===day} aria-label={formatBusinessCalendarDate(d,{weekday:'long',day:'numeric',month:'long'})} onClick={()=>{setDateError('');setDay(d);setNewJobDate(d);if(outside)setAnchor(d);}} className={`min-h-10 sm:min-h-14 rounded border p-1 text-left text-sm ${d===day?'border-(--cabms-border-focus) bg-(--cabms-surface-selected) font-bold':'border-(--cabms-border) bg-(--cabms-surface-subtle)'} ${outside?'opacity-50':''}`}><span className="block text-center">{Number(d.slice(8,10))}</span>{dayGoogleEvents.slice(0,2).map(ev=><span key={ev.id} className="mt-0.5 hidden sm:block truncate rounded bg-(--cabms-surface) px-1 text-[10px] font-normal leading-tight text-(--cabms-text-secondary)">{googleEventTimeLabel(ev,d)} {ev.title}</span>)}{hasVisit&&<span aria-hidden="true" className="mx-auto mt-0.5 block h-1.5 w-1.5 rounded-full bg-(--cabms-accent)"/>}</button>})}</div>:<div data-testid="calendar-date-strip"><CalendarDays days={days} selectedDay={day} setSelectedDay={d=>{if(isValidCalendarDate(d)){setDateError('');setDay(d);setNewJobDate(d);if(calendarView==='day')setAnchor(d);}}}/></div>}</div>
 </div>
 <section className="space-y-4"><div className="flex flex-wrap items-end justify-between gap-2"><h2 className="text-sm font-bold uppercase tracking-wider"><FontAwesomeIcon icon={faCalendarDays}/> CABMS Visits</h2>
 <DatePicker id="cabms-appointment-date-filter" label="Filter CABMS appointments by date" className="text-xs" min="1900-01-01" max="9999-12-31" value={day} onChange={value=>{if(isValidCalendarDate(value)){setDateError('');setDay(value);setAnchor(value);setNewJobDate(value);}else setDateError('Enter a valid 4-digit year date (YYYY-MM-DD).');}}/>
 {dispatch&&!loading&&!error&&<button className="cabms-card px-3 py-2" disabled={!!edit||!schedulable.length} onClick={()=>start()}>Schedule visit</button>}</div>
 <span className="text-xs text-(--cabms-text-secondary)">{scheduledCount} visit{scheduledCount===1?'':'s'} scheduled</span>
 {dispatch&&!loading&&!error&&!schedulable.length&&<p>Assign an active technician to an open work order to schedule a visit.</p>}
 {loading&&<p role="status">Loading visits...</p>}{error&&<p role="alert">{error} <button onClick={()=>refresh(n=>n+1)}>Retry calendar</button></p>}{!loading&&!error&&agenda.length===0&&googleAgenda.length===0?<p className="cabms-card p-5">No visits scheduled for this day.</p>:<>
 {agenda.map(v=><article className="cabms-card p-4 text-sm" key={v.visit_id}>
 <div className="flex flex-wrap items-center justify-between gap-3"><div><strong>{formatBusinessCalendarDate(businessDay(new Date(v.starts_at)),{day:'numeric',month:'short',year:'numeric'})} · {localTime(v.starts_at)} Queensland · {v.title}</strong><p>Job {v.job_id} · {v.technician} · {v.duration_minutes} min · {v.status==='CANCELLED'?'Cancelled':'Scheduled'}{v.job_status!=='OPEN'&&' · Job '+v.job_status.toLowerCase()}</p></div>
 <div className="flex flex-wrap gap-2">{onJob&&<button type="button" className="cabms-surface-subtle border cabms-border px-3 py-1.5 rounded text-xs font-semibold" onClick={()=>onJob({id:v.job_id,workspace_id:workspace})}>Open Job</button>}{dispatch&&!edit&&v.status==='SCHEDULED'&&v.job_status==='OPEN'&&<><button type="button" className="cabms-surface-subtle border cabms-border px-3 py-1.5 rounded text-xs font-semibold" onClick={()=>start(v)}>Reschedule</button><button type="button" className="cabms-surface-subtle border cabms-border px-3 py-1.5 rounded text-xs font-semibold" onClick={()=>start(v,true)}>Cancel Visit</button></>}</div></div></article>)}
 {googleAgenda.map(ev=><article className="cabms-card p-4 text-sm" key={`google-${ev.id}`} data-testid="google-calendar-event-card">
  <div className="flex flex-wrap items-center justify-between gap-3"><div><strong>{formatBusinessCalendarDate(day,{day:'numeric',month:'short',year:'numeric'})} · {googleEventTimeLabel(ev,day)} Queensland · {ev.title}</strong><p className="text-xs text-(--cabms-text-secondary)">Google Calendar · Read-only</p></div></div>
 </article>)}
 </>}
 </section>
 {!currentCalendarConfig.loading&&!currentCalendarConfig.error&&currentCalendarConfig.mapped&&currentCalendarConfig.embedUrl&&<div className="space-y-2">
  <iframe title={`Google Calendar (${workspace})`} src={currentCalendarConfig.embedUrl} className="w-full h-[520px] rounded-lg border cabms-border bg-white" loading="lazy"/>
  <div className="flex flex-wrap items-center justify-between gap-2">
   <p className="text-xs text-(--cabms-text-secondary)">Private embedding depends on browser Google sign-in and calendar sharing. Use Open in Google Calendar for full native viewing.</p>
   {currentCalendarConfig.calendarUrl?<a href={currentCalendarConfig.calendarUrl} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1.5 cabms-surface-subtle border cabms-border px-3 py-1.5 rounded-lg text-xs font-semibold cursor-pointer"><FontAwesomeIcon icon={faArrowUpRightFromSquare} className="w-3 h-3"/> Open in Google Calendar</a>:null}
  </div>
 </div>}
 {notice&&<p role="status">{notice}</p>}
 {autoSaveAttempt&&initialAppointment&&initialJobId&&!loading&&!error&&!edit&&!visits.some(v=>v.job_id===initialJobId&&v.status==='SCHEDULED')&&<p role="status">Work order saved; appointment not scheduled because no eligible technician is assigned. Assign an eligible technician, then retry scheduling for this same work order. <button type="button" disabled={busy} onClick={()=>refresh(n=>n+1)}>Refresh and retry same work order</button></p>}
 {recovery&&recoveryIntent.current.identity===intentRef.current.identity&&recoveryIntent.current.generation===intentRef.current.generation&&<button disabled={busy} onClick={async()=>{
  const capturedRecovery={...recoveryIntent.current};
  const isCurrentRecovery=()=>mounted.current&&scopeRef.current===scopeIdentity&&intentRef.current.identity===capturedRecovery.identity&&intentRef.current.generation===capturedRecovery.generation;
  if(!isCurrentRecovery())return;
  setBusy(true);
  try{await recovery.reconcile!();if(isCurrentRecovery())saved();}
  catch(e){
   if(!isCurrentRecovery())return;
   if(e instanceof JobError && (e.status===401 || e.status===403)){
    setNotice('Authentication expired or access denied. Sign in again and check the visit receipt before retrying.');
   }else if(isConfirmedRejection(e)){
    setRecovery(null);setEdit(null);refresh(n=>n+1);
    setNotice(e instanceof Error?e.message:'The visit change was rejected.');
   }else setNotice('Visit outcome still unknown. Check the receipt again.');
  }finally{if(isCurrentRecovery())setBusy(latches.current.size>0);}
 }}>Check visit receipt</button>}
 {edit&&<form className="cabms-card p-5" onSubmit={submit}><fieldset className="grid gap-3" disabled={busy||loading||!!recovery}><legend>{edit.status==='CANCELLED'?'Cancel visit':edit.version===1?'Schedule visit':'Reschedule visit'}</legend>
 {!(embedded&&initialJobId)&&<label>Work order <select className="cabms-input" aria-label="Work order" disabled={edit.version!==1} value={edit.job_id} onChange={e=>{const job=schedulable.find(j=>j.id===e.target.value);if(job)setEdit({...edit,job_id:job.id,technician_id:job.assignee_id??''});}}>{(edit.version===1?schedulable:jobs.filter(j=>j.id===edit.job_id)).map(j=><option key={j.id} value={j.id}>{j.id} — {j.title}</option>)}</select></label>}
 <label>Visit technician <input className="cabms-input" readOnly value={edit.status==='CANCELLED'?(visits.find(v=>v.visit_id===edit.visit_id)?.technician??''):eligible?technicianDisplayLabel(eligible.display_name):'No eligible technician assigned'}/></label>
 <DatePicker id="visit-date" label="Visit date" min="1900-01-01" max="9999-12-31" required allowClear disabled={edit.status==='CANCELLED'||!!activeAutoAttempt} value={date} onChange={value=>{setDate(value);setDateError('');}}/>
 <label>Visit time (Queensland) <input className="cabms-input" type="time" required disabled={edit.status==='CANCELLED'||!!activeAutoAttempt} value={time} onChange={e=>setTime(e.target.value)}/></label>
 <label>Duration (minutes) <input className="cabms-input" type="number" min={1} max={1440} required disabled={edit.status==='CANCELLED'||!!activeAutoAttempt} value={edit.duration_minutes||''} onChange={e=>setEdit({...edit,duration_minutes:Number(e.target.value)})}/></label>
 {edit.status==='CANCELLED'&&<label>Cancellation reason <input className="cabms-input" required maxLength={1000} value={edit.reason} onChange={e=>setEdit({...edit,reason:e.target.value})}/></label>}
 <div className="flex gap-2"><button type="submit" className="cabms-btn-primary px-3 py-1.5 rounded-lg text-xs font-semibold cursor-pointer" disabled={edit.status!=='CANCELLED'&&!eligible}>{activeAutoAttempt&&autoAppointmentAttempt.current===activeAutoAttempt.identity?'Retry visit':'Save visit'}</button>{!activeAutoAttempt&&<button type="button" className="cabms-surface-subtle border cabms-border px-3 py-1.5 rounded-lg text-xs cursor-pointer" onClick={()=>{setDateError('');setEdit(null);}}>Discard changes</button>}</div></fieldset></form>}</div>;
}
