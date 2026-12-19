import assert from 'node:assert/strict';
import test from 'node:test';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { JSDOM } from 'jsdom';
import { CabmsProvider, useCabms } from '../src/context/CabmsContext.tsx';
import { JobsView } from '../src/views/JobsView.tsx';

async function withJobsView(run: (
  context: ReturnType<typeof useCabms>,
  container: HTMLDivElement,
  window: JSDOM['window'],
 ) => Promise<void>, onStartManualWorkflow?: (context: { workspaceId: string }) => void) {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost:3000' });
  Object.defineProperty(globalThis, 'window', { value: dom.window, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'document', { value: dom.window.document, configurable: true, writable: true });
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  const container = dom.window.document.createElement('div');
  dom.window.document.body.appendChild(container);
  const root = createRoot(container);
  let current!: ReturnType<typeof useCabms>;
  function Observer() { current = useCabms(); return React.createElement(JobsView, { onStartManualWorkflow }); }

  await act(async () => { root.render(React.createElement(CabmsProvider, null, React.createElement(Observer))); });
  try { await run(currentProxy(), container, dom.window); }
  finally {
    await act(async () => { root.unmount(); });
    dom.window.close();
  }

  function currentProxy() {
    return new Proxy({} as ReturnType<typeof useCabms>, { get: (_, key) => (current as any)[key] });
  }
}

test('JobsView exposes the complete workflow entry point with the active business workspace', async () => {
  let handedOff: { workspaceId: string } | undefined;
  await withJobsView(async (context, container) => {
    const button = Array.from(container.querySelectorAll<HTMLButtonElement>('button'))
      .find(item => item.textContent?.includes('Complete Workflow'));
    assert.ok(button, 'complete workflow action is rendered when the host provides a callback');
    await act(async () => { button!.click(); });
    assert.deepEqual(handedOff, { workspaceId: context.activeBrandId });
    assert.ok(container.querySelector('button')?.textContent?.includes('Complete Workflow'));
  }, context => { handedOff = context; });
});

function setReactInputValue(input: HTMLInputElement, value: string) {
  const props = Object.entries(input).find(([key]) => key.startsWith('__reactProps$'))?.[1] as { onChange?: (event: unknown) => void } | undefined;
  props?.onChange?.({ target: { value } });
}

async function openCreateJobModal(container: HTMLDivElement) {
  const button = Array.from(container.querySelectorAll<HTMLButtonElement>('button'))
    .find(item => item.textContent?.includes('Create New Job'));
  assert.ok(button, 'Create New Job button is available');
  await act(async () => { button.click(); });
}

function findCustomerSearch(container: HTMLDivElement) {
  const input = container.querySelector<HTMLInputElement>('#job-billing-customer-search');
  assert.ok(input, 'searchable billing customer picker is available');
  return input;
}

test('JobsView submits a customer affiliated with the active business after a business switch', async () => {
  await withJobsView(async (context, container, window) => {
    const staleSolarCustomer = context.customers.find(customer => customer.brandAffiliations.length === 1 && customer.brandAffiliations[0] === 'solarcell');
    assert.ok(staleSolarCustomer, 'fixture includes a customer scoped only to the initial business');

    await act(async () => { context.setActiveBrandId('smart_home'); });
    await openCreateJobModal(container);

    const customerSearch = findCustomerSearch(container);
    await act(async () => { setReactInputValue(customerSearch, ''); });
    const foreignResult = Array.from(container.querySelectorAll('[role="option"]')).find(option => option.textContent?.includes(staleSolarCustomer!.name));
    assert.equal(foreignResult, undefined, 'search results remain restricted to the active business');
    const selectedCustomer = context.customers.find(customer => customer.brandAffiliations.includes('smart_home'));
    assert.ok(selectedCustomer, 'selected customer exists');
    if (!selectedCustomer) return;
    await act(async () => { setReactInputValue(customerSearch, selectedCustomer.name); });
    const matchingResult = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="option"]'))
      .find(option => option.textContent?.includes(selectedCustomer.name));
    assert.ok(matchingResult, 'typing a customer name returns a searchable matching result');
    await act(async () => { matchingResult!.click(); });

    const title = container.querySelector<HTMLInputElement>('input[placeholder="e.g. 5kW Solar Array Inverter Replacement"]')!;
    await act(async () => { setReactInputValue(title, 'Smart Home customer mapping regression'); });
    await act(async () => {
      container.querySelector('form')!.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
    });

    const created = context.jobs.find(job => job.title === 'Smart Home customer mapping regression');
    assert.ok(created, 'submitting the form creates the work order');
    assert.equal(created.brandId, 'smart_home', 'created work order uses the active business');
    assert.equal(created.customerId, selectedCustomer.id, 'created work order uses the selected active-business customer');
    assert.ok(selectedCustomer.brandAffiliations.includes(created.brandId), 'created work order customer is affiliated with its business');
  });
});

test('JobsView explains and blocks creation when the active business has no available customers', async () => {
  await withJobsView(async (context, container, window) => {
    const originalAffiliations = context.customers.map(customer => customer.brandAffiliations);
    try {
      context.customers.forEach(customer => { customer.brandAffiliations = []; });
      await act(async () => { context.setActiveBrandId('cctv'); });
      await act(async () => { context.setActiveBrandId('smart_home'); });
      await openCreateJobModal(container);

      assert.match(container.textContent ?? '', /No customers are available for this business/);
      const customerSearch = findCustomerSearch(container);
      assert.equal(customerSearch.value, '', 'empty active business has no selected customer');
      assert.equal(container.querySelectorAll('[role="option"]').length, 0, 'no foreign customer can be selected');

      const submit = Array.from(container.querySelectorAll<HTMLButtonElement>('form button[type="submit"]'))[0];
      assert.ok(submit.disabled, 'work order creation is disabled until a customer is available');
      const jobCount = context.jobs.length;
      const title = container.querySelector<HTMLInputElement>('input[placeholder="e.g. 5kW Solar Array Inverter Replacement"]')!;
      await act(async () => { setReactInputValue(title, 'Must not be created without customer'); });
      await act(async () => {
        container.querySelector('form')!.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
      });
      assert.equal(context.jobs.length, jobCount, 'submitting without a customer does not create a work order');
    } finally {
      context.customers.forEach((customer, index) => { customer.brandAffiliations = originalAffiliations[index]; });
    }
  });
});
