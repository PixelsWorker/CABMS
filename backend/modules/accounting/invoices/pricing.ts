const guid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
export const isProviderUid = (value: unknown): value is string => typeof value === 'string' && guid.test(value);
export type TaxTreatment = 'GST' | 'GST_FREE';
export type PaymentState = 'unpaid' | 'partially_paid' | 'paid' | 'credit';

type PricedLine = {quantity: number; unitAmountMinor: number; taxTreatment: TaxTreatment};

export function expectedTotals(lines: readonly PricedLine[]) {
  if (!lines.length || lines.length > 200) throw new RangeError('Invalid line count');
  let subtotal = 0n;
  let taxable = 0n;
  const lineTotals = lines.map(({quantity, unitAmountMinor, taxTreatment}) => {
    const scaled = Math.round(quantity * 10000);
    if (!Number.isSafeInteger(scaled) || scaled <= 0 || Math.abs(scaled - quantity * 10000) > 1e-4
      || !Number.isSafeInteger(unitAmountMinor) || unitAmountMinor < 0 || unitAmountMinor > 1e13
      || !['GST', 'GST_FREE'].includes(taxTreatment)) throw new RangeError('Invalid invoice line');
    const line = (BigInt(scaled) * BigInt(unitAmountMinor) + 5000n) / 10000n;
    subtotal += line;
    if (taxTreatment === 'GST') taxable += line;
    return Number(line);
  });
  // Match accepted quotation rounding. Production pricing requires an approved workspace policy.
  const tax = (taxable + 5n) / 10n;
  if (subtotal <= 0n || subtotal + tax > BigInt(Number.MAX_SAFE_INTEGER)) throw new RangeError('Invalid invoice total');
  return {subtotalMinor: Number(subtotal), taxMinor: Number(tax), totalMinor: Number(subtotal + tax), lineTotals};
}

export function invoiceBusinessDate(now: Date, timeZone: string, dueDays: number) {
  if (!Number.isSafeInteger(dueDays) || dueDays < 0 || dueDays > 90) throw new RangeError('Invalid invoice terms');
  const parts = new Intl.DateTimeFormat('en-AU', {timeZone, year: 'numeric', month: '2-digit', day: '2-digit'}).formatToParts(now);
  const issueDate = ['year', 'month', 'day'].map(key => parts.find(part => part.type === key)?.value).join('-');
  const due = new Date(issueDate + 'T00:00:00Z');
  due.setUTCDate(due.getUTCDate() + dueDays);
  return {issueDate, dueDate: due.toISOString().slice(0, 10)};
}

type ExpectedReceipt = {customerUid: string; reference: string; dueDate: string; subtotalMinor: number; taxMinor: number; totalMinor: number};
export type InvoiceReceiptSnapshot = ExpectedReceipt & {
  uid: string; rowVersion: string | null; number: string; paymentState: PaymentState; balanceDueMinor: number;
};

export function validateInvoiceReceipt(expected: ExpectedReceipt, receipt: InvoiceReceiptSnapshot | null | undefined) {
  if (!receipt || !isProviderUid(receipt.uid) || !isProviderUid(receipt.customerUid)
    || receipt.customerUid.toLowerCase() !== expected.customerUid.toLowerCase()
    || receipt.reference !== expected.reference || receipt.dueDate !== expected.dueDate
    || receipt.subtotalMinor !== expected.subtotalMinor || receipt.taxMinor !== expected.taxMinor
    || receipt.totalMinor !== expected.totalMinor || typeof receipt.number !== 'string'
    || !receipt.number.trim() || receipt.number.length > 32
    || (receipt.rowVersion !== null && (typeof receipt.rowVersion !== 'string' || receipt.rowVersion.length > 128))
    || !Number.isSafeInteger(receipt.balanceDueMinor)) return false;
  const balance = receipt.balanceDueMinor;
  switch (receipt.paymentState) {
    case 'unpaid': return balance === expected.totalMinor;
    case 'partially_paid': return balance > 0 && balance < expected.totalMinor;
    case 'paid': return balance === 0;
    case 'credit': return balance <= 0;
    default: return false;
  }
}
