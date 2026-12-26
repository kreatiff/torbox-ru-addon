import type { LibraryEpisode, LibraryItem, LibrarySeason } from './types.js';

// The Library page answers two questions: "which shows do I have, and are
// they complete?" and, inside a show, "which episodes are missing or
// doubled?". Both are derived here from the same season data the old grid
// drew, so nothing new is needed from the API.

export type EpisodeState = 'mapped' | 'missing' | 'duplicate' | 'extra';

export interface EpisodeCell {
  episode: number;
  state: EpisodeState;
  files: string[];
  sources: LibraryEpisode['sources'];
}

export interface SeasonSummary {
  number: number;
  // Null when TMDB has no episode list for the season, so "missing" cannot
  // be known and is not claimed.
  total: number | null;
  // Distinct episodes with at least one file. The API's own count can exceed
  // `total` (the "13 / 12 ep" the old grid showed), which reads as nonsense.
  mapped: number;
  cells: EpisodeCell[];
  missing: number[];
  duplicates: number[];
  extras: number[];
  season: LibrarySeason;
}

export type ShowStatus = 'complete' | 'incomplete' | 'check' | 'empty';

export interface ShowSummary {
  seasons: SeasonSummary[];
  mapped: number;
  missing: number;
  problems: number;
  status: ShowStatus;
}

// Part 1 and part 2 of a split episode can share one number without being a
// problem; two files are only doubled when they hold the same thing.
function hasCompetingFiles(episode: LibraryEpisode): boolean {
  const parts = episode.sources.map((s) => s.part);
  return parts.length > 1 && (parts.includes(null) || new Set(parts).size < parts.length);
}

export function summariseSeason(season: LibrarySeason): SeasonSummary {
  const byEpisode = new Map(season.episodes.map((e) => [e.episode, e]));
  const total = season.totalEpisodesCount;
  const highest = Math.max(total ?? 0, ...season.episodes.map((e) => e.episode), 0);

  const cells: EpisodeCell[] = [];
  const missing: number[] = [];
  const duplicates: number[] = [];
  const extras: number[] = [];
  for (let ep = 1; ep <= highest; ep++) {
    const hit = byEpisode.get(ep);
    if (!hit) {
      // Without a known total there is no "should have been there".
      if (total !== null) {
        missing.push(ep);
        cells.push({ episode: ep, state: 'missing', files: [], sources: [] });
      }
      continue;
    }
    let state: EpisodeState = 'mapped';
    if (hasCompetingFiles(hit)) {
      state = 'duplicate';
      duplicates.push(ep);
    } else if (total !== null && ep > total) {
      state = 'extra';
      extras.push(ep);
    }
    cells.push({ episode: ep, state, files: hit.files, sources: hit.sources });
  }
  return {
    number: season.seasonNumber,
    total,
    mapped: season.episodes.length,
    cells,
    missing,
    duplicates,
    extras,
    season,
  };
}

export function summariseShow(show: LibraryItem): ShowSummary {
  const seasons = show.seasons.map(summariseSeason).sort((a, b) => a.number - b.number);
  const mapped = seasons.reduce((n, s) => n + s.mapped, 0);
  const missing = seasons.reduce((n, s) => n + s.missing.length, 0);
  const problems = seasons.reduce((n, s) => n + s.duplicates.length + s.extras.length, 0);
  const status: ShowStatus =
    seasons.length === 0 || mapped === 0
      ? 'empty'
      : problems > 0
        ? 'check'
        : missing > 0
          ? 'incomplete'
          : 'complete';
  return { seasons, mapped, missing, problems, status };
}

export type LibraryFilter = 'all' | 'incomplete' | 'check';

export function matchesLibraryFilter(status: ShowStatus, filter: LibraryFilter): boolean {
  if (filter === 'all') return true;
  if (filter === 'incomplete') return status === 'incomplete';
  return status === 'check' || status === 'empty';
}

export function seasonRangeLabel(seasons: SeasonSummary[]): string {
  if (seasons.length === 0) return 'No seasons yet';
  const nums = seasons.map((s) => s.number);
  const lo = Math.min(...nums);
  const hi = Math.max(...nums);
  if (seasons.length === 1) return `Season ${lo}`;
  return lo === hi ? `Season ${lo}` : `${seasons.length} seasons`;
}

// [1,2,3,5,6] -> "1–3, 5–6"
export function formatEpisodes(episodes: number[]): string {
  const sorted = [...new Set(episodes)].sort((a, b) => a - b);
  const parts: string[] = [];
  for (let i = 0; i < sorted.length;) {
    let j = i;
    while (j + 1 < sorted.length && sorted[j + 1] === (sorted[j] as number) + 1) j++;
    parts.push(j > i ? `${sorted[i]}–${sorted[j]}` : String(sorted[i]));
    i = j + 1;
  }
  return parts.join(', ');
}

// Episodes a rule shares with at least one other rule of the same season.
// Those are the doubled episodes, attributed: it is how a human finds which
// torrent to fix.
export function overlapsByRule(rules: { id: string; episodes: number[] }[]): Map<string, number[]> {
  const claimed = new Map<number, number>();
  for (const r of rules) for (const e of r.episodes) claimed.set(e, (claimed.get(e) ?? 0) + 1);
  return new Map(
    rules.map((r) => [r.id, r.episodes.filter((e) => (claimed.get(e) ?? 0) > 1)] as const),
  );
}
