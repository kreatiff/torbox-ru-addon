import { useState, type ReactNode } from 'react';
import {
  BrowserRouter,
  Navigate,
  Route,
  Routes,
  useLocation,
  useMatch,
  useNavigate,
  useParams,
} from 'react-router-dom';
import {
  QueryClient,
  QueryClientProvider,
  useQuery,
  useMutation,
  useQueryClient,
} from '@tanstack/react-query';
import {
  Inbox,
  FolderOpen,
  Activity,
  History,
  CheckCircle,
  AlertTriangle,
  X,
  Box,
  LogOut,
  RefreshCw,
} from 'lucide-react';
import { AuthProvider, LoginPage } from './auth.js';
import { useAuth } from './useAuth.js';
import { apiFetch } from './api.js';
import { useTapTooltips } from './useTapTooltips.js';
import type {
  QueueItem,
  LibraryItem,
  TorrentDetails,
  HealthData,
  FeedItem,
  SaveRuleBody,
  SaveRuleResponse,
  IngestRunResult,
  TitleFormBody,
  TitleRecord,
  TitleMutationResponse,
  NonRussianAuditResult,
  DownloadFeedEntryResponse,
  MatchFeedEntryResponse,
  RefreshFeedResponse,
} from './types.js';
import { buildInboxItems, inboxKeyFromParams, inboxPath, type InboxItem } from './inbox.js';
import { InboxView } from './views/InboxView.js';
import { LabellerView } from './views/LabellerView.js';
import { LibraryView } from './views/LibraryView.js';
import { HealthView } from './views/HealthView.js';
import { ActivityView } from './views/ActivityView.js';
import { TitleFormModal } from './views/TitleFormModal.js';
import { RemapFilesModal } from './views/RemapFilesModal.js';

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      refetchOnWindowFocus: false,
      retry: false,
    },
  },
});

type TabId = 'inbox' | 'library' | 'activity' | 'system';

// Old bookmarks and links used /admin/?tab=library, and before that separate
// paths for the retired Queue / Feed / Health tabs. All of them still land
// somewhere sensible: Queue and Feed merged into the Inbox, Health became
// System. The rule editor reached from the Library keeps its own path.
const LEGACY_TAB_TARGET: Record<string, string> = {
  queue: '/inbox',
  feed: '/inbox',
  labeller: '/inbox',
  health: '/system',
  inbox: '/inbox',
  library: '/library',
  activity: '/activity',
  system: '/system',
};

function LegacyTabRedirect() {
  const { search } = useLocation();
  const param = new URLSearchParams(search).get('tab');
  return <Navigate to={(param && LEGACY_TAB_TARGET[param]) || '/inbox'} replace />;
}

// /labeller/:hash with no ?rule= used to be the Queue's editor. That job is
// the Inbox's now, so send old links there instead of a half-empty page.
function LabellerRoute({ children }: { children: ReactNode }) {
  const { hash } = useParams();
  const { search } = useLocation();
  if (!new URLSearchParams(search).get('rule')) {
    return <Navigate to={hash ? `/inbox/torrent/${hash}` : '/inbox'} replace />;
  }
  return <>{children}</>;
}

function tabFromPath(pathname: string): TabId {
  const first = pathname.split('/')[1];
  // The rule editor is only reached from the Library's Edit button.
  if (first === 'library' || first === 'labeller') return 'library';
  if (first === 'activity') return 'activity';
  if (first === 'system') return 'system';
  return 'inbox';
}

interface ToastMessage {
  id: number;
  message: string;
  variant: 'success' | 'error';
}

function AdminApp() {
  const queryClient = useQueryClient();
  const { user, logout } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  // The URL is the single source of truth for where the user is, so the
  // browser's back/forward buttons work and every view is linkable.
  const activeTab = tabFromPath(location.pathname);
  const labellerMatch = useMatch('/labeller/:hash');
  const inboxMatch = useMatch('/inbox/:kind/:id');
  const selectedInboxKey = inboxKeyFromParams(inboxMatch?.params.kind, inboxMatch?.params.id);
  // The editor needs the torrent's files whether it is open inline in the
  // Inbox or as the Library's full-page editor.
  const selectedTorrentHash =
    labellerMatch?.params.hash ??
    (inboxMatch?.params.kind === 'torrent' ? (inboxMatch.params.id ?? null) : null);
  // ?rule=<id> means the editor was opened to change an existing rule from the
  // Library; without it, it is a fresh rule from the Inbox.
  const editingRuleId = new URLSearchParams(location.search).get('rule');
  const goTab = (tab: TabId) => navigate(`/${tab}`);
  const openLabeller = (hash: string, ruleId: string) =>
    navigate(`/labeller/${hash}?rule=${encodeURIComponent(ruleId)}`);
  useTapTooltips();

  // Toasts replace alert() for mutation results. A success fades after a few
  // seconds; an error stays until dismissed, because the ones that matter
  // most (e.g. "rule saved but its mappings failed to rebuild") are exactly
  // the ones nobody reads in 4 seconds. Destructive actions still use
  // window.confirm() before firing.
  const [toasts, setToasts] = useState<ToastMessage[]>([]);
  // Mobile-only: the sidebar footer's account info, surfaced via the top
  // bar's avatar button instead (the sidebar is hidden below 769px).
  const [accountSheetOpen, setAccountSheetOpen] = useState(false);
  const showToast = (message: string, variant: ToastMessage['variant'] = 'success') => {
    const id = Date.now() + Math.random();
    setToasts((prev) => [...prev, { id, message, variant }]);
    if (variant === 'success') {
      setTimeout(() => setToasts((prev) => prev.filter((t) => t.id !== id)), 4000);
    }
  };

  // Queries
  const { data: queue = [], isLoading: isQueueLoading } = useQuery({
    queryKey: ['queue'],
    queryFn: () => apiFetch<QueueItem[]>('/api/queue'),
  });

  const { data: library = [], isLoading: isLibraryLoading } = useQuery({
    queryKey: ['library'],
    queryFn: () => apiFetch<LibraryItem[]>('/api/library'),
  });

  const { data: health, isLoading: isHealthLoading } = useQuery({
    queryKey: ['health'],
    queryFn: () => apiFetch<HealthData>('/api/health'),
    refetchInterval: 10000,
  });

  const { data: torrentDetails, isLoading: isDetailsLoading } = useQuery({
    queryKey: ['torrentDetails', selectedTorrentHash],
    queryFn: () => apiFetch<TorrentDetails>(`/api/torrents/${selectedTorrentHash}`),
    enabled: !!selectedTorrentHash,
  });

  const { data: feed = [], isLoading: isFeedLoading } = useQuery({
    queryKey: ['feed'],
    queryFn: () => apiFetch<FeedItem[]>('/api/feed?limit=200'),
  });

  const allInboxItems = buildInboxItems(queue, feed, library);
  // The Inbox shows Russian-titled releases first and by default; "Show all"
  // reveals the rest. The choice is remembered because it is a standing
  // preference, not a per-visit one.
  const [showAllInbox, setShowAllInbox] = useState(
    () => localStorage.getItem('inbox.showAll') === '1',
  );
  const changeShowAll = (value: boolean) => {
    setShowAllInbox(value);
    localStorage.setItem('inbox.showAll', value ? '1' : '0');
  };
  // An item opened by link stays visible even if the language filter would
  // hide it; otherwise the page would silently jump to a different item.
  const inboxItems = allInboxItems.filter(
    (i) => showAllInbox || i.russian || i.key === selectedInboxKey,
  );
  const hiddenInboxCount = allInboxItems.length - inboxItems.length;

  const downloadFeedEntry = useMutation({
    mutationFn: (topicId: number) =>
      apiFetch<DownloadFeedEntryResponse>(`/api/feed/${topicId}/download`, { method: 'POST' }),
    onSuccess: (result) => {
      queryClient.invalidateQueries({ queryKey: ['feed'] });
      if (!result.success) {
        showToast(`Download failed: ${result.error ?? 'unknown error'}`, 'error');
      } else {
        showToast('Sent to TorBox. It is mapped on the next ingest.');
      }
    },
    onError: (err) => {
      showToast(`Download failed: ${err.message}`, 'error');
    },
  });

  const matchFeedEntry = useMutation({
    mutationFn: ({ topicId, titleId }: { topicId: number; titleId: string }) =>
      apiFetch<MatchFeedEntryResponse>(`/api/feed/${topicId}/match`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ titleId }),
      }),
    onSuccess: (result) => {
      queryClient.invalidateQueries({ queryKey: ['feed'] });
      if (!result.success) {
        showToast(`Match failed: ${result.error ?? 'unknown error'}`, 'error');
      }
    },
    onError: (err) => {
      showToast(`Match failed: ${err.message}`, 'error');
    },
  });

  const refreshFeed = useMutation({
    mutationFn: () => apiFetch<RefreshFeedResponse>('/api/feed/refresh', { method: 'POST' }),
    onSuccess: (result) => {
      if (!result.success) {
        showToast(`Feed refresh failed: ${result.error ?? 'unknown error'}`, 'error');
        return;
      }
      queryClient.invalidateQueries({ queryKey: ['feed'] });
      queryClient.invalidateQueries({ queryKey: ['activity'] });
      const { feedEntriesNew = 0, feedEntriesMatched = 0 } = result;
      showToast(
        feedEntriesNew > 0
          ? `Feed refreshed: ${feedEntriesNew} new of ${feedEntriesMatched} matched.`
          : `Feed refreshed: no new entries (${feedEntriesMatched} matched).`,
      );
    },
    onError: (err) => {
      showToast(`Feed refresh failed: ${err.message}`, 'error');
    },
  });

  // Mutations
  const triggerIngest = useMutation({
    mutationFn: () => apiFetch<IngestRunResult>('/api/ingest/run', { method: 'POST' }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['health'] });
      showToast('Ingest run started in the background.');
    },
    onError: (err) => {
      showToast(`Failed to trigger ingest: ${err.message}`, 'error');
    },
  });

  const saveRule = useMutation({
    mutationFn: (body: SaveRuleBody) =>
      apiFetch<SaveRuleResponse>('/api/rules', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }),
    onSuccess: (result, vars) => {
      queryClient.invalidateQueries({ queryKey: ['queue'] });
      queryClient.invalidateQueries({ queryKey: ['library'] });
      queryClient.invalidateQueries({ queryKey: ['torrentDetails'] });
      if (vars.ruleId) {
        // Edited an existing rule from the Library: go back there.
        navigate('/library');
      } else if (selectedInboxKey === `torrent:${vars.torrentHash}`) {
        // "Accept and next": the saved item is the one on screen, so move on
        // to whatever followed it. `inboxItems` is the list as it was before
        // this save, which is exactly the order the user was working through.
        const idx = inboxItems.findIndex((i) => i.key === selectedInboxKey);
        const next = inboxItems.slice(idx + 1).find((i) => i.key !== selectedInboxKey) ?? null;
        navigate(next ? inboxPath(next) : '/inbox', { replace: true });
      }
      // else: saved from a list row's Accept while looking at another item;
      // leave the user where they are.
      //
      // The server responds 207 (still `res.ok`, so apiFetch treats it as
      // success) when the rule itself saved but rebuilding its mappings
      // failed -- e.g. two rules on one torrent whose file ranges overlap
      // (see docs/decisions.md). Without this, that failure was invisible:
      // the rule looked saved and the human had no idea its season ended
      // up with zero mappings.
      if (result.warning) {
        showToast(result.warning, 'error');
      } else if (!vars.ruleId) {
        showToast('Rule saved.');
      }
    },
    onError: (err) => {
      showToast(`Failed to save rule: ${err.message}`, 'error');
    },
  });

  // Accept the server's own proposal verbatim (numbering/sort/startEpisode/
  // absoluteOffset/exceptions and the already-resolved titleId) from a list
  // row, without opening the editor. For an LLM proposal that is 'manual'
  // numbering plus a per-file exceptions map, not the 'sequential' default.
  const quickAccept = (item: Extract<InboxItem, { kind: 'torrent' }>) => {
    const p = item.proposal;
    // No resolved title means expandRule has nothing safe to run on; the
    // editor is the only way to pick one.
    if (!p || !p.titleId) {
      showToast('No confirmed show for this one yet. Open it and pick the show.', 'error');
      return;
    }
    saveRule.mutate({
      torrentHash: item.hash,
      season: p.proposedSeason,
      numbering: p.numbering,
      sort: p.sort,
      startEpisode: p.startEpisode,
      absoluteOffset: p.absoluteOffset,
      exceptions: p.exceptions,
      releaseNumbering: p.releaseNumbering,
      titleId: p.titleId,
    });
  };

  // Manual Library entry -- add a title with no torrent/rule attached, or
  // edit an existing one's name/year/poster/provider ids (the Library
  // view's "Add Title" button and each card's "Edit" action).
  const [titleModal, setTitleModal] = useState<
    { mode: 'add' } | { mode: 'edit'; title: TitleRecord } | null
  >(null);

  // Library "Remap files" dialog: per-file season/episode overrides for one
  // rule, saved through PUT /api/rules/:id/exceptions.
  const [remapTarget, setRemapTarget] = useState<{
    hash: string;
    ruleId: string;
    label: string;
  } | null>(null);

  const createTitle = useMutation({
    mutationFn: (body: TitleFormBody) =>
      apiFetch<TitleMutationResponse>('/api/titles', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }),
    onSuccess: (result) => {
      queryClient.invalidateQueries({ queryKey: ['library'] });
      showToast(`Added "${result.title.nameRu}" to the Library.`);
      setTitleModal(null);
    },
    onError: (err) => {
      showToast(`Failed to add title: ${err.message}`, 'error');
    },
  });

  const updateTitleMutation = useMutation({
    mutationFn: ({ id, body }: { id: string; body: TitleFormBody }) =>
      apiFetch<TitleMutationResponse>(`/api/titles/${id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }),
    onSuccess: (result) => {
      queryClient.invalidateQueries({ queryKey: ['library'] });
      showToast(`Updated "${result.title.nameRu}".`);
      setTitleModal(null);
    },
    onError: (err) => {
      showToast(`Failed to update title: ${err.message}`, 'error');
    },
  });

  const deleteTorrent = useMutation({
    mutationFn: (hash: string) =>
      apiFetch<{ success: boolean }>(`/api/torrents/${hash}`, { method: 'DELETE' }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['health'] });
      showToast('Torrent deleted.');
    },
    onError: (err) => {
      showToast(`Delete failed: ${err.message}`, 'error');
    },
  });

  const purgeGoneTorrents = useMutation({
    mutationFn: () =>
      apiFetch<{ success: boolean; deletedCount: number }>('/api/torrents/purge-gone', {
        method: 'POST',
      }),
    onSuccess: (result) => {
      queryClient.invalidateQueries({ queryKey: ['health'] });
      showToast(
        `Deleted ${result.deletedCount} gone torrent${result.deletedCount === 1 ? '' : 's'}.`,
      );
    },
    onError: (err) => {
      showToast(`Purge failed: ${err.message}`, 'error');
    },
  });

  // Non-Russian Titles audit (System page) -- a manually-triggered scan, not
  // polled automatically like /health: it does one live TMDB call per
  // title with a tmdb_id, so it can take a while on a large library.
  // `enabled: false` + `refetch()` (rather than a useMutation wrapping the
  // same GET) is what lets a successful delete below patch this query's
  // cached result in place instead of losing the scan on every row delete.
  const {
    data: nonRussianAudit,
    isFetching: isNonRussianAuditFetching,
    refetch: scanNonRussianTitles,
    error: nonRussianAuditError,
  } = useQuery({
    queryKey: ['nonRussianAudit'],
    queryFn: () => apiFetch<NonRussianAuditResult>('/api/titles/non-russian-audit'),
    enabled: false,
    retry: false,
  });

  const deleteNonRussianTitle = useMutation({
    mutationFn: (id: string) =>
      apiFetch<{ success: boolean }>(`/api/titles/${id}`, { method: 'DELETE' }),
    onSuccess: (_result, id) => {
      queryClient.setQueryData<NonRussianAuditResult | undefined>(['nonRussianAudit'], (prev) =>
        prev ? { ...prev, flagged: prev.flagged.filter((f) => f.id !== id) } : prev,
      );
      queryClient.invalidateQueries({ queryKey: ['library'] });
      showToast('Title deleted.');
    },
    onError: (err) => {
      showToast(`Delete failed: ${err.message}`, 'error');
    },
  });

  const inboxCount = inboxItems.length;
  const lastIngestLabel = health?.lastIngestRun
    ? new Date(health.lastIngestRun).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    : null;
  // On a phone, an open Inbox item is a full-screen editor with its own
  // pinned action bar, so the app chrome (top bar, tab bar) steps aside.
  const focusMode = selectedInboxKey !== null || labellerMatch !== null;

  const navItems: { id: TabId; label: string; icon: typeof Inbox; badge?: number }[] = [
    { id: 'inbox', label: 'Inbox', icon: Inbox, badge: inboxCount },
    { id: 'library', label: 'Library', icon: FolderOpen },
    { id: 'activity', label: 'Activity', icon: History },
    { id: 'system', label: 'System', icon: Activity },
  ];

  return (
    <div className={`app-container ${focusMode ? 'focus-mode' : ''}`}>
      {/* Sidebar */}
      <div className="sidebar">
        <div className="sidebar-header">
          <div className="sidebar-brand-mark">
            <Box size={16} />
          </div>
          <div className="sidebar-header-text">
            <h1>TorBox RU</h1>
            <span>Russian TV mapper</span>
          </div>
        </div>

        <nav className="sidebar-menu" aria-label="Main">
          {navItems.map(({ id, label, icon: Icon, badge }) => (
            <button
              key={id}
              className={`sidebar-item ${activeTab === id ? 'active' : ''}`}
              aria-current={activeTab === id ? 'page' : undefined}
              onClick={() => goTab(id)}
            >
              <Icon size={16} />
              {label}
              {badge !== undefined && badge > 0 && (
                <span className="badge info" style={{ marginLeft: 'auto' }}>
                  {badge}
                </span>
              )}
            </button>
          ))}
        </nav>

        <div className="sidebar-footer">
          <div className="sync-card">
            <span className="sync-card-status">
              <span className={`sync-dot ${health?.lastIngestRun ? 'ok' : 'idle'}`} />
              {lastIngestLabel ? `Synced ${lastIngestLabel}` : 'Never synced'}
            </span>
            <button
              className="btn btn-secondary"
              style={{ padding: '4px 8px', fontSize: '12px', width: '100%' }}
              onClick={() => triggerIngest.mutate()}
              disabled={triggerIngest.isPending}
            >
              <RefreshCw size={12} className={triggerIngest.isPending ? 'spin' : undefined} />
              {triggerIngest.isPending ? 'Running...' : 'Run now'}
            </button>
          </div>
          {user && (
            <>
              <span className="sidebar-email" title={user.email}>
                {user.email}
              </span>
              <button
                className="btn btn-secondary"
                style={{ padding: '4px 8px', fontSize: '12px', width: '100%' }}
                onClick={() => logout()}
              >
                <LogOut size={12} style={{ marginRight: '6px' }} />
                Sign out
              </button>
            </>
          )}
        </div>
      </div>

      {/* Mobile top bar -- replaces the sidebar header below 769px; see
          index.css's "Mobile / responsive" section. */}
      <div className="mobile-topbar">
        <div className="mobile-topbar-brand">
          <div className="sidebar-brand-mark">
            <Box size={16} />
          </div>
          <h1>TorBox RU</h1>
        </div>
        <button
          className="mobile-avatar-btn"
          onClick={() => setAccountSheetOpen(true)}
          aria-label="Account"
        >
          {user?.email ? user.email.charAt(0).toUpperCase() : <LogOut size={16} />}
        </button>
      </div>

      {/* Main Content Area */}
      <div className="main-content">
        <Routes>
          <Route path="/" element={<LegacyTabRedirect />} />
          <Route
            path="/inbox/:kind?/:id?"
            element={
              <InboxView
                items={inboxItems}
                hiddenCount={hiddenInboxCount}
                showAll={showAllInbox}
                onShowAllChange={changeShowAll}
                isLoading={isQueueLoading || isFeedLoading}
                selectedKey={selectedInboxKey}
                onOpen={(item, replace) =>
                  navigate(item ? inboxPath(item) : '/inbox', { replace: replace ?? false })
                }
                onQuickAccept={quickAccept}
                details={torrentDetails}
                isDetailsLoading={isDetailsLoading}
                saveRule={saveRule}
                library={library}
                downloadFeedEntry={downloadFeedEntry}
                matchFeedEntry={matchFeedEntry}
                refreshFeed={refreshFeed}
              />
            }
          />
          <Route
            path="/labeller/:hash"
            element={
              <LabellerRoute>
                <div className="main-page">
                  <div className="view-header">
                    <h2>Edit mapping</h2>
                  </div>
                  <LabellerView
                    key={`${selectedTorrentHash}:${editingRuleId}`}
                    hash={selectedTorrentHash}
                    details={torrentDetails}
                    isLoading={isDetailsLoading}
                    saveRule={saveRule}
                    initialRuleId={editingRuleId}
                    skipLabel="Cancel"
                    onCancel={() => navigate('/library')}
                  />
                </div>
              </LabellerRoute>
            }
          />
          <Route
            path="/library/:id?"
            element={
              <LibraryView
                library={library}
                isLoading={isLibraryLoading}
                onEditRule={(torrentHash, ruleId) => openLabeller(torrentHash, ruleId)}
                onRemapRule={(hash, ruleId, label) => setRemapTarget({ hash, ruleId, label })}
                onAddTitle={() => setTitleModal({ mode: 'add' })}
                onEditTitle={(title) => setTitleModal({ mode: 'edit', title })}
              />
            }
          />
          <Route path="/activity" element={<ActivityView />} />
          <Route
            path="/system"
            element={
              <HealthView
                health={health}
                isLoading={isHealthLoading}
                triggerIngest={triggerIngest}
                deleteTorrent={deleteTorrent}
                purgeGoneTorrents={purgeGoneTorrents}
                nonRussianAudit={nonRussianAudit}
                isNonRussianAuditFetching={isNonRussianAuditFetching}
                nonRussianAuditError={nonRussianAuditError}
                scanNonRussianTitles={scanNonRussianTitles}
                deleteNonRussianTitle={deleteNonRussianTitle}
              />
            }
          />
          {/* Retired tab paths keep working. */}
          <Route path="/queue" element={<Navigate to="/inbox" replace />} />
          <Route path="/feed" element={<Navigate to="/inbox" replace />} />
          <Route path="/health" element={<Navigate to="/system" replace />} />
          <Route path="*" element={<Navigate to="/inbox" replace />} />
        </Routes>
      </div>

      {/* Bottom tab bar -- mobile-only equivalent of the sidebar menu. */}
      <nav className="bottom-nav" aria-label="Main">
        <div className="bottom-nav-inner">
          {navItems.map(({ id, label, icon: Icon, badge }) => (
            <button
              key={id}
              className={`bottom-nav-item ${activeTab === id ? 'active' : ''}`}
              aria-current={activeTab === id ? 'page' : undefined}
              onClick={() => goTab(id)}
            >
              <Icon size={20} />
              {label}
              {badge !== undefined && badge > 0 && (
                <span className="bottom-nav-item-badge">{badge}</span>
              )}
            </button>
          ))}
        </div>
      </nav>

      {/* Account sheet (mobile) -- the sidebar footer's user/sign-out info,
          reachable via the top bar's avatar button since the sidebar itself
          is hidden below 769px. Reuses the modal/bottom-sheet styling. */}
      {accountSheetOpen && (
        <div className="modal-overlay" onClick={() => setAccountSheetOpen(false)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <h3>Account</h3>
              <button
                className="icon-btn"
                aria-label="Close"
                onClick={() => setAccountSheetOpen(false)}
              >
                <X size={16} />
              </button>
            </div>
            <div className="modal-body">
              {user?.email && (
                <div className="form-group">
                  <label>Signed in as</label>
                  <div style={{ fontSize: '14px', wordBreak: 'break-all' }}>{user.email}</div>
                </div>
              )}
              <div className="form-group" style={{ marginBottom: 0 }}>
                <label>Status</label>
                <div style={{ fontSize: '12px', color: 'var(--text-muted)' }}>
                  {lastIngestLabel ? `Last ingested ${lastIngestLabel}` : 'Never ingested'}
                </div>
              </div>
            </div>
            <div className="modal-footer">
              <button
                className="btn btn-secondary"
                style={{ width: '100%' }}
                onClick={() => {
                  setAccountSheetOpen(false);
                  logout();
                }}
              >
                <LogOut size={14} style={{ marginRight: '6px' }} />
                Sign out
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Add/Edit Title modal (Library view) */}
      {titleModal && (
        <TitleFormModal
          mode={titleModal.mode}
          initial={titleModal.mode === 'edit' ? titleModal.title : null}
          isSubmitting={createTitle.isPending || updateTitleMutation.isPending}
          onClose={() => setTitleModal(null)}
          onSubmit={(body) => {
            if (titleModal.mode === 'add') {
              createTitle.mutate(body);
            } else {
              updateTitleMutation.mutate({ id: titleModal.title.id, body });
            }
          }}
        />
      )}

      {/* Remap files modal (Library view) */}
      {remapTarget && (
        <RemapFilesModal
          torrentHash={remapTarget.hash}
          ruleId={remapTarget.ruleId}
          label={remapTarget.label}
          onClose={() => setRemapTarget(null)}
          onSaved={(warning) => {
            setRemapTarget(null);
            // 207: overrides saved, mapping rebuild failed -- the next
            // ingest reconciles it, but say so rather than look like success.
            if (warning) showToast(warning, 'error');
            else showToast('Remap saved.');
          }}
        />
      )}

      {/* Toasts */}
      <div className="toast-container" role="status" aria-live="polite">
        {toasts.map((t) => (
          <div key={t.id} className={`toast toast-${t.variant}`}>
            {t.variant === 'success' ? (
              <CheckCircle size={16} color="var(--accent-success)" />
            ) : (
              <AlertTriangle size={16} color="var(--accent-danger)" />
            )}
            <span style={{ flex: 1 }}>{t.message}</span>
            <button
              className="icon-btn"
              aria-label="Dismiss"
              style={{ border: 'none', background: 'transparent', padding: 2 }}
              onClick={() => setToasts((prev) => prev.filter((x) => x.id !== t.id))}
            >
              <X size={14} />
            </button>
          </div>
        ))}
      </div>
    </div>
  );
}

function AppContent() {
  const { user, isLoading } = useAuth();

  if (isLoading) {
    return (
      <div
        style={{
          minHeight: '100vh',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          backgroundColor: 'var(--bg-main)',
          color: 'var(--text-muted)',
        }}
      >
        Loading...
      </div>
    );
  }

  if (!user) {
    return <LoginPage />;
  }

  return <AdminApp />;
}

export default function App() {
  return (
    <BrowserRouter basename="/admin">
      <AuthProvider>
        <QueryClientProvider client={queryClient}>
          <AppContent />
        </QueryClientProvider>
      </AuthProvider>
    </BrowserRouter>
  );
}
