import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import {
  Bot,
  Download,
  FileWarning,
  Hand,
  Inbox as InboxIcon,
  Rss,
  Server,
  Trash2,
  Wand2,
  type LucideIcon,
} from 'lucide-react';
import { apiFetch } from '../api.js';
import type { ActivityEntry } from '../types.js';
import { LoadingState } from '../components/states.js';

// A plain-language history of what the system and you did. Filters are
// about what happened, not who did it, because "did anything get mapped
// while I was away?" is the question people actually open this page with.
type Group = 'all' | 'mapped' | 'review' | 'fetched' | 'you' | 'problems';

const GROUPS: { id: Group; label: string; kinds: string[] | null }[] = [
  { id: 'all', label: 'Everything', kinds: null },
  { id: 'mapped', label: 'Added to Library', kinds: ['auto_mapped', 'rule_saved'] },
  { id: 'review', label: 'Needs review', kinds: ['queued_for_review'] },
  { id: 'fetched', label: 'New downloads', kinds: ['torrents_fetched', 'feed_matched'] },
  { id: 'you', label: 'Your actions', kinds: ['rule_saved', 'feed_downloaded', 'torrents_purged'] },
  { id: 'problems', label: 'Problems', kinds: ['ingest_failed'] },
];

const KIND_META: Record<string, { icon: LucideIcon; label: string; tone: string }> = {
  auto_mapped: { icon: Wand2, label: 'Added automatically', tone: 'success' },
  rule_saved: { icon: Hand, label: 'You mapped', tone: 'info' },
  queued_for_review: { icon: InboxIcon, label: 'Needs review', tone: 'warning' },
  torrents_fetched: { icon: Server, label: 'New in TorBox', tone: 'info' },
  feed_matched: { icon: Rss, label: 'RuTracker match', tone: 'info' },
  feed_downloaded: { icon: Download, label: 'You sent to TorBox', tone: 'info' },
  torrents_purged: { icon: Trash2, label: 'Cleaned up', tone: 'neutral' },
  ingest_failed: { icon: FileWarning, label: 'Sync failed', tone: 'danger' },
};
const FALLBACK_META = { icon: Bot, label: 'Note', tone: 'neutral' };

function dayLabel(d: Date): string {
  const today = new Date();
  const yesterday = new Date();
  yesterday.setDate(today.getDate() - 1);
  if (d.toDateString() === today.toDateString()) return 'Today';
  if (d.toDateString() === yesterday.toDateString()) return 'Yesterday';
  return d.toLocaleDateString(undefined, { weekday: 'long', month: 'short', day: 'numeric' });
}

function entryLink(entry: ActivityEntry): string | null {
  const hash = entry.data?.['hash'];
  if (entry.kind === 'queued_for_review' && typeof hash === 'string') {
    return `/inbox/torrent/${hash}`;
  }
  return null;
}

export function ActivityView() {
  const [group, setGroup] = useState<Group>('all');
  const kinds = GROUPS.find((g) => g.id === group)?.kinds ?? null;
  const { data = [], isLoading } = useQuery({
    queryKey: ['activity', group],
    queryFn: () =>
      apiFetch<ActivityEntry[]>(
        `/api/activity?limit=200${kinds ? `&kinds=${kinds.join(',')}` : ''}`,
      ),
    // Cheap, and the point of the page is to see what just happened.
    refetchInterval: 30_000,
  });

  const days: { label: string; entries: ActivityEntry[] }[] = [];
  for (const entry of data) {
    const label = dayLabel(new Date(entry.at));
    const last = days[days.length - 1];
    if (last && last.label === label) last.entries.push(entry);
    else days.push({ label, entries: [entry] });
  }

  return (
    <>
      <div className="view-header">
        <h2>Activity</h2>
        <span className="view-header-meta">What was added, detected and changed</span>
      </div>
      <div className="view-body">
        <div className="filter-chips" role="group" aria-label="Filter activity">
          {GROUPS.map((g) => (
            <button
              key={g.id}
              type="button"
              className={`filter-chip ${group === g.id ? 'active' : ''}`}
              aria-pressed={group === g.id}
              onClick={() => setGroup(g.id)}
            >
              {g.label}
            </button>
          ))}
        </div>

        {isLoading ? (
          <LoadingState label="Loading activity..." />
        ) : data.length === 0 ? (
          <p className="panel-empty">
            Nothing here yet. This fills in as torrents are fetched, shows are matched and you make
            changes.
          </p>
        ) : (
          days.map((day) => (
            <section key={day.label} className="activity-day">
              <h3 className="activity-day-label">{day.label}</h3>
              <ul className="activity-list">
                {day.entries.map((entry) => {
                  const meta = KIND_META[entry.kind] ?? FALLBACK_META;
                  const Icon = meta.icon;
                  const link = entryLink(entry);
                  return (
                    <li key={entry.id} className="activity-row">
                      <span className={`activity-icon tone-${meta.tone}`} aria-hidden="true">
                        <Icon size={16} />
                      </span>
                      <div className="activity-body">
                        <div className="activity-message">{entry.message}</div>
                        <div className="activity-meta">
                          {meta.label} ·{' '}
                          {new Date(entry.at).toLocaleTimeString([], {
                            hour: '2-digit',
                            minute: '2-digit',
                          })}
                          {link && (
                            <>
                              {' '}
                              · <Link to={link}>Review</Link>
                            </>
                          )}
                        </div>
                      </div>
                    </li>
                  );
                })}
              </ul>
            </section>
          ))
        )}
      </div>
    </>
  );
}
