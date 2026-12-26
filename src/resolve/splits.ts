import { parseEpisodePart } from '../extract/part.js';
import { parseXofY } from '../extract/xOfY.js';
import { normalise } from '../normalize/normalise.js';

/**
 * One release-numbered episode that comes out in several parts.
 *
 * `separate`: whether the metadata provider numbers each part as its own
 * episode (true: everything after it shifts) or lists the pair once (false:
 * all parts share one episode and nothing shifts).
 */
export interface SeasonSplit {
  season: number;
  episode: number;
  parts: number;
  separate: boolean;
}

/** An episode number as the release states it, before splits are applied. */
export interface ReleaseEntry {
  fileId: number;
  season: number;
  episode: number;
  part: number | null;
  /** Position after the entry's start, for file-counting numbering modes. */
  offset: number;
  /** Already provider numbering -- splits must not touch it. */
  absolute: boolean;
}

/** Names come from strangers, so a part number above this is treated as a
 * misread rather than a reason to renumber the season. A human can still
 * enter a bigger split in the Library. */
export const MAX_LEARNED_PARTS = 4;

/** Release (episode, part) -> provider episode number. */
export function toProviderEpisode(
  season: number,
  episode: number,
  part: number | null,
  splits: SeasonSplit[],
): number {
  let result = episode;
  let own: SeasonSplit | undefined;
  for (const split of splits) {
    if (split.season !== season) continue;
    if (split.episode === episode) own = split;
    if (split.episode < episode && split.separate) result += split.parts - 1;
  }
  const partsAreSeparate = own ? own.separate && own.parts > 1 : true;
  const plausible = part !== null && part <= Math.max(own?.parts ?? 0, MAX_LEARNED_PARTS);
  return plausible && partsAreSeparate ? result + part - 1 : result;
}

/**
 * Every split implied by a release's own part labels. Seeing any part, even
 * part 1, means there are at least two.
 *
 * Parts are taken to be separate provider episodes unless the evidence says
 * otherwise: a complete pack ("12 из 12") whose highest release number
 * already accounts for every episode the provider lists leaves no room for
 * the extra parts.
 */
export function learnSplits(
  entries: ReleaseEntry[],
  torrentName: string | null,
  providerEpisodeCount: number | null = null,
): SeasonSplit[] {
  const bySeasonEpisode = new Map<string, SeasonSplit>();
  const maxEpisode = new Map<number, number>();
  for (const e of entries) {
    if (e.absolute) continue;
    maxEpisode.set(e.season, Math.max(maxEpisode.get(e.season) ?? 0, e.episode));
    if (e.part === null || e.part > MAX_LEARNED_PARTS) continue;
    const key = `${e.season}:${e.episode}`;
    const parts = Math.max(2, e.part, bySeasonEpisode.get(key)?.parts ?? 0);
    bySeasonEpisode.set(key, { season: e.season, episode: e.episode, parts, separate: true });
  }

  const xOfY = torrentName ? parseXofY(normalise(torrentName)) : null;
  const complete = xOfY !== null && xOfY.present === xOfY.total;
  return [...bySeasonEpisode.values()].map((split) => ({
    ...split,
    separate: !(
      complete &&
      providerEpisodeCount !== null &&
      providerEpisodeCount > 0 &&
      providerEpisodeCount <= (maxEpisode.get(split.season) ?? 0)
    ),
  }));
}

/** Stored splits win over learned ones: they carry any human correction. */
export function mergeSplits(stored: SeasonSplit[], learned: SeasonSplit[]): SeasonSplit[] {
  const known = new Set(stored.map((s) => `${s.season}:${s.episode}`));
  return [...stored, ...learned.filter((s) => !known.has(`${s.season}:${s.episode}`))];
}

/** Part label for one file: its own name first, then (when it is the only
 * video) the torrent's name, which is often the only descriptive one. */
export function detectFilePart(
  path: string,
  season: number,
  torrentName: string | null,
  isOnlyVideo: boolean,
): ReturnType<typeof parseEpisodePart> {
  const own = parseEpisodePart(path.replace(/.*[/\\]/, ''), season);
  return own ?? (isOnlyVideo && torrentName ? parseEpisodePart(torrentName, season) : null);
}
