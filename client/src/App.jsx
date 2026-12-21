import React, { useState, useEffect } from 'react';
import { Plane } from 'lucide-react';
import Header from './components/Header';
import ManagementDashboard from './components/ManagementDashboard';
import FocusLists from './components/FocusLists';
import AgentMaster from './components/AgentMaster';
import MarketingVisits from './components/MarketingVisits';
import TelephonicFollowups from './components/TelephonicFollowups';
import YugCallingDesk from './components/YugCallingDesk';
import QueryManagement from './components/QueryManagement';
import LocationAnalytics from './components/LocationAnalytics';
import ManagementReports from './components/ManagementReports';
import AIAssistant from './components/AIAssistant';
import Agent360Drawer from './components/Agent360Drawer';
import EntryModals from './components/EntryModals';
import ImportExcelModal from './components/ImportExcelModal';
import ErrorBoundary from './components/ErrorBoundary';
import LoginScreen from './components/LoginScreen';

function defaultTabForRole(roleName) {
  if (roleName === 'Marketing Executive') return 'visits';
  if (roleName === 'Yug (Calling Executive)') return 'yug_desk';
  if (roleName === 'Telephonic Executive') return 'calls';
  return 'dashboard';
}

export default function App() {
  const [authChecked, setAuthChecked] = useState(false);
  const [currentUser, setCurrentUser] = useState(null);
  const [authNotice, setAuthNotice] = useState('');
  const [activeTab, setActiveTab] = useState('dashboard');
  const [role, setRole] = useState('');
  
  // Drawer & Modal State
  const [selectedAgentId, setSelectedAgentId] = useState(null);
  const [modalType, setModalType] = useState(null);
  const [modalPrefill, setModalPrefill] = useState(null);
  const [agentFilterStage, setAgentFilterStage] = useState('');
  const [showImportExcel, setShowImportExcel] = useState(false);
  const [refreshKey, setRefreshKey] = useState(0);

  // Server-side Session Verification (NO URL param or localStorage auto-login)
  useEffect(() => {
    // Immediately strip any legacy ?role=... or ?mode=... shortcuts from the URL bar
    const url = new URL(window.location.href);
    if (url.searchParams.has('role') || url.searchParams.has('mode')) {
      url.searchParams.delete('role');
      url.searchParams.delete('mode');
      window.history.replaceState({}, document.title, url.pathname + url.search + url.hash);
    }
    // Always wipe legacy unauthenticated role cache
    localStorage.removeItem('travelx_crm_role');
    localStorage.removeItem('travelx_crm_tab');

    // Global 401 listener: immediately kick revoked/blocked users back to Login
    const originalFetch = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      const response = await originalFetch(input, init);
      try {
        const reqUrl = typeof input === 'string' ? input : (input?.url || '');
        const isApiCall = reqUrl.startsWith('/api/') || reqUrl.includes('/api/');
        const isAuthEndpoint = reqUrl.includes('/api/auth/login') || reqUrl.includes('/api/auth/me') || reqUrl.includes('/api/auth/logout') || reqUrl.includes('/api/auth/change-password');
        if (response.status === 401 && isApiCall && !isAuthEndpoint) {
          setCurrentUser(null);
          setRole('');
          setAuthNotice('Your session has ended or your access was revoked. Please sign in again.');
        }
      } catch (_) {}
      return response;
    };

    (async () => {
      try {
        const res = await originalFetch('/api/auth/me', { cache: 'no-store' });
        const json = await res.json().catch(() => ({}));
        if (json.success && json.authenticated && json.user) {
          setCurrentUser(json.user);
          setRole(json.user.role);
          setActiveTab(defaultTabForRole(json.user.role));
        } else {
          setCurrentUser(null);
          setRole('');
        }
      } catch (_) {
        setCurrentUser(null);
        setRole('');
      } finally {
        setAuthChecked(true);
      }
    })();

    return () => {
      window.fetch = originalFetch;
    };
  }, []);

  const handleLoginSuccess = (user) => {
    setAuthNotice('');
    setCurrentUser(user);
    setRole(user.role);
    setActiveTab(defaultTabForRole(user.role));
    setRefreshKey(k => k + 1);
  };

  const handleLogout = async () => {
    try {
      await fetch('/api/auth/logout', { method: 'POST' });
    } catch (_) {}
    localStorage.removeItem('travelx_crm_role');
    localStorage.removeItem('travelx_crm_tab');
    setCurrentUser(null);
    setRole('');
    setSelectedAgentId(null);
    setModalType(null);
    setShowImportExcel(false);
    setAuthNotice('');
  };

  // Only Admin / Owner can preview other role views inside the UI
  const handleRoleChange = (newRole) => {
    if (!currentUser || currentUser.role !== 'Admin / Owner') return;
    setRole(newRole);
    setActiveTab(defaultTabForRole(newRole));
  };

  const handleNavigate = (tab, params = {}) => {
    if (params.stage) {
      setAgentFilterStage(params.stage);
    }
    setActiveTab(tab);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const handleOpenModal = (type, prefillData = null) => {
    setModalPrefill(prefillData);
    setModalType(type);
  };

  const handleDrawerAction = (actionType, agentData) => {
    setSelectedAgentId(null);
    if (actionType === 'log_call' || actionType === 'edit_call') {
      handleOpenModal(actionType, agentData);
    } else if (actionType === 'create_query') {
      handleOpenModal('create_query', agentData);
    } else if (actionType === 'log_visit') {
      handleOpenModal('log_visit', agentData);
    } else if (actionType === 'edit_agent') {
      handleOpenModal('edit_agent', agentData);
    }
  };

  if (!authChecked) {
    return (
      <div className="min-h-screen bg-[#070b14] text-slate-200 flex items-center justify-center font-sans">
        <div className="text-center space-y-2">
          <div className="text-xl font-extrabold tracking-widest text-white">
            TRAVEL<span className="text-sky-400">X</span> CRM
          </div>
          <div className="text-xs text-slate-400">Checking security session...</div>
        </div>
      </div>
    );
  }

  if (!currentUser) {
    return <LoginScreen onLoginSuccess={handleLoginSuccess} notice={authNotice} />;
  }

  return (
    <div className="min-h-screen bg-[#070b14] text-slate-100 flex flex-col font-sans selection:bg-sky-500/30 selection:text-white relative">
      {/* Ambient background light gradients */}
      <div className="fixed inset-0 pointer-events-none z-0 overflow-hidden">
        <div className="absolute -top-40 left-1/2 -translate-x-1/2 w-[1000px] h-[380px] bg-gradient-to-b from-sky-600/12 via-indigo-600/6 to-transparent blur-3xl opacity-70"></div>
        <div className="absolute top-[40%] right-[-100px] w-[500px] h-[500px] bg-blue-600/5 blur-[120px] rounded-full"></div>
      </div>
      
      {/* Header */}
      <Header
        activeTab={activeTab}
        onSelectTab={(tab) => {
          setAgentFilterStage('');
          setActiveTab(tab);
        }}
        role={role}
        currentUser={currentUser}
        onLogout={handleLogout}
        onRoleChange={handleRoleChange}
        onOpenAgentDrawer={setSelectedAgentId}
        onOpenModal={handleOpenModal}
      />

      {/* Main App Workspace View */}
      <main className="relative z-10 flex-1 max-w-[1720px] w-full mx-auto px-3 sm:px-6 py-4 sm:py-6">
        <ErrorBoundary>
        
        {activeTab === 'dashboard' && role === 'Admin / Owner' && (
          <ManagementDashboard
            key={refreshKey}
            onNavigate={handleNavigate}
            onOpenAgentDrawer={setSelectedAgentId}
            onOpenModal={handleOpenModal}
            role={role}
          />
        )}

        {activeTab === 'focus' && role === 'Admin / Owner' && (
          <FocusLists
            key={refreshKey}
            onOpenAgentDrawer={setSelectedAgentId}
            onOpenModal={handleOpenModal}
          />
        )}

        {activeTab === 'yug_desk' && (
          <YugCallingDesk
            refreshTrigger={refreshKey}
            role={role}
            onOpenModal={handleOpenModal}
            onOpenAgentDrawer={setSelectedAgentId}
          />
        )}

        {activeTab === 'agents' && (role === 'Admin / Owner' || role === 'Telephonic Executive' || role === 'Marketing Executive' || role === 'Yug (Calling Executive)') && (
          <AgentMaster
            key={refreshKey}
            role={role}
            onOpenAgentDrawer={setSelectedAgentId}
            onOpenModal={handleOpenModal}
            onOpenImportExcel={() => setShowImportExcel(true)}
            initialStage={agentFilterStage}
          />
        )}

        {activeTab === 'visits' && (
          <MarketingVisits
            refreshTrigger={refreshKey}
            role={role}
            onOpenModal={handleOpenModal}
            onOpenAgentDrawer={setSelectedAgentId}
          />
        )}

        {activeTab === 'calls' && (
          <TelephonicFollowups
            refreshTrigger={refreshKey}
            role={role}
            onOpenModal={handleOpenModal}
            onOpenAgentDrawer={setSelectedAgentId}
          />
        )}

        {activeTab === 'queries' && (
          <QueryManagement
            refreshTrigger={refreshKey}
            role={role}
            onOpenModal={handleOpenModal}
            onOpenAgentDrawer={setSelectedAgentId}
          />
        )}

        {activeTab === 'analytics' && (role === 'Admin / Owner' || role === 'Telephonic Executive' || role === 'Marketing Executive' || !role) && (
          <LocationAnalytics
            key={refreshKey}
            role={role}
            onOpenModal={handleOpenModal}
            onOpenAgentDrawer={setSelectedAgentId}
          />
        )}

        {activeTab === 'ai' && role === 'Admin / Owner' && (
          <AIAssistant
            key={refreshKey}
            onOpenModal={handleOpenModal}
          />
        )}

        {activeTab === 'flight_rates' && (
          <div className="space-y-4">
            <div className="bg-[#0b1120] border border-white/10 rounded-2xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 shadow-lg">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-xl bg-gradient-to-br from-sky-500 to-indigo-600 flex items-center justify-center text-white shadow-md shadow-sky-500/20">
                  <Plane className="w-5 h-5 transform -rotate-45" />
                </div>
                <div>
                  <h2 className="text-base font-extrabold text-white flex items-center gap-2">
                    Flight Rate Tracker & Vendor Intelligence
                    <span className="text-[10px] font-mono font-bold bg-sky-500/20 text-sky-300 border border-sky-500/30 px-2 py-0.5 rounded-full">
                      LIVE
                    </span>
                  </h2>
                  <p className="text-xs text-slate-400">Extract rates from WhatsApp images and compare vendor prices side-by-side.</p>
                </div>
              </div>

              <a
                href="http://localhost:5005"
                target="_blank"
                rel="noreferrer"
                className="px-4 py-2 bg-sky-600 hover:bg-sky-500 text-white rounded-xl text-xs font-bold flex items-center gap-2 transition-all shadow-md shadow-sky-600/30 self-start sm:self-center"
              >
                <span>Open Full Screen</span>
                <span>↗</span>
              </a>
            </div>

            <div className="bg-[#0b1120] border border-white/10 rounded-2xl overflow-hidden shadow-2xl h-[780px]">
              <iframe
                src="http://localhost:5005"
                className="w-full h-full border-0"
                title="Flight Rate Tracker"
              />
            </div>
          </div>
        )}

        </ErrorBoundary>
      </main>

      {/* Enterprise SaaS Footer */}
      <footer className="relative z-10 border-t border-white/[0.06] bg-[#060911]/90 backdrop-blur py-5 text-center text-xs text-slate-400">
        <div className="max-w-[1720px] mx-auto px-3 sm:px-6 flex flex-col sm:flex-row items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <span className="w-2 h-2 rounded-full bg-emerald-400 inline-block shadow-sm shadow-emerald-400/50"></span>
            <span className="font-semibold text-slate-300">TravelX Enterprise B2B CRM</span>
            <span className="text-slate-600">&bull;</span>
            <span className="text-slate-400">Live Production Database</span>
          </div>
          <div className="text-slate-400 font-mono text-[11px] flex items-center gap-1.5">
            Active Mode: <span className="text-sky-400 font-semibold px-2 py-0.5 rounded bg-sky-950/60 border border-sky-800/60">{role}</span>
          </div>
        </div>
      </footer>

      {/* Slide-over 360 Agent Profile Drawer */}
      {selectedAgentId && (
        <Agent360Drawer
          agentId={selectedAgentId}
          onClose={() => setSelectedAgentId(null)}
          onAction={handleDrawerAction}
        />
      )}

      {/* Entry Modals (Log Visit, Log Call, Create Query) */}
      {modalType && (
        <EntryModals
          modalType={modalType}
          prefillData={modalPrefill}
          onClose={() => setModalType(null)}
          onSuccess={() => {
            setRefreshKey(k => k + 1);
            setModalType(null);
          }}
        />
      )}

      {/* Import Excel / CSV Modal */}
      {showImportExcel && (
        <ImportExcelModal
          onClose={() => setShowImportExcel(false)}
          onSuccess={() => {
            setRefreshKey(k => k + 1);
            setShowImportExcel(false);
          }}
        />
      )}

    </div>
  );
}
