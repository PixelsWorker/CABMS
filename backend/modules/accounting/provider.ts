export type AccountingProviderMode = 'synthetic' | 'sandbox' | 'production';
export type InvoicePaymentState = 'unpaid' | 'partially_paid' | 'paid' | 'credit';

export interface VerifiedAccountingCustomer {
  readonly companyGuid: string;
  readonly customerUid: string;
}

export interface InvoiceLineInput {
  readonly description: string;
  readonly quantity: number;
  readonly unitAmountMinor: number;
  readonly lineTotalMinor: number;
  readonly taxTreatment: 'GST' | 'GST_FREE';
  readonly ledgerAccountUid: string;
  readonly taxCodeUid: string;
}

export interface InvoiceInput extends VerifiedAccountingCustomer {
  readonly reference: string;
  readonly issueDate: string;
  readonly dueDate: string;
  readonly currency: 'AUD';
  readonly lines: readonly InvoiceLineInput[];
  readonly subtotalMinor: number;
  readonly taxMinor: number;
  readonly totalMinor: number;
}

export interface InvoiceReceipt {
  readonly uid: string;
  readonly rowVersion: string | null;
  readonly number: string;
  readonly reference: string;
  readonly customerUid: string;
  readonly dueDate: string;
  readonly paymentState: InvoicePaymentState;
  readonly subtotalMinor: number;
  readonly taxMinor: number;
  readonly totalMinor: number;
  readonly balanceDueMinor: number;
}

export type InvoiceLookupIdentity = { readonly companyGuid: string } & (
  | { readonly uid: string; readonly reference?: never }
  | { readonly uid?: never; readonly reference: string }
);

export type InvoiceNonDeliveryProof = 'MYOB_HTTP_400_SERIALIZATION' | 'MYOB_HTTP_400_REQUIRED' | 'MYOB_HTTP_400_NOT_FOUND';

export type InvoiceProviderResult =
  | { readonly kind: 'confirmed'; readonly receipt: InvoiceReceipt }
  | { readonly kind: 'not_dispatched'; readonly code: string }
  | { readonly kind: 'rejected'; readonly code: string; readonly retryAfterSeconds?: number; readonly proof?: InvoiceNonDeliveryProof }
  | { readonly kind: 'uncertain'; readonly code: string }
  | { readonly kind: 'not_found' };

export interface AccountingInvoiceProvider {
  readonly mode: AccountingProviderMode;
  createInvoice(workspaceId: string, operationId: string, input: InvoiceInput): Promise<InvoiceProviderResult>;
  lookupInvoice(workspaceId: string, identity: InvoiceLookupIdentity): Promise<InvoiceProviderResult>;
}
