'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  BarChart3, Library, Menu, PanelLeftClose, PanelLeftOpen, PlugZap,
  Stethoscope, Workflow, X, LayoutDashboard, Inbox, Server, Send, Camera, UserRound, MonitorSmartphone,
} from 'lucide-react';
import AutomationHub from '@/components/AutomationHub';
import OperationsOverview from '@/components/OperationsOverview';
import ServiceConnections from '@/components/ServiceConnections';
import Troubleshooter from '@/components/Troubleshooter';
import VideoAnalytics from '@/components/VideoAnalytics';
import VideoLibrary from '@/components/VideoLibrary';
import ProcessDetail from '@/components/process/ProcessDetail';
import MailCenter from '@/components/MailCenter';
import AgentActivity from '@/components/AgentActivity';
import PublishCenter from '@/components/PublishCenter';
import StudioRuns from '@/components/StudioRuns';
import StudioAccounts from '@/components/StudioAccounts';
import ChannelWall from '@/components/ChannelWall';
import EditReports from '@/components/EditReports';
import ScreenshotViewer from '@/components/ScreenshotViewer';
import styles from './page.module.css';

const NAV_GROUPS = [
  {
    label: 'Workspace',
    items: [
      ['overview', 'Overview', LayoutDashboard, 'Health, active work, next uploads.'],
      ['wall', 'Channel wall', MonitorSmartphone, 'Every YouTube account and what it is doing.'],
      ['library', 'Manage Automated Tasks', Library, 'Every task and its runs.'],
      ['automation', 'Create New Automations', Workflow, 'Pick videos, set a schedule.'],
      ['publish', 'Publish', Send, 'Uploads, budget, receipts.'],
      ['analytics', 'Analytics', BarChart3, 'How published videos perform.'],
      ['mail', 'Mail', Inbox, 'Platform notices.'],
    ],
  },
  {
    label: 'System',
    items: [
      ['connections', 'Connections', PlugZap, 'Authorize providers and YouTube channels.'],
      ['accounts', 'Studio accounts', UserRound, 'Which YouTube account Studio uploads use; switch, switch back, add one.'],
      ['runtime', 'Runtime', Server, 'Configure database location, backend API, and worker.'],
      ['diagnostics', 'Diagnostics', Stethoscope, 'Run system checks and inspect configuration.'],
      ['screenshots', 'Run screenshots', Camera, 'What the Studio uploader saw. Delete what you no longer need.'],
      ['agent', 'MCP activity', Workflow, 'What agents changed.'],
    ],
  },
];

// One source for every view's name and one-line purpose: the sidebar tooltip
// and the top bar both read it, so the two never drift apart or repeat.
const VIEW_META = Object.fromEntries(NAV_GROUPS.flatMap((group) => group.items.map(([id, label, , hint]) => [id, [label, hint]])));

export default function Dashboard() {
  const [activeView, setActiveView] = useState('overview');
  const [overviewPayload, setOverviewPayload] = useState(null);
  const [overviewLoading, setOverviewLoading] = useState(true);
  const [overviewError, setOverviewError] = useState('');
  const [youtubeAuthorizations, setYoutubeAuthorizations] = useState([]);
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [systemExpanded, setSystemExpanded] = useState(false);
  const [refreshKey, setRefreshKey] = useState(0);
  const [processVideoId, setProcessVideoId] = useState('');
  const [viewerPath, setViewerPath] = useState('');
  const [focusRun, setFocusRun] = useState('');
  const [signinParam, setSigninParam] = useState('');

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (params.get('code') && params.get('state')) setActiveView('connections');
    else if (VIEW_META[params.get('view')]) setActiveView(params.get('view'));
    if (params.get('view') === 'accounts') { setSystemExpanded(true); setSigninParam(params.get('signin') || ''); }
    if (params.get('view') === 'screenshots') {
      setSystemExpanded(true);
      if (params.get('file')) {
        // Shared link to one screenshot: open it, and scroll its run into view behind it.
        setViewerPath(params.get('file'));
        setFocusRun(params.get('file').split(/[\\/]+/).filter(Boolean).at(-2) || '');
      }
    }
  }, []);

  const loadOverview = useCallback(async () => {
    setOverviewError('');
    try {
      const response = await fetch('/api/control/operations/overview', { cache: 'no-store' });
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.error || 'Could not load operations');
      setOverviewPayload(payload);
    } catch (error) {
      setOverviewError(error.message);
    } finally {
      setOverviewLoading(false);
    }
  }, []);

  const loadYoutubeAuthorizations = useCallback(async () => {
    try {
      const response = await fetch('/api/control/operations/youtube-authorizations', { cache: 'no-store' });
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.error || 'Could not load YouTube authorizations');
      setYoutubeAuthorizations(payload.authorizations || []);
    } catch {
      setYoutubeAuthorizations([]);
    }
  }, []);

  useEffect(() => {
    loadYoutubeAuthorizations();
    loadOverview();
    const interval = setInterval(loadOverview, 8000);
    return () => clearInterval(interval);
  }, [loadOverview, loadYoutubeAuthorizations]);

  function navigate(view, target = '') {
    setActiveView(view);
    if (NAV_GROUPS[1].items.some(([id]) => id === view)) setSystemExpanded(true);
    setMobileNavOpen(false);
  }

  function refreshWorkspace() {
    setRefreshKey((value) => value + 1);
    loadOverview();
  }

  const activeMeta = VIEW_META[activeView] || VIEW_META.overview;
  const counts = overviewPayload?.overview?.counts || {};
  const passingHealth = useMemo(() => (overviewPayload?.health || []).filter((item) => item.status === 'ok').length, [overviewPayload]);
  const healthTotal = overviewPayload?.health?.length || 0;

  return (
    <div className={`${styles.opsShell} ${sidebarCollapsed ? styles.sidebarCollapsed : ''}`}>
      <aside className={`${styles.opsSidebar} ${mobileNavOpen ? styles.mobileNavOpen : ''}`}>
        <div className={styles.opsBrand}>
          <div className={styles.opsBrandMark}>V</div>
          {!sidebarCollapsed && <div><strong>VIDEOPS</strong><span>Automation console</span></div>}
          <button type="button" className={styles.sidebarToggle} onClick={() => setSidebarCollapsed((value) => !value)} title={sidebarCollapsed ? 'Expand sidebar' : 'Collapse sidebar'} aria-label={sidebarCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}>{sidebarCollapsed ? <PanelLeftOpen size={16} /> : <PanelLeftClose size={16} />}</button>
          <button type="button" className={styles.mobileClose} onClick={() => setMobileNavOpen(false)} title="Close navigation" aria-label="Close navigation"><X size={17} /></button>
        </div>

        <nav className={styles.opsNav} aria-label="Primary navigation">
          {NAV_GROUPS.map((group) => <div className={styles.opsNavGroup} key={group.label}>
            {group.label === 'System' ? <button type="button" className={styles.systemNavToggle} onClick={() => setSystemExpanded((value) => !value)} aria-expanded={systemExpanded} aria-label="Toggle system tools"><Server size={17} /><span>System tools {systemExpanded ? '−' : '+'}</span></button> : !sidebarCollapsed && <span>{group.label}</span>}
            {(group.label !== 'System' || systemExpanded || group.items.some(([id]) => id === activeView)) && group.items.map(([id, label, Icon, hint]) => <button type="button" key={id} className={activeView === id ? styles.opsNavActive : ''} onClick={() => navigate(id)} aria-label={`${label}: ${hint}`}><Icon size={17} /><span>{label}</span><small className={styles.navHint} role="tooltip">{hint}</small>{id === 'library' && counts.needsReview > 0 && <i>{counts.needsReview}</i>}{id === 'publish' && counts.unconfirmedUploads > 0 && <i>{counts.unconfirmedUploads}</i>}</button>)}
          </div>)}
        </nav>

        <div className={styles.opsSidebarFooter}>
          <span className={healthTotal && passingHealth === healthTotal ? styles.systemOnline : styles.systemAttention} />
          {!sidebarCollapsed && <div><strong>{healthTotal ? `${passingHealth}/${healthTotal} checks ready` : 'Checks pending'}</strong><small>localhost:4455</small></div>}
        </div>
      </aside>

      {mobileNavOpen && <button className={styles.mobileScrim} type="button" onClick={() => setMobileNavOpen(false)} aria-label="Close navigation overlay" />}

      <div className={styles.opsMain}>
        <header className={styles.opsTopbar}>
          <button type="button" className={styles.mobileMenu} onClick={() => setMobileNavOpen(true)} title="Open navigation" aria-label="Open navigation"><Menu size={18} /></button>
          <div className={styles.viewIdentity}><h1>{activeMeta[0]}</h1><span>{activeMeta[1]}</span></div>
        </header>

        <main className={styles.opsContent}>
          {activeView === 'overview' && <OperationsOverview payload={overviewPayload} loading={overviewLoading} error={overviewError} onRefresh={refreshWorkspace} onNavigate={navigate} onOpenProcess={setProcessVideoId} />}
          {activeView === 'wall' && <ChannelWall attention={overviewPayload?.overview?.attention?.items} onNavigate={navigate} onOpenProcess={setProcessVideoId} />}
          {activeView === 'library' && <VideoLibrary refreshKey={refreshKey} />}
          {activeView === 'automation' && <AutomationHub onQueued={refreshWorkspace} youtubeAuthorizations={youtubeAuthorizations} />}
          {activeView === 'analytics' && <VideoAnalytics refreshKey={refreshKey} />}
          {activeView === 'mail' && <MailCenter />}
          {activeView === 'connections' && <ServiceConnections section="accounts" />}
          {activeView === 'runtime' && <ServiceConnections section="runtime" />}
          {activeView === 'diagnostics' && <Troubleshooter onNavigate={navigate} />}
          {activeView === 'agent' && <AgentActivity />}
          {activeView === 'publish' && <PublishCenter />}
          {activeView === 'accounts' && <StudioAccounts signinParam={signinParam} />}
          {activeView === 'screenshots' && <StudioRuns focusRun={focusRun} refreshKey={refreshKey} />}
        </main>
        {processVideoId && <div className={styles.modalOverlay} onMouseDown={(event) => event.target === event.currentTarget && setProcessVideoId('')}><div className={styles.dashboardProcessDrawer}><ProcessDetail videoId={processVideoId} embedded onClose={() => setProcessVideoId('')} onChanged={refreshWorkspace} /></div></div>}
      </div>
      <EditReports onOpen={() => navigate('wall')} />
      <ScreenshotViewer initialPath={viewerPath} onShowRun={(run) => { setFocusRun(run); navigate('screenshots'); }} onDeleted={() => setRefreshKey((value) => value + 1)} />
    </div>
  );
}
