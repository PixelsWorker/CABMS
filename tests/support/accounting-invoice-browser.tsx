import React from 'react';
import {createRoot} from 'react-dom/client';
import {JobInvoicePanel} from '../../src/views/JobInvoicePanel.tsx';
import {invoicesClient} from '../../src/services/invoicesClient.ts';

declare global { interface Window { invoiceFixtureToken: string } }
const api = invoicesClient(async () => window.invoiceFixtureToken);
createRoot(document.getElementById('root')!).render(
  <JobInvoicePanel workspaceId="solarcell" jobId="invoice-test-browser" api={api} canManage={true} offline={false}/>,
);
