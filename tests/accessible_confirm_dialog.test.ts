import test from 'node:test';
import assert from 'node:assert/strict';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { JSDOM } from 'jsdom';
import { AccessibleConfirmDialog } from '../src/components/AccessibleConfirmDialog.tsx';

function mountDialog() {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost:3000' });
  Object.defineProperty(globalThis, 'window', { value: dom.window, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'document', { value: dom.window.document, configurable: true, writable: true });
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  const host = dom.window.document.createElement('div');
  dom.window.document.body.append(host);
  const opener = dom.window.document.createElement('button');
  opener.type = 'button';
  opener.textContent = 'Open confirmation';
  host.append(opener);
  const toggle = dom.window.document.createElement('button');
  toggle.type = 'button';
  toggle.textContent = 'Toggle busy';
  host.append(toggle);
  const mountPoint = dom.window.document.createElement('div');
  host.append(mountPoint);
  let confirmed = 0;
  let open = false;
  let busy = false;
  const root = createRoot(mountPoint);
  function render() {
    root.render(React.createElement(AccessibleConfirmDialog, {
        open, title: 'Delete draft?', description: 'This unused draft will be removed.',
        confirmLabel: 'Delete draft', confirmTone: 'danger', busy,
        onConfirm: () => { confirmed++; open = false; render(); }, onCancel: () => { open = false; render(); },
      }));
  }
  opener.addEventListener('click', () => { open = true; render(); });
  toggle.addEventListener('click', () => { busy = !busy; render(); });
  act(() => { render(); });
  return {
    dom, host, opener, get confirmed() { return confirmed; },
    open: () => act(() => { opener.focus(); opener.click(); }),
    close: () => act(() => { root.unmount(); }),
  };
}

test('AccessibleConfirmDialog names destructive action, contains keyboard focus, cancels on Escape and returns focus', () => {
  const mounted = mountDialog(); try {
    mounted.open(); const dialog = mounted.host.querySelector<HTMLElement>('[role="alertdialog"]')!;
    const title = mounted.host.querySelector<HTMLElement>('#' + dialog.getAttribute('aria-labelledby'))!;
    const description = mounted.host.querySelector<HTMLElement>('#' + dialog.getAttribute('aria-describedby'))!;
    const [cancel, confirm] = Array.from(dialog.querySelectorAll('button'));
    assert.equal(title.textContent, 'Delete draft?');
    assert.equal(description.textContent, 'This unused draft will be removed.');
    assert.equal(dialog.getAttribute('aria-modal'), 'true');
    assert.equal(mounted.dom.window.document.activeElement, cancel, 'safe cancel action receives initial focus');

    confirm.focus();
    const forwardTab = new mounted.dom.window.KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
    confirm.dispatchEvent(forwardTab);
    assert.equal(forwardTab.defaultPrevented, true, 'forward Tab is contained at the last control');
    assert.equal(mounted.dom.window.document.activeElement, cancel, 'forward Tab wraps to the first control');
    const reverseTab = new mounted.dom.window.KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true });
    cancel.dispatchEvent(reverseTab);
    assert.equal(reverseTab.defaultPrevented, true, 'Shift+Tab is contained at the first control');
    assert.equal(mounted.dom.window.document.activeElement, confirm, 'Shift+Tab wraps to the last control');

    act(() => { mounted.dom.window.document.dispatchEvent(new mounted.dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); });
    assert.equal(mounted.host.querySelector('[role="alertdialog"]'), null, 'Escape cancels the controlled dialog');
    assert.equal(mounted.dom.window.document.activeElement, mounted.opener, 'focus returns to the opener after close');
  } finally { mounted.close(); mounted.dom.window.close(); }
});

test('AccessibleConfirmDialog confirms once and blocks cancellation while busy', () => {
  const mounted = mountDialog(); try {
    mounted.open(); const dialog = mounted.host.querySelector<HTMLElement>('[role="alertdialog"]')!;
    const confirm = Array.from(dialog.querySelectorAll('button')).find(button => button.textContent === 'Delete draft')!;
    act(() => { confirm.click(); });
    assert.equal(mounted.confirmed, 1);
    assert.equal(mounted.host.querySelector('[role="alertdialog"]'), null);

    mounted.open();
    act(() => { mounted.host.querySelectorAll('button')[1].click(); });
    const busyDialog = mounted.host.querySelector<HTMLElement>('[role="alertdialog"]')!;
    const cancel = Array.from(busyDialog.querySelectorAll('button')).find(button => button.textContent === 'Cancel')!;
    assert.equal(cancel.disabled, true);
    assert.equal(mounted.dom.window.document.activeElement, busyDialog, 'dialog keeps focus during an active confirmation');
    act(() => { mounted.dom.window.document.dispatchEvent(new mounted.dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); });
    assert.ok(mounted.host.querySelector('[role="alertdialog"]'), 'Escape cannot dismiss an in-flight confirmation');
  } finally { mounted.close(); mounted.dom.window.close(); }
});
