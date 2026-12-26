import { parseTorrent, parseEpisodeSource } from '../extract/cascade.js';
import { normalise } from '../normalize/normalise.js';
import { parseEpisodePart } from '../extract/part.js';
import { episodeWords } from '../extract/vocabulary.js';
import type { SeasonSplit } from '../resolve/splits.js';

export interface FeedEntrySeasonEpisode {
  season: number | null;
  episode: number | null;
  /** The part (or parts, when `to` > `from`) of a split episode. */
  part?: { from: number; to: number };
  /** The title covers a range of episodes; `episode` is the last of them. */
  isPack?: true;
}

const partWord = normalise('часть');
const words = episodeWords
  .filter((w) => w !== partWord)
  .map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  .join('|');
const of = normalise('из');
// "1-12 выпуск из 12", "1-12 из 12", "выпуски 1-12"
const RANGE = new RegExp(
  `(?<!\\d)(\\d{1,3})\\s*-\\s*(\\d{1,3})\\s*(?:${words}|${of}\\s)|(?:${words})\\s*:?\\s*(\\d{1,3})\\s*-\\s*(\\d{1,3})(?!\\d)`,
  'i',
);
// "10 из 10 выпуск": the count comes before the word, so it isn't one
// episode the way "3 выпуск из 9" is.
const COUNT = new RegExp(`(?<!\\d)(\\d{1,3})\\s*${of}\\s*\\d{1,3}\\s*(?:${words})`, 'i');

function parsePack(source: string): number | null {
  const range = RANGE.exec(source);
  if (range) {
    const first = Number(range[1] ?? range[3]);
    const last = Number(range[2] ?? range[4]);
    if (last > first) return last;
  }
  const count = COUNT.exec(source);
  return count && Number(count[1]) > 1 ? Number(count[1]) : null;
}

/**
 * Best-effort season/episode extraction from a feed entry's raw title, for
 * the "already in library" check on the Feed tab. Reuses the same
 * extractor cascade a single-file torrent goes through (`cascade()` in
 * extract/cascade.ts treats a lone video file's torrent name exactly this
 * way) rather than duplicating season/episode-number parsing here -- a feed
 * entry's rawTitle is the same string shape as `torrents.raw_name_at_ingest`.
 *
 * Verified against real feed data: "5 выпуск" -> 5, "3 выпуск из 9" -> 3,
 * "серии 54 из 59" -> 54.
 */
export function parseFeedEntrySeasonEpisode(rawTitle: string): FeedEntrySeasonEpisode {
  const torrentParse = parseTorrent(rawTitle);
  const source = normalise(rawTitle);
  const { season } = torrentParse;

  const part = parseEpisodePart(rawTitle, season);
  if (part) {
    return { season, episode: part.episode, part: { from: part.from, to: part.to } };
  }
  const packEnd = parsePack(source);
  if (packEnd !== null) {
    return { season, episode: packEnd, isPack: true };
  }
  return { season, episode: parseEpisodeSource(source, torrentParse).episode };
}

/** The split a feed title reveals, if any ("9 выпуск 1 часть" -> 9 is split). */
export function splitsFromFeedTitle(rawTitle: string): SeasonSplit[] {
  const { season, episode, part } = parseFeedEntrySeasonEpisode(rawTitle);
  if (season === null || episode === null || !part) {
    return [];
  }
  return [{ season, episode, parts: Math.max(2, part.to), separate: true }];
}
