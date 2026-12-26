import { normalise } from '../normalize/normalise.js';
import { maskTokens } from './maskTokens.js';
import { episodeWords } from './vocabulary.js';

/** A release that covers only some parts of an episode ("9 выпуск 2 часть").
 * `to` differs from `from` only when one release holds several parts at once
 * ("9 выпуск 1-2 часть"). */
export interface EpisodePart {
  episode: number;
  from: number;
  to: number;
}

// Real releases split an episode in two, occasionally three. The cap keeps a
// stray number (a year fragment, a file size) from being read as a part.
const MAX_PART = 9;

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const partWord = normalise('часть');
// Longest first, so "часть"/"части" win over the bare "ч" abbreviation.
const partWords = [partWord, normalise('части'), 'part', 'pt', normalise('ч')]
  .map(escapeRegex)
  .join('|');
// "часть" is in the episode vocabulary (a two-part film numbers itself that
// way), but here it is the thing being separated FROM the episode number.
const pureEpisodeWords = episodeWords
  .filter((w) => w !== partWord)
  .map(escapeRegex)
  .join('|');

const SEP = '[\\s._,:()\\[\\]-]*';
const NUMBER = '(\\d{1,3})';
const PART_NUMBER = '(\\d)(?:\\s*[-+&]\\s*(\\d))?(?!\\d)';
// "часть 2" or "2 часть", directly after the episode marker.
const PART = `${SEP}(?:(?:${partWords})[\\s._]*${PART_NUMBER}|${PART_NUMBER}\\s*[-.]?(?:я|ая)?\\s*(?:${partWords})(?![a-zа-я]))`;

const PATTERNS = [
  // "9 выпуск 2 часть", "09.выпуск (часть 2)"
  new RegExp(`(?<!\\d)${NUMBER}\\s*[-._]?\\s*(?:${pureEpisodeWords})${PART}`, 'i'),
  // "выпуск 9 часть 2", "серия 9. 2 часть"
  new RegExp(`(?:${pureEpisodeWords})\\s*[-._]?\\s*${NUMBER}(?!\\d)${PART}`, 'i'),
  // "s02e09.part2"
  new RegExp(`s\\d{1,2}[\\s._-]*e${NUMBER}(?!\\d)${PART}`, 'i'),
  // "09 часть 2.mp4" -- no episode word, so only at the very start, and only
  // word-first: "09 2 часть" would be guesswork.
  new RegExp(`^\\s*${NUMBER}[\\s._,()-]+(?:${partWords})[\\s._]*${PART_NUMBER}`, 'i'),
];

// "09.1 выпуск" / "9-2 выпуск" / "09 выпуск.2". The dotted form is ambiguous
// with "season.episode" and the dashed one with a range, hence the guards in
// parseEpisodePart.
const COMPACT_BEFORE = new RegExp(
  `(?<![\\d.-])${NUMBER}[.-](\\d)\\s*(?:${pureEpisodeWords})`,
  'i',
);
const COMPACT_AFTER = new RegExp(
  `(?<!\\d)${NUMBER}\\s*(?:${pureEpisodeWords})\\.(\\d)(?=\\.(?:__QUALITY__|[a-z0-9]{2,4})$|\\s*$)`,
  'i',
);

function toPart(
  episodeRaw: string | undefined,
  fromRaw: string | undefined,
  toRaw: string | undefined,
): EpisodePart | null {
  if (episodeRaw === undefined || fromRaw === undefined) {
    return null;
  }
  const episode = parseInt(episodeRaw, 10);
  const from = parseInt(fromRaw, 10);
  const to = toRaw === undefined ? from : parseInt(toRaw, 10);
  if (episode < 1 || from < 1 || to < from || to > MAX_PART) {
    return null;
  }
  return { episode, from, to };
}

/**
 * Finds "episode N, part M" in one file name or torrent title. Returns null
 * unless BOTH numbers are stated: "Фильм часть 2" is episode 2 of something,
 * not part 2 of an unknown episode.
 *
 * `season` (when known) disambiguates "3.2 выпуск", which is season 3
 * episode 2 on a season-3 torrent and episode 3 part 2 otherwise.
 */
export function parseEpisodePart(raw: string, season: number | null = null): EpisodePart | null {
  // maskTokens hides SxxExx, which is one of the markers needed here, so
  // only use it to blank out the noise when that marker is absent.
  const source = normalise(raw);
  const { masked, seasonEpisode } = maskTokens(source);
  const text = seasonEpisode ? source : masked;

  for (const pattern of PATTERNS) {
    const m = pattern.exec(text);
    if (!m) continue;
    const part = toPart(m[1], m[2] ?? m[4], m[2] !== undefined ? m[3] : m[5]);
    if (part) return part;
  }

  const compact = COMPACT_BEFORE.exec(text) ?? COMPACT_AFTER.exec(text);
  const part = compact ? toPart(compact[1], compact[2], undefined) : null;
  // Part >= episode reads as a range ("1-9 выпуск") or season.episode.
  if (part && part.from < part.episode && part.from <= 4 && part.episode !== season) {
    return part;
  }
  return null;
}
