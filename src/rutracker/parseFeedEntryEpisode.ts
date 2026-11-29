import { parseTorrent, parseEpisodeSource } from '../extract/cascade.js';
import { normalise } from '../normalize/normalise.js';

export interface FeedEntrySeasonEpisode {
  season: number | null;
  episode: number | null;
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
  const parsed = parseEpisodeSource(source, torrentParse);
  return { season: torrentParse.season, episode: parsed.episode };
}

// A range written next to an episode word, in either order: "1-6 серии",
// "Серии: 3-14 из 14". Deliberately requires the word so "Сезон 1-5," and
// bracketed year/quality tags can never be read as episodes.
const EPISODE_RANGE_PATTERNS = [
  /(\d{1,3})\s*[-–—]\s*(\d{1,3})\s*(?:сери|выпуск|эпизод)/i,
  /(?:сери|выпуск|эпизод)[а-я]*\s*:?\s*(\d{1,3})\s*[-–—]\s*(\d{1,3})/i,
];

/**
 * The first episode a feed entry's torrent contains, for seeding a
 * `sequential` rule (expandSequential numbers the torrent's files upward
 * from startEpisode). That is NOT what parseFeedEntrySeasonEpisode returns
 * for a pack: it reports the *last* number in "1-6 серии" (6), which is the
 * right answer for "what is the newest episode in this release" but made a
 * pre-mapped 6-file pack come out as E06-E11. Returns null when the title
 * has no explicit range, so the caller keeps using the single-episode value.
 */
export function parseFeedEntryRangeStart(rawTitle: string): number | null {
  const withoutTags = rawTitle.replace(/\[[^\]]*\]/g, ' ');
  for (const pattern of EPISODE_RANGE_PATTERNS) {
    const match = pattern.exec(withoutTags);
    if (match?.[1] && match[2]) {
      const start = parseInt(match[1], 10);
      const end = parseInt(match[2], 10);
      if (start >= 1 && start <= end) {
        return start;
      }
    }
  }
  return null;
}
