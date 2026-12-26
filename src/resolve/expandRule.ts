import { expandContinuous, expandManual, expandParsed, expandSequential } from './numbering.js';
import { parseEpisodeSource, parseTorrent } from '../extract/cascade.js';
import { normalise } from '../normalize/normalise.js';
import {
  detectFilePart,
  learnSplits,
  mergeSplits,
  toProviderEpisode,
  type ReleaseEntry,
  type SeasonSplit,
} from './splits.js';
import type { Mapping, Rule, RuleFile } from './types.js';

function expandByMode(rule: Rule, files: RuleFile[]): Mapping[] {
  switch (rule.numbering) {
    case 'sequential':
      return expandSequential(rule, files);
    case 'continuous':
      return expandContinuous(rule, files);
    case 'manual':
      return expandManual(rule, files);
    case 'parsed':
      return expandParsed(rule, files);
  }
}

/**
 * An LLM (or a human) sometimes numbers a split pack the provider's way
 * already -- "9 выпуск 2 часть" as episode 10. Such a rule must not be
 * shifted a second time. The tell is a file whose own name states a
 * different release number than the one it was given, with no explicit part.
 */
function isAlreadyShifted(rule: Rule, files: RuleFile[]): boolean {
  return files.some((file) => {
    const exception = rule.exceptions[String(file.id)];
    if (!exception || exception === 'ignore' || exception.absolute) return false;
    if (exception.part !== undefined) return false;
    const stated = detectFilePart(
      file.path,
      exception.season,
      rule.torrentName,
      files.length === 1,
    );
    return stated !== null && stated.episode !== exception.episode;
  });
}

/**
 * The rule's assignments in the release's own numbering, before splits are
 * applied. Pure, like expandRule; exported so splits can be learned from the
 * same reading of the files that the mappings come from.
 */
export function toReleaseEntries(rule: Rule, files: RuleFile[]): ReleaseEntry[] {
  const videoFiles = files.filter((f) => f.isVideo);
  const isOnlyVideo = videoFiles.length === 1;
  const releaseNumbered = rule.releaseNumbering === true && !isAlreadyShifted(rule, videoFiles);

  const entries: ReleaseEntry[] = [];
  const normalFiles: RuleFile[] = [];
  const partOf = (path: string, season: number, episode: number): number | null => {
    if (!releaseNumbered) return null;
    const stated = detectFilePart(path, season, rule.torrentName, isOnlyVideo);
    return stated?.episode === episode ? stated.from : null;
  };

  for (const file of videoFiles) {
    const exception = rule.exceptions[String(file.id)];
    if (exception === undefined) {
      normalFiles.push(file);
    } else if (exception !== 'ignore') {
      const shifts = releaseNumbered && !exception.absolute;
      entries.push({
        fileId: file.id,
        season: exception.season,
        episode: exception.episode,
        part: shifts
          ? (exception.part ?? partOf(file.path, exception.season, exception.episode))
          : null,
        offset: 0,
        absolute: !shifts,
      });
    }
    // 'ignore' produces no mapping, and is excluded from the position count
  }

  const modeMappings = expandByMode(rule, normalFiles);
  const pathById = new Map(normalFiles.map((f) => [f.id, f.path]));

  if (releaseNumbered && rule.numbering === 'sequential') {
    // Counts files, and a split episode is several files, so only the
    // starting point is a release number; the count from there already
    // matches the provider's. A torrent that IS one part ("9 выпуск 2
    // часть") says so in its name, and its files are then consecutive parts.
    const stated = rule.torrentName
      ? detectFilePart(rule.torrentName, rule.season, null, false)
      : null;
    const startPart = stated?.episode === rule.startEpisode ? stated.from : null;
    for (const m of modeMappings) {
      const index = m.episode - rule.startEpisode;
      entries.push({
        fileId: m.fileId,
        season: m.season,
        episode: rule.startEpisode,
        part: startPart === null ? null : startPart + index,
        offset: startPart === null ? index : 0,
        absolute: false,
      });
    }
  } else {
    const torrentParse =
      rule.numbering === 'parsed' && rule.torrentName ? parseTorrent(rule.torrentName) : null;
    for (const m of modeMappings) {
      const path = pathById.get(m.fileId) ?? '';
      // 'continuous' and the parser's positional fallback both count files,
      // which is provider numbering already.
      const source =
        isOnlyVideo && rule.torrentName ? rule.torrentName : path.replace(/.*[/\\]/, '');
      const absolute =
        !releaseNumbered ||
        torrentParse === null ||
        parseEpisodeSource(normalise(source), torrentParse).stage === 'positional';
      // "09.2 выпуск" parses as episode 2 on its own; the part-aware reading
      // of the same name is the better one.
      const stated = absolute
        ? null
        : detectFilePart(path, m.season, rule.torrentName, isOnlyVideo);
      entries.push({
        fileId: m.fileId,
        season: m.season,
        episode: stated?.episode ?? m.episode,
        part: stated?.from ?? null,
        offset: 0,
        absolute,
      });
    }
  }

  return entries;
}

/**
 * expandRule(rule, files, splits): Mapping[] -- pure, no I/O, no DB (spec
 * §5.3). That constraint is load-bearing, not just hygiene: it's what makes
 * this function exhaustively unit-testable (§7) and safe to bundle
 * client-side for the Labeller's live preview table (plan.md §4).
 *
 * Non-video files never produce a mapping. exceptions are resolved first,
 * per file, as an override -- a file listed there (including 'ignore')
 * never reaches its rule's numbering-mode logic, and doesn't consume a
 * position slot for the files that do (so removing a trailer doesn't shift
 * every episode after it).
 *
 * `splits` are the title's known split episodes. Splits visible in this
 * rule's own files count too, so a preview is right before anything is saved.
 */
export function expandRule(rule: Rule, files: RuleFile[], splits: SeasonSplit[] = []): Mapping[] {
  if (rule.titleId === null) {
    throw new Error(`rule ${rule.id} cannot be expanded: titleId is null`);
  }
  const titleId = rule.titleId;
  const entries = toReleaseEntries(rule, files);
  const known = mergeSplits(splits, learnSplits(entries, rule.torrentName));

  return entries
    .map((e): Mapping => {
      const episode = e.absolute
        ? e.episode
        : toProviderEpisode(e.season, e.episode, e.part, known) + e.offset;
      return {
        fileId: e.fileId,
        titleId,
        season: e.season,
        episode,
        ...(e.part === null ? {} : { part: e.part }),
        ruleId: rule.id,
      };
    })
    .sort((a, b) => a.fileId - b.fileId);
}
