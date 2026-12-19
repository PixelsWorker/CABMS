import { strict as assert } from 'node:assert';
import test from 'node:test';
import { expectedTotals, invoiceBusinessDate, validateInvoiceReceipt } from '../backend/modules/accounting/invoices/pricing.ts';

test('invoice totals preserve fractional quantity and accepted half-up total GST', () => {
  assert.deepEqual(expectedTotals([
    {quantity: 1.25, unitAmountMinor: 1002, taxTreatment: 'GST'},
    {quantity: 1, unitAmountMinor: 75, taxTreatment: 'GST_FREE'},
  ]), {subtotalMinor: 1328, taxMinor: 125, totalMinor: 1453, lineTotals: [1253, 75]});
  assert.deepEqual(expectedTotals([{quantity: 1.005, unitAmountMinor: 100, taxTreatment: 'GST'}]).lineTotals, [101]);
  assert.equal(expectedTotals([{quantity: 1, unitAmountMinor: 5, taxTreatment: 'GST'}]).taxMinor, 1);
  assert.throws(() => expectedTotals([{quantity: 0, unitAmountMinor: 10, taxTreatment: 'GST'}]));
  assert.throws(() => expectedTotals([{quantity: 2, unitAmountMinor: Number.MAX_SAFE_INTEGER, taxTreatment: 'GST'}]));
});

test('issue date respects an approved workspace timezone, including year rollover', () => {
  const date = new Date('2026-12-31T16:30:00Z');
  assert.deepEqual(invoiceBusinessDate(date, 'Australia/Brisbane', 14), {issueDate: '2027-01-01', dueDate: '2027-01-15'});
  assert.throws(() => invoiceBusinessDate(date, 'invalid', 14));
});

test('wrong provider identity or amount cannot attach to a saved operation', () => {
  const expected = {customerUid: 'fd84a605-7f59-4883-8f24-b0740f6e80d7', reference: 'CABMS-FIXTURE', dueDate: '2027-01-15',
    subtotalMinor: 1000, taxMinor: 100, totalMinor: 1100};
  const receipt = {...expected, uid: '10000000-0000-4000-8000-000000000001', number: '0001', rowVersion: '1',
    paymentState: 'unpaid' as const, balanceDueMinor: 1100};
  assert.equal(validateInvoiceReceipt(expected, receipt), true);
  for (const invalid of [{...receipt, taxMinor: 99}, {...receipt, dueDate: '2027-01-16'},
    {...receipt, customerUid: '10000000-0000-4000-8000-000000000002'}, {...receipt, reference: 'wrong'},
    {...receipt, balanceDueMinor: 0}, {...receipt, uid: 'fake'}]) {
    assert.equal(validateInvoiceReceipt(expected, invalid), false);
  }
});
