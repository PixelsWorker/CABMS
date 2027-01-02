import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { JSDOM } from 'jsdom';
import { isValidCalendarDate } from '../src/views/ScheduleView.tsx';
import { CabmsProvider, useCabms } from '../src/context/CabmsContext.tsx';
import { ScheduleView } from '../src/views/ScheduleView.tsx';

const schedule = readFileSync(new URL('../src/views/ScheduleView.tsx', import.meta.url), 'utf8');
const forms = readFileSync(new URL('../src/components/FormLibrary.tsx', import.meta.url), 'utf8');

test('schedule date-only controls use DatePicker and preserve ISO date handlers and constraints', () => {
  assert.doesNotMatch(schedule, /type="date"/);
  for (const id of [
    'reschedule-appointment-date',
    'schedule-calendar-date',
    'schedule-new-job-date',
    'cabms-appointment-date-filter',
    'visit-date',
  ]) {
    assert.match(schedule, new RegExp(`<DatePicker id="${id}"`));
  }
  // Schedule's persistent visit editor must keep the shared picker constraints
  // and disable it for cancelled/auto-save attempts.
  assert.match(schedule, /<DatePicker id="visit-date"[^>]*min="1900-01-01" max="9999-12-31" required allowClear disabled=\{edit\.status==='CANCELLED'\|\|!!activeAutoAttempt\}/);
  assert.match(schedule, /<DatePicker id="schedule-new-job-date"[^>]*allowClear disabled=\{!!edit\}/);
  // Picker popup bounds, disabled/readOnly transitions, and ISO callback behavior
  // are exercised by the mounted interactions in date_picker.test.ts.
  assert.equal(isValidCalendarDate('2024-02-29'), true);
  assert.equal(isValidCalendarDate('2023-02-29'), false);
  assert.equal(isValidCalendarDate('1899-12-31'), false);
  assert.equal(isValidCalendarDate('2024-03-01T00:00:00Z'), false);
});

test('form DATE answers and DATE condition values use the reusable ISO-date picker', () => {
  assert.doesNotMatch(forms, /type=\{[^}]*\?['"]date['"]/);
  assert.match(forms, /if \(field\.type==='DATE'\) return <DatePicker id=\{id\} label=\{field\.label\}[^>]*onChange=\{onChange\}/);
  assert.match(forms, /source\.type==='DATE' \? <DatePicker id=\{`condition-value-\$\{i\}-\$\{j\}`\}/);
  assert.match(forms, /<PreviewControl id=\{`form-preview-\$\{i\}-\$\{j\}`\}/);
  assert.match(forms, /field\.type==='DATETIME'\?'datetime-local'/);
});

test('date-only values remain ISO strings in schedule and form change handlers', () => {
  assert.match(schedule, /onChange=\{value=>\{setDate\(value\);setDateError\(''\);\}\}/);
  assert.match(schedule, /onChange=\{value=>\{setNewJobDate\(value\);setDateError\(isValidCalendarDate\(value\)\?''/);
  assert.equal(isValidCalendarDate('2031-07-09'), true, 'schedule accepts an ISO date-only value without timezone conversion');
  assert.equal(isValidCalendarDate('09-07-2031'), false, 'display-formatted dates are not accepted as schedule values');
  assert.match(forms, /onChange=\{onChange\}/);
  assert.match(forms, /equals:value/);
});

test('optional form dates and DATE conditions can be cleared, without nested labels in repeatable rows', () => {
  assert.match(forms, /allowClear=\{!\('required' in field && field\.required\)\}/);
  assert.match(forms, /allowClear className="text-xs" value=\{String\(f\.visible_when\?\.equals/);
  assert.match(forms, /onChange=\{value=>updateField\(i,j,\{visible_when:value \? \{field:source\.key,equals:value\} : undefined\}\)\}/);
  assert.match(forms, /column\.type==='DATE'\?<div key=\{column\.key\}>\{column\.label\}\{control\}<\/div>/);
});

test('schedule reschedule submit validates required date and does not save an empty date', async () => {
  assert.equal(isValidCalendarDate(''), false, 'cleared required date is rejected by the same calendar-date validator');
  assert.equal(isValidCalendarDate('2024-02-30'), false, 'impossible date is rejected before rescheduling');
  assert.equal(isValidCalendarDate('2024-02-29'), true, 'valid date remains eligible for rescheduling');

  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost' });
  const keys = ['window', 'document', 'navigator', 'HTMLElement', 'HTMLInputElement', 'HTMLSelectElement', 'IS_REACT_ACT_ENVIRONMENT'] as const;
  const previous = new Map(keys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const key of keys) Object.defineProperty(globalThis, key, { configurable: true, writable: true,
    value: key === 'IS_REACT_ACT_ENVIRONMENT' ? true : (dom.window as any)[key] });
  (dom.window.HTMLElement.prototype as any).attachEvent = () => {};
  (dom.window.HTMLElement.prototype as any).detachEvent = () => {};
  let observedJobs: ReturnType<typeof useCabms>['jobs'] = [];
  const Probe = () => { observedJobs = useCabms().jobs; return null; };
  const host = dom.window.document.getElementById('root')!;
  const root = createRoot(host);
  try {
    await act(async () => root.render(React.createElement(CabmsProvider, null,
      React.createElement(React.Fragment, null, React.createElement(ScheduleView), React.createElement(Probe)))));
    const reschedule = Array.from(host.querySelectorAll<HTMLButtonElement>('button')).find(button => button.textContent?.trim() === 'Reschedule');
    assert.ok(reschedule, 'synthetic schedule exposes a reschedule action');
    await act(async () => reschedule.click());
    const form = host.querySelector<HTMLFormElement>('form');
    assert.ok(form, 'reschedule modal opens with its required date picker');
    const before = observedJobs.map(job => [job.id, job.scheduledDate]);
    assert.ok(before.length > 0, 'schedule state exposes jobs whose dates can be checked for mutation');
    await act(async () => form.querySelector<HTMLButtonElement>('.cw-date-picker-trigger')?.click());
    const clear = Array.from(form.querySelectorAll<HTMLButtonElement>('button')).find(button => button.textContent?.trim() === 'Clear date');
    assert.ok(clear, 'required reschedule date exposes the clear action so submit validation is testable');
    await act(async () => clear.click());
    await act(async () => form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true })));
    assert.match(host.textContent ?? '', /Choose a valid appointment date before rescheduling/);
    assert.ok(host.querySelector('form'), 'invalid submit keeps the reschedule form open for correction');
    assert.deepEqual(observedJobs.map(job => [job.id, job.scheduledDate]), before,
      'empty required date does not update any scheduled job');
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    for (const key of keys) {
      const descriptor = previous.get(key);
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete (globalThis as Record<string, unknown>)[key];
    }
  }
});

test('DatePicker controls have theme-aware styling outside the compliance wrapper', () => {
  const css = readFileSync(new URL('../src/complianceWork.css', import.meta.url), 'utf8');
  assert.match(css, /DatePicker is also used outside \.cw/);
  assert.match(css, /\.cw-date-picker-control input\{[^}]*background:var\(--cabms-surface\)[^}]*color:var\(--cabms-text-primary\)/);
  assert.match(css, /\.cw-date-picker-popup\{[^}]*background:var\(--cabms-surface\)/);
});
