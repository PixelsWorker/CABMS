import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { CabmsProvider } from '../../src/context/CabmsContext.tsx';
import { SessionContext, type Session } from '../../src/context/G01Session.tsx';
import { QuotesAcceptanceView } from '../../src/views/QuotesAcceptanceView.tsx';
import { CustomersView } from '../../src/views/CustomersView.tsx';
import { CommunicationsView } from '../../src/views/CommunicationsView.tsx';

const session: Session = {
  profile:{user:{id:'fixture-admin',email:'fixture@example.invalid',display_name:'Fixture Admin'},memberships:[{workspace_id:'solarcell',name:'Solarcell',role:'owner_admin'}]},
  workspaceId:'solarcell',selectWorkspace:()=>{},token:async()=>'synthetic-browser-token',login:async()=>{},logout:async()=>{},invalidate:()=>{},loading:false,error:'',
};
const view = new URLSearchParams(window.location.search).get('view');
const View = view === 'customers' ? CustomersView : view === 'communications' ? CommunicationsView : QuotesAcceptanceView;
function BrowserFixture() {
  const [workspace, setWorkspace] = useState<'solarcell' | 'cctv'>('solarcell');
  const canSwitch = view === 'communications' && new URLSearchParams(window.location.search).get('switch') === '1';
  const scoped: Session = canSwitch ? { ...session, workspaceId: workspace, profile: {
    ...session.profile!, memberships: [
      { workspace_id: 'solarcell', name: 'Solarcell', role: 'super_admin' },
      { workspace_id: 'cctv', name: 'CCTV', role: 'super_admin' },
    ],
  } } : session;
  return <SessionContext.Provider value={scoped}><CabmsProvider>
    {canSwitch && <button onClick={() => setWorkspace(current => current === 'solarcell' ? 'cctv' : 'solarcell')}>Switch fixture workspace</button>}
    <View />
  </CabmsProvider></SessionContext.Provider>;
}
createRoot(document.getElementById('root')!).render(<BrowserFixture />);
