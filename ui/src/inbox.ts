import type { FeedItem, LibraryItem, QueueItem } from './types.js';

// The Inbox is the one place a human is asked to decide something. It merges
// what used to live in three tabs: unmapped torrents (Queue), RuTracker
// entries that are unmatched or not yet downloaded (Feed). Health problems
// stay on the System page because they are not a per-item decision.

export type InboxFilter = 'all' | 'label' | 'episodes' | 'nomatch';

export type TorrentInboxItem = {
  kind: 'torrent';
  key: string;
  hash: string;
  raw: string;
  fileCount: number;
  proposal: QueueItem['proposal'] | null;
  // True once the proposal resolved to a real title. Without one there is
  // nothing safe to accept (expandRule needs a title), so it needs a human.
  matched: boolean;
  russian: boolean;
  // The show looks like one already in the Library (new season or re-upload
  // of something you follow), as opposed to a brand new title.
  inLibrary: boolean;
};

export type FeedInboxItem = {
  kind: 'feed';
  key: string;
  topicId: number;
  feed: FeedItem;
  matched: boolean;
  russian: boolean;
  inLibrary: boolean;
};

export type InboxItem = TorrentInboxItem | FeedInboxItem;

// Confident enough to offer a one-tap Accept. Same 0.8 boundary the old
// Queue table used for its green confidence badge.
export const CONFIDENT_THRESHOLD = 0.8;

// "Russian titled" means the release name is mostly Cyrillic. Three letters is
// the floor so a Latin name with one stray homoglyph does not count, and a
// Russian one with a Latin tag ("WEB-DL") still does.
export function isRussianName(name: string): boolean {
  return (name.match(/[\u0400-\u04FF]/g) ?? []).length >= 3;
}

// Loose comparison key: case, ё/е and punctuation differences must not hide a
// match between a release's title and a Library name.
function normaliseName(name: string): string {
  return name
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[^a-zа-я0-9]+/g, '');
}

export function buildInboxItems(
  queue: QueueItem[],
  feed: FeedItem[],
  library: LibraryItem[],
): InboxItem[] {
  const libraryIds = new Set(library.map((l) => l.id));
  const libraryNames = new Set(
    library.flatMap((l) => [l.nameRu, l.nameEn ?? '', ...l.aliases].map(normaliseName)),
  );
  libraryNames.delete('');

  const torrents: TorrentInboxItem[] = queue
    .map((q): TorrentInboxItem => {
      const p = q.proposal ?? null;
      return {
        kind: 'torrent',
        key: `torrent:${q.hash}`,
        hash: q.hash,
        raw: q.rawNameAtIngest,
        fileCount: q.fileCount,
        proposal: p,
        matched: Boolean(p?.titleId),
        russian: isRussianName(q.rawNameAtIngest),
        // Either the proposal resolved to a title that is already in the
        // Library, or (for an unresolved one) its proposed name equals a
        // Library name or alias.
        inLibrary:
          (p?.titleId != null && libraryIds.has(p.titleId)) ||
          (p?.proposedTitle != null && libraryNames.has(normaliseName(p.proposedTitle))),
      };
    })
    // Likely-already-followed shows first. Array.sort is stable, so server
    // order is kept inside each group.
    .sort((a, b) => Number(b.inLibrary) - Number(a.inLibrary));

  // A feed entry needs attention when it has no show yet (the human must
  // pick one) or it is matched but not downloaded and its episode is not
  // already mapped. Anything already downloaded, or whose episode is already
  // in the Library, is finished and would only add noise.
  const feedItems: FeedInboxItem[] = feed
    .filter((f) => !f.downloadedAt && (f.titleId === null || !f.alreadyInLibrary))
    .map((f) => ({
      kind: 'feed',
      key: `feed:${f.topicId}`,
      topicId: f.topicId,
      feed: f,
      matched: f.titleId !== null,
      russian: isRussianName(f.rawTitle),
      // A matched feed entry is matched against a Library title by definition.
      inLibrary: f.titleId !== null,
    }));

  const unmatchedFeed = feedItems.filter((i) => !i.matched);
  const matchedFeed = feedItems.filter((i) => i.matched);
  // Torrents first (they block playback; ones that look like Library shows
  // lead), then the entries needing a show, then plain new episodes.
  return [...torrents, ...unmatchedFeed, ...matchedFeed];
}

export function matchesFilter(item: InboxItem, filter: InboxFilter): boolean {
  switch (filter) {
    case 'all':
      return true;
    case 'label':
      return item.kind === 'torrent' && item.matched;
    case 'episodes':
      return item.kind === 'feed' && item.matched;
    case 'nomatch':
      return !item.matched;
  }
}

export function inboxPath(item: InboxItem): string {
  return item.kind === 'torrent' ? `/inbox/torrent/${item.hash}` : `/inbox/feed/${item.topicId}`;
}

export function inboxKeyFromParams(
  kind: string | undefined,
  id: string | undefined,
): string | null {
  if (!id || (kind !== 'torrent' && kind !== 'feed')) return null;
  return `${kind}:${id}`;
}

export function itemTitle(item: InboxItem): string {
  if (item.kind === 'feed') {
    return item.feed.titleName ?? item.feed.rawTitle;
  }
  return item.proposal?.title?.nameRu ?? item.proposal?.proposedTitle ?? 'No show found yet';
}

// Percent + wording for the confidence chip. The wording matters more than
// the colour: it is what a colour-blind user or a screen reader gets.
export function confidenceChip(confidence: number | undefined): {
  label: string;
  variant: 'success' | 'attention' | 'danger';
} {
  const c = confidence ?? 0;
  const pct = Math.round(c * 100);
  if (c >= CONFIDENT_THRESHOLD) return { label: `${pct}% sure`, variant: 'success' };
  if (c >= 0.4) return { label: `${pct}% check`, variant: 'attention' };
  return { label: `${pct}% unsure`, variant: 'danger' };
}
