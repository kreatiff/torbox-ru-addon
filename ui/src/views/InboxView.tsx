import { useEffect, useState } from 'react';
import type { UseMutationResult } from '@tanstack/react-query';
import {
  Check,
  CheckCircle,
  ChevronDown,
  ChevronLeft,
  ChevronUp,
  Download,
  ExternalLink,
  RefreshCw,
  Search,
  Sparkles,
  TriangleAlert,
} from 'lucide-react';
import type {
  DownloadFeedEntryResponse,
  LibraryItem,
  MatchFeedEntryResponse,
  RefreshFeedResponse,
  SaveRuleBody,
  SaveRuleResponse,
  TorrentDetails,
} from '../types.js';
import {
  CONFIDENT_THRESHOLD,
  confidenceChip,
  itemTitle,
  matchesFilter,
  type FeedInboxItem,
  type InboxFilter,
  type InboxItem,
  type TorrentInboxItem,
} from '../inbox.js';
import { formatPart, highlightHomoglyphs } from '../lib/format.js';
import { EmptyState, LoadingState } from '../components/states.js';
import { LabellerView } from './LabellerView.js';

const FILTERS: { id: InboxFilter; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'label', label: 'To label' },
  { id: 'episodes', label: 'New episodes' },
  { id: 'nomatch', label: 'No match' },
];

interface InboxViewProps {
  items: InboxItem[];
  // Items the Russian-only default is hiding, and the switch to reveal them.
  hiddenCount: number;
  showAll: boolean;
  onShowAllChange: (value: boolean) => void;
  isLoading: boolean;
  selectedKey: string | null;
  // `replace` is used for automatic selection so Back does not bounce
  // between an empty /inbox and the item it auto-opened.
  onOpen: (item: InboxItem | null, replace?: boolean) => void;
  onQuickAccept: (item: TorrentInboxItem) => void;
  details: TorrentDetails | undefined;
  isDetailsLoading: boolean;
  saveRule: UseMutationResult<SaveRuleResponse, Error, SaveRuleBody>;
  library: LibraryItem[];
  downloadFeedEntry: UseMutationResult<DownloadFeedEntryResponse, Error, number>;
  matchFeedEntry: UseMutationResult<
    MatchFeedEntryResponse,
    Error,
    { topicId: number; titleId: string }
  >;
  refreshFeed: UseMutationResult<RefreshFeedResponse, Error, void>;
}

export function InboxView({
  items,
  hiddenCount,
  showAll,
  onShowAllChange,
  isLoading,
  selectedKey,
  onOpen,
  onQuickAccept,
  details,
  isDetailsLoading,
  saveRule,
  library,
  downloadFeedEntry,
  matchFeedEntry,
  refreshFeed,
}: InboxViewProps) {
  const [filter, setFilter] = useState<InboxFilter>('all');
  const [query, setQuery] = useState('');

  const q = query.trim().toLowerCase();
  const visible = items.filter(
    (item) =>
      matchesFilter(item, filter) &&
      (q === '' ||
        (item.kind === 'torrent' ? item.raw : item.feed.rawTitle).toLowerCase().includes(q) ||
        itemTitle(item).toLowerCase().includes(q)),
  );
  const selected = items.find((i) => i.key === selectedKey) ?? null;
  const selectedIdx = visible.findIndex((i) => i.key === selectedKey);
  const counts: Record<InboxFilter, number> = {
    all: items.length,
    label: items.filter((i) => matchesFilter(i, 'label')).length,
    episodes: items.filter((i) => matchesFilter(i, 'episodes')).length,
    nomatch: items.filter((i) => matchesFilter(i, 'nomatch')).length,
  };

  const step = (delta: number) => {
    if (visible.length === 0) return;
    const from = selectedIdx === -1 ? (delta > 0 ? -1 : visible.length) : selectedIdx;
    const next = visible[Math.min(Math.max(from + delta, 0), visible.length - 1)];
    if (next) onOpen(next);
  };

  // On a wide screen an empty detail pane is dead space, so open the first
  // item on arrival and whenever the selected one leaves the list (accepted,
  // downloaded). On a phone the list must stay visible, so do nothing there.
  const firstVisible = visible[0] ?? null;
  useEffect(() => {
    if (selected || !firstVisible) return;
    if (window.matchMedia('(min-width: 769px)').matches) {
      onOpen(firstVisible, true);
    }
  }, [selected, firstVisible, onOpen]);

  // j/k (or arrows) move through the list and s skips to the next item. Ignored
  // while typing or with a modifier held, so it never fights the form.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target;
      if (
        t instanceof HTMLInputElement ||
        t instanceof HTMLTextAreaElement ||
        t instanceof HTMLSelectElement
      ) {
        return;
      }
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === 'j' || e.key === 'ArrowDown' || e.key === 's') {
        e.preventDefault();
        step(1);
      } else if (e.key === 'k' || e.key === 'ArrowUp') {
        e.preventDefault();
        step(-1);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  return (
    <div className={`inbox ${selected ? 'has-selection' : ''}`}>
      <section className="inbox-list" aria-label="Inbox">
        <div className="inbox-list-head">
          <div className="inbox-title-row">
            <h2>Inbox</h2>
            <span className="inbox-count">
              {items.length === 0 ? 'Nothing waiting' : `${items.length} need a decision`}
            </span>
            <button
              type="button"
              className="icon-btn icon-btn-neutral"
              title="Check RuTracker for new entries"
              aria-label="Refresh RuTracker feed"
              disabled={refreshFeed.isPending}
              onClick={() => refreshFeed.mutate()}
            >
              <RefreshCw size={15} className={refreshFeed.isPending ? 'spin' : undefined} />
            </button>
          </div>
          <div className="inbox-search">
            <Search size={14} aria-hidden="true" />
            <input
              type="search"
              placeholder="Search torrents and shows"
              aria-label="Search the inbox"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </div>
          <div className="filter-chips" role="group" aria-label="Filter">
            {FILTERS.map((f) => (
              <button
                key={f.id}
                type="button"
                className={`filter-chip ${filter === f.id ? 'active' : ''}`}
                aria-pressed={filter === f.id}
                onClick={() => setFilter(f.id)}
              >
                {f.label} <span>{counts[f.id]}</span>
              </button>
            ))}
          </div>
          <label className="inbox-language">
            <input
              type="checkbox"
              checked={showAll}
              onChange={(e) => onShowAllChange(e.target.checked)}
            />
            <span>
              {showAll ? 'Showing all languages' : 'Russian titles only'}
              {!showAll && hiddenCount > 0 && <em> · {hiddenCount} hidden</em>}
            </span>
            <strong>Show all</strong>
          </label>
        </div>

        <div className="inbox-scroll">
          {isLoading ? (
            <LoadingState label="Loading inbox..." />
          ) : items.length === 0 ? (
            <EmptyState
              icon={CheckCircle}
              iconColor="var(--accent-success)"
              title="All caught up"
              description={
                hiddenCount > 0
                  ? `Nothing Russian-titled is waiting. ${hiddenCount} other item${hiddenCount === 1 ? ' is' : 's are'} hidden; turn on Show all to see ${hiddenCount === 1 ? 'it' : 'them'}.`
                  : 'No torrents to label and no new episodes. New ones appear here after the next ingest.'
              }
            />
          ) : visible.length === 0 ? (
            <p className="panel-empty">Nothing matches this filter.</p>
          ) : (
            visible.map((item) => (
              <InboxRow
                key={item.key}
                item={item}
                selected={item.key === selectedKey}
                onOpen={() => onOpen(item)}
                onQuickAccept={onQuickAccept}
                accepting={
                  item.kind === 'torrent' &&
                  saveRule.isPending &&
                  saveRule.variables?.torrentHash === item.hash
                }
              />
            ))
          )}
        </div>
      </section>

      <section className="inbox-detail" aria-label="Item details">
        {selected ? (
          <>
            <div className="inbox-detail-top">
              <button
                type="button"
                className="icon-btn icon-btn-neutral inbox-back"
                aria-label="Back to the inbox list"
                onClick={() => onOpen(null)}
              >
                <ChevronLeft size={18} />
              </button>
              <span className={`badge ${selected.matched ? 'info' : 'attention'}`}>
                {selected.kind === 'torrent' ? 'Unmapped torrent' : 'RuTracker entry'}
              </span>
              <span className="inbox-detail-meta">
                {selected.kind === 'torrent'
                  ? `${selected.fileCount} files`
                  : new Date(selected.feed.lastUpdated).toLocaleString()}
              </span>
              <span className="inbox-detail-pos">
                {selectedIdx >= 0 ? `${selectedIdx + 1} of ${visible.length}` : ''}
                <button
                  type="button"
                  className="icon-btn icon-btn-neutral"
                  aria-label="Previous item"
                  onClick={() => step(-1)}
                >
                  <ChevronUp size={16} />
                </button>
                <button
                  type="button"
                  className="icon-btn icon-btn-neutral"
                  aria-label="Next item"
                  onClick={() => step(1)}
                >
                  <ChevronDown size={16} />
                </button>
              </span>
            </div>
            {selected.kind === 'torrent' ? (
              <LabellerView
                key={selected.hash}
                hash={selected.hash}
                details={details}
                isLoading={isDetailsLoading}
                saveRule={saveRule}
                initialRuleId={null}
                proposal={selected.proposal}
                skipLabel="Skip for now"
                acceptLabel="Accept and next"
                onCancel={() => step(1)}
              />
            ) : (
              <FeedDetail
                key={selected.key}
                item={selected}
                library={library}
                downloadFeedEntry={downloadFeedEntry}
                matchFeedEntry={matchFeedEntry}
              />
            )}
          </>
        ) : (
          <div className="state-message">
            <p>Select an item to review it. Use J and K to move through the list.</p>
          </div>
        )}
      </section>
    </div>
  );
}

function InboxRow({
  item,
  selected,
  onOpen,
  onQuickAccept,
  accepting,
}: {
  item: InboxItem;
  selected: boolean;
  onOpen: () => void;
  onQuickAccept: (item: TorrentInboxItem) => void;
  accepting: boolean;
}) {
  const title = itemTitle(item);
  const chips =
    item.kind === 'torrent' ? (
      <>
        {item.inLibrary && <span className="badge info">In your Library</span>}
        {item.proposal && item.matched && (
          <span className="badge neutral">
            S{item.proposal.proposedSeason} · {item.fileCount} files
          </span>
        )}
        {item.matched ? (
          <span className={`badge ${confidenceChip(item.proposal?.confidence).variant}`}>
            {confidenceChip(item.proposal?.confidence).label}
          </span>
        ) : (
          <span className="badge danger">Needs you</span>
        )}
      </>
    ) : item.matched ? (
      <>
        <span className="badge info">New episode</span>
        {item.feed.season !== null && item.feed.episode !== null && (
          <span className="badge neutral">
            S{String(item.feed.season).padStart(2, '0')}E
            {String(item.feed.episode).padStart(2, '0')}
            {formatPart(item.feed.part)}
          </span>
        )}
      </>
    ) : (
      <span className="badge attention">Pick a show</span>
    );

  const canQuickAccept =
    item.kind === 'torrent' &&
    item.matched &&
    (item.proposal?.confidence ?? 0) >= CONFIDENT_THRESHOLD;

  return (
    <div className={`inbox-row ${selected ? 'selected' : ''}`}>
      <button type="button" className="inbox-row-main" onClick={onOpen} aria-current={selected}>
        <span className={`inbox-row-icon ${item.matched ? '' : 'warn'}`} aria-hidden="true">
          {item.kind === 'torrent' ? (
            item.matched ? (
              <Sparkles size={15} />
            ) : (
              <TriangleAlert size={15} />
            )
          ) : (
            <Download size={15} />
          )}
        </span>
        <span className="inbox-row-text">
          <span className="inbox-row-title">{title}</span>
          <span className="inbox-row-raw mono">
            {item.kind === 'torrent' ? item.raw : item.feed.rawTitle}
          </span>
          <span className="inbox-row-chips">{chips}</span>
        </span>
      </button>
      {/* Phone-only shortcuts (CSS hides them on desktop): the old Queue
          offered quick-accept only through the `a` key, which a touch screen
          does not have. */}
      <div className="inbox-row-actions">
        {canQuickAccept && item.kind === 'torrent' && (
          <button
            type="button"
            className="btn btn-primary"
            disabled={accepting}
            onClick={() => onQuickAccept(item)}
          >
            <Check size={16} /> {accepting ? 'Saving...' : 'Accept'}
          </button>
        )}
        <button type="button" className="btn btn-secondary" onClick={onOpen}>
          {item.kind === 'torrent' ? 'Review' : item.matched ? 'Details' : 'Pick show'}
        </button>
      </div>
    </div>
  );
}

function FeedDetail({
  item,
  library,
  downloadFeedEntry,
  matchFeedEntry,
}: {
  item: FeedInboxItem;
  library: LibraryItem[];
  downloadFeedEntry: UseMutationResult<DownloadFeedEntryResponse, Error, number>;
  matchFeedEntry: UseMutationResult<
    MatchFeedEntryResponse,
    Error,
    { topicId: number; titleId: string }
  >;
}) {
  const f = item.feed;
  const downloading = downloadFeedEntry.isPending && downloadFeedEntry.variables === f.topicId;
  return (
    <div className="editor">
      <div className="editor-scroll">
        <div className="editor-section">
          <span className="editor-label">RuTracker title</span>
          <div className="mono editor-raw">{highlightHomoglyphs(f.rawTitle)}</div>
          <a href={f.url} target="_blank" rel="noreferrer" className="inline-link">
            Open on RuTracker <ExternalLink size={12} />
          </a>
        </div>

        {item.matched ? (
          <div className="editor-section">
            <span className="editor-label">Show</span>
            <div className="show-card">
              <div className="show-card-body">
                <h3>{f.titleName}</h3>
                <p>
                  {f.season !== null && f.episode !== null
                    ? `Season ${f.season}, episode ${f.episode}${formatPart(f.part)}`
                    : 'Episode not detected from the title'}
                </p>
                <p className="show-card-why">
                  Downloading sends it to TorBox. It is mapped automatically on the next ingest once
                  TorBox has the files.
                </p>
              </div>
            </div>
          </div>
        ) : (
          <div className="editor-section">
            <span className="editor-label">Which show is this?</span>
            <FeedMatchPicker
              library={library}
              disabled={matchFeedEntry.isPending}
              onSelect={(titleId) => matchFeedEntry.mutate({ topicId: f.topicId, titleId })}
            />
            <p className="editor-hint">
              Search your Library. If the show is not there yet, add it from the Library page first.
            </p>
          </div>
        )}
      </div>
      <div className="editor-actions">
        <span />
        <button
          type="button"
          className="btn btn-primary btn-large"
          disabled={!item.matched || downloading}
          onClick={() => downloadFeedEntry.mutate(f.topicId)}
        >
          <Download size={16} />
          {downloading ? 'Downloading...' : 'Download to TorBox'}
        </button>
      </div>
    </div>
  );
}

// Autocomplete over the already-fetched Library titles.
function FeedMatchPicker({
  library,
  onSelect,
  disabled,
}: {
  library: LibraryItem[];
  onSelect: (titleId: string) => void;
  disabled: boolean;
}) {
  const [query, setQuery] = useState('');
  const normalised = query.trim().toLowerCase();
  const matches =
    normalised.length === 0
      ? []
      : library
          .filter(
            (title) =>
              title.nameRu.toLowerCase().includes(normalised) ||
              title.nameEn?.toLowerCase().includes(normalised),
          )
          .slice(0, 8);

  return (
    <div style={{ position: 'relative' }}>
      <input
        type="text"
        placeholder="Search your Library..."
        aria-label="Search your Library"
        value={query}
        disabled={disabled}
        onChange={(e) => setQuery(e.target.value)}
      />
      {matches.length > 0 && (
        <div className="dropdown-panel">
          {matches.map((title) => (
            <div
              key={title.id}
              className="dropdown-panel-item"
              onClick={() => {
                onSelect(title.id);
                setQuery('');
              }}
            >
              {title.nameRu}
              {title.nameEn ? ` / ${title.nameEn}` : ''}
              {title.year ? ` (${title.year})` : ''}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
