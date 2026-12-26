import { useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { AlertTriangle, CheckCircle, FolderOpen, Plus, Search } from 'lucide-react';
import type { LibraryItem, TitleRecord } from '../types.js';
import { LoadingState, EmptyState } from '../components/states.js';
import {
  matchesLibraryFilter,
  seasonRangeLabel,
  summariseShow,
  type LibraryFilter,
  type ShowStatus,
} from '../library.js';
import { LibraryShowView } from './LibraryShowView.js';

// --- LIBRARY VIEW ---
// A shelf of posters answers "what do I have, and is any of it wrong?" at a
// glance. Everything about one show (seasons, episodes, which torrents feed
// them, remapping) lives one tap deeper at /library/:id instead of being
// crammed into every card.
interface LibraryViewProps {
  library: LibraryItem[];
  isLoading: boolean;
  onEditRule: (torrentHash: string, ruleId: string) => void;
  onRemapRule: (torrentHash: string, ruleId: string, label: string) => void;
  onAddTitle: () => void;
  onEditTitle: (title: TitleRecord) => void;
}

const STATUS_CHIP: Record<ShowStatus, { label: string; className: string } | null> = {
  complete: { label: 'Complete', className: 'success' },
  incomplete: null, // filled in per show with the missing count
  check: { label: 'Check', className: 'attention' },
  empty: { label: 'No episodes', className: 'neutral' },
};

const FILTERS: { id: LibraryFilter; label: string }[] = [
  { id: 'all', label: 'All shows' },
  { id: 'incomplete', label: 'Incomplete' },
  { id: 'check', label: 'Needs a look' },
];

export function LibraryView(props: LibraryViewProps) {
  const { library, isLoading, onAddTitle } = props;
  const { id } = useParams();
  const navigate = useNavigate();
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<LibraryFilter>('all');

  if (isLoading) return <LoadingState label="Loading library..." />;

  const selected = id ? library.find((s) => s.id === id) : undefined;
  if (id) {
    if (!selected) {
      return (
        <div className="view-body">
          <EmptyState
            icon={FolderOpen}
            iconColor="var(--text-dim)"
            title="Show not found"
            description="It may have been removed."
          />
          <p style={{ textAlign: 'center' }}>
            <button className="btn btn-primary" onClick={() => navigate('/library')}>
              Back to Library
            </button>
          </p>
        </div>
      );
    }
    return (
      <LibraryShowView
        key={selected.id}
        show={selected}
        onBack={() => navigate('/library')}
        onEditRule={props.onEditRule}
        onRemapRule={props.onRemapRule}
        onEditTitle={props.onEditTitle}
      />
    );
  }

  const rows = library.map((show) => ({ show, summary: summariseShow(show) }));
  const counts = {
    all: rows.length,
    incomplete: rows.filter((r) => matchesLibraryFilter(r.summary.status, 'incomplete')).length,
    check: rows.filter((r) => matchesLibraryFilter(r.summary.status, 'check')).length,
  };
  const q = query.trim().toLowerCase();
  const visible = rows.filter(
    (r) =>
      matchesLibraryFilter(r.summary.status, filter) &&
      (q === '' ||
        r.show.nameRu.toLowerCase().includes(q) ||
        (r.show.nameEn?.toLowerCase().includes(q) ?? false) ||
        r.show.aliases.some((a) => a.toLowerCase().includes(q))),
  );

  return (
    <>
      <div className="view-header">
        <h2>Library</h2>
        <div className="view-header-actions" style={{ gap: '8px' }}>
          <div className="search-field">
            <Search size={14} aria-hidden="true" />
            <input
              type="search"
              placeholder="Search shows"
              aria-label="Search shows"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              className="filter-input"
            />
          </div>
          <button className="btn btn-primary" onClick={onAddTitle}>
            <Plus size={14} /> Add show
          </button>
        </div>
      </div>
      <div className="view-body">
        {library.length === 0 ? (
          <EmptyState
            icon={FolderOpen}
            iconColor="var(--text-dim)"
            title="Library is empty"
            description='Shows appear here once torrents in the Inbox are accepted, or use "Add show" to add one by hand.'
          />
        ) : (
          <>
            <div className="filter-chips" role="group" aria-label="Filter shows">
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
            {visible.length === 0 ? (
              <p className="panel-empty">Nothing matches.</p>
            ) : (
              <ul className="shelf">
                {visible.map(({ show, summary }) => {
                  const chip =
                    summary.status === 'incomplete'
                      ? { label: `${summary.missing} missing`, className: 'info' }
                      : STATUS_CHIP[summary.status];
                  const poster = show.posterUrl ?? show.kinopoiskPosterUrl;
                  return (
                    <li key={show.id}>
                      <Link to={`/library/${show.id}`} className="shelf-tile">
                        {poster ? (
                          <img src={poster} alt="" className="shelf-poster" loading="lazy" />
                        ) : (
                          <div className="shelf-poster shelf-poster-empty" aria-hidden="true">
                            {show.nameRu.slice(0, 1)}
                          </div>
                        )}
                        <span className="shelf-name">{show.nameRu}</span>
                        <span className="shelf-meta">
                          {seasonRangeLabel(summary.seasons)} · {summary.mapped} ep
                        </span>
                        {chip && (
                          <span className={`badge ${chip.className} shelf-chip`}>
                            {summary.status === 'complete' && <CheckCircle size={11} />}
                            {summary.status === 'check' && <AlertTriangle size={11} />}
                            {chip.label}
                          </span>
                        )}
                      </Link>
                    </li>
                  );
                })}
              </ul>
            )}
          </>
        )}
      </div>
    </>
  );
}
