import { NotFoundError } from '../db/errors.js';
import { listVideoFilesForTorrent } from '../db/repositories/filesRepo.js';
import { replaceMappingsForRule } from '../db/repositories/mappingsRepo.js';
import { logActivity } from '../db/repositories/activityLogRepo.js';
import { getProviderSeason } from '../db/repositories/providerSeasonsRepo.js';
import { getRuleById, listRules, listRulesForTitle } from '../db/repositories/rulesRepo.js';
import { listSplitsForTitle, recordLearnedSplit } from '../db/repositories/seasonSplitsRepo.js';
import { getTitleById } from '../db/repositories/titlesRepo.js';
import { logger } from '../logger.js';
import { expandRule, toReleaseEntries } from '../resolve/expandRule.js';
import { learnSplits, type SeasonSplit } from '../resolve/splits.js';
import { MEDIUM_SCORE_THRESHOLD } from '../resolve/confidence.js';
import type { Mapping, Rule, RuleFile } from '../resolve/types.js';

/** Same predicate GET /api/queue uses to decide a rule is still awaiting
 * human review -- an auto-proposed rule below the MEDIUM floor (whether
 * from a plain low score or a categorical gate, both of which proposeRule
 * persists below this floor) must stay inert until a human accepts it. */
function isPendingReview(rule: Rule): boolean {
  return rule.source === 'auto' && rule.confidence < MEDIUM_SCORE_THRESHOLD;
}

async function loadFiles(rule: Rule): Promise<RuleFile[]> {
  const files = await listVideoFilesForTorrent(rule.torrentHash);
  return files.map((f) => ({ id: f.id, path: f.rawPath, isVideo: f.isVideo }));
}

/**
 * Stores splits read off a release's own names. Returns true when that
 * taught us something new, meaning the title's other mappings are stale.
 */
export async function recordLearnedSplits(
  titleId: string,
  splits: SeasonSplit[],
): Promise<boolean> {
  let changed = false;
  for (const split of splits) {
    if (!(await recordLearnedSplit(titleId, split))) continue;
    changed = true;
    logger.info({ titleId, ...split }, 'learned a split episode');
    const title = await getTitleById(titleId);
    await logActivity(
      'torbox',
      `${title?.nameRu ?? 'Unknown show'} — season ${split.season}, release episode ${split.episode} ` +
        `comes in ${split.parts} parts; ` +
        (split.separate
          ? 'later episodes were renumbered to match. Edit this in the Library if it is wrong.'
          : 'both are kept under one episode.'),
    );
  }
  return changed;
}

async function learnFromRule(rule: Rule, files: RuleFile[]): Promise<boolean> {
  if (rule.titleId === null || !rule.releaseNumbering) {
    return false;
  }
  const entries = toReleaseEntries(rule, files);
  if (!entries.some((e) => e.part !== null)) {
    return false;
  }
  const provider = await getProviderSeason(rule.titleId, rule.season, 'tmdb');
  return recordLearnedSplits(
    rule.titleId,
    learnSplits(entries, rule.torrentName, provider?.episode_count ?? null),
  );
}

async function rebuildFor(rule: Rule, files: RuleFile[]): Promise<Mapping[]> {
  const splits = rule.titleId === null ? [] : await listSplitsForTitle(rule.titleId);
  const mappings = expandRule(rule, files, splits);
  await replaceMappingsForRule(rule.id, mappings);
  return mappings;
}

/** Re-derives every live rule of one title -- needed whenever its splits
 * change, since a split moves every later episode of the season. */
export async function rebuildMappingsForTitle(titleId: string): Promise<void> {
  for (const rule of await listRulesForTitle(titleId)) {
    if (isPendingReview(rule)) continue;
    try {
      await rebuildFor(rule, await loadFiles(rule));
    } catch (err) {
      logger.error({ err, ruleId: rule.id }, 'failed to rebuild mappings for rule');
    }
  }
}

/** Orchestration: DB read -> expandRule (pure) -> DB write. This is the only
 * place `mappings` ever gets written (§4: "materialised from rules; safe to
 * rebuild" -- never edited row-by-row). */
export async function rebuildMappingsForRule(ruleId: string): Promise<Mapping[]> {
  const rule = await getRuleById(ruleId);
  if (!rule) {
    throw new NotFoundError(`rule ${ruleId}`);
  }
  const files = await loadFiles(rule);
  const learned = await learnFromRule(rule, files);
  const mappings = await rebuildFor(rule, files);
  if (learned && rule.titleId !== null) {
    await rebuildMappingsForTitle(rule.titleId);
  }
  return mappings;
}

export interface RebuildAllSummary {
  rulesProcessed: number;
  rulesFailed: number;
}

/**
 * Rebuilds mappings for every existing rule that isn't still pending human
 * review: hand-inserted or Labeller-authored/edited rules (source:
 * 'manual', confidence 1.0), and auto-proposed rules that already cleared
 * the auto-commit floor. Rules the auto-proposal step (Milestone 5)
 * inserted but withheld -- either a plain low score or a categorical gate,
 * both persisted below the MEDIUM floor -- must stay inert (no mappings,
 * visible only in the Queue) until a human accepts them via `POST
 * /api/rules`, which sets source: 'manual' and confidence: 1.0. One rule
 * failing is logged and skipped rather than aborting the rest.
 */
export async function rebuildAllMappings(): Promise<RebuildAllSummary> {
  const rules = (await listRules()).filter((rule) => !isPendingReview(rule));
  let rulesProcessed = 0;
  let rulesFailed = 0;

  // Learn from every rule before expanding any: a split stated by one
  // torrent moves the episodes of the title's other torrents.
  const filesByRuleId = new Map<string, RuleFile[]>();
  for (const rule of rules) {
    try {
      const files = await loadFiles(rule);
      filesByRuleId.set(rule.id, files);
      await learnFromRule(rule, files);
    } catch (err) {
      logger.warn({ err, ruleId: rule.id }, 'failed to read split episodes from rule');
    }
  }

  for (const rule of rules) {
    try {
      await rebuildFor(rule, filesByRuleId.get(rule.id) ?? (await loadFiles(rule)));
      rulesProcessed++;
    } catch (err) {
      rulesFailed++;
      logger.error({ err, ruleId: rule.id }, 'failed to rebuild mappings for rule');
    }
  }

  return { rulesProcessed, rulesFailed };
}
