import { NotFoundError } from '../db/errors.js';
import { listVideoFilesForTorrent } from '../db/repositories/filesRepo.js';
import { listMappingsForRule, replaceMappingsForRule } from '../db/repositories/mappingsRepo.js';
import { getRuleById, listRules } from '../db/repositories/rulesRepo.js';
import { listTorrentRecency } from '../db/repositories/torrentsRepo.js';
import { logger } from '../logger.js';
import { expandRule } from '../resolve/expandRule.js';
import { MEDIUM_SCORE_THRESHOLD } from '../resolve/confidence.js';
import type { Mapping, Rule, RuleFile } from '../resolve/types.js';

/** Same predicate GET /api/queue uses to decide a rule is still awaiting
 * human review -- an auto-proposed rule below the MEDIUM floor (whether
 * from a plain low score or a categorical gate, both of which proposeRule
 * persists below this floor) must stay inert until a human accepts it. */
function isPendingReview(rule: Rule): boolean {
  return rule.source === 'auto' && rule.confidence < MEDIUM_SCORE_THRESHOLD;
}

/**
 * Both sides are ordered by file_id -- expandRule sorts its result that way,
 * listMappingsForRule selects `order by file_id` -- so a positional compare
 * is enough and neither side needs re-sorting here. That shared ordering is
 * load-bearing: break it in either place and this degrades to "always
 * different", which is merely the old behaviour, not a correctness bug.
 */
function sameMappings(desired: Mapping[], current: Mapping[]): boolean {
  if (desired.length !== current.length) {
    return false;
  }
  return desired.every((mapping, index) => {
    const stored = current[index];
    return (
      stored !== undefined &&
      mapping.fileId === stored.fileId &&
      mapping.titleId === stored.titleId &&
      mapping.season === stored.season &&
      mapping.episode === stored.episode &&
      mapping.ruleId === stored.ruleId
    );
  });
}

/**
 * Reconcile every rule of one title together, because "which torrent owns an
 * episode" is a question about the group, not about one rule.
 *
 * Latest wins: when several rules produce a mapping for the same (season,
 * episode), only the rule whose torrent is newest keeps it. Active torrents
 * outrank gone ones, so a deleted torrent never hides a working older one,
 * and equal ages fall back to rule creation order (listRules order, later
 * wins). The decision is per episode, so an older complete-season torrent
 * still supplies every episode a newer partial one does not cover. Mappings
 * from the same rule are never touched; two files of one rule landing on an
 * episode is that rule's own business.
 *
 * It is applied here, to the desired set, rather than as a delete after the
 * fact: rebuildFor compares desired with stored to avoid rewriting every
 * tick, and a post-hoc delete would make that comparison fail forever.
 *
 * The write check-then-write rationale from before still holds: rebuildAll
 * runs over everything every tick, and in the steady state writes nothing.
 */
async function reconcileGroup(rules: Rule[]): Promise<{
  mappingsByRule: Map<string, Mapping[]>;
  rewritten: number;
  failed: number;
}> {
  const expanded = new Map<string, Mapping[]>();
  let failed = 0;
  for (const rule of rules) {
    try {
      const files = await listVideoFilesForTorrent(rule.torrentHash);
      const ruleFiles: RuleFile[] = files.map((f) => ({
        id: f.id,
        path: f.rawPath,
        isVideo: f.isVideo,
      }));
      expanded.set(rule.id, expandRule(rule, ruleFiles));
    } catch (err) {
      failed++;
      logger.error({ err, ruleId: rule.id }, 'failed to rebuild mappings for rule');
    }
  }

  const recency = await listTorrentRecency([...new Set(rules.map((r) => r.torrentHash))]);
  const order = new Map(rules.map((r, i) => [r.id, i]));
  const beats = (a: Rule, b: Rule): boolean => {
    const ra = recency.get(a.torrentHash);
    const rb = recency.get(b.torrentHash);
    const activeA = ra?.active ?? false;
    const activeB = rb?.active ?? false;
    if (activeA !== activeB) return activeA;
    const ta = ra?.addedMs ?? 0;
    const tb = rb?.addedMs ?? 0;
    if (ta !== tb) return ta > tb;
    return (order.get(a.id) ?? 0) > (order.get(b.id) ?? 0);
  };

  const rulesById = new Map(rules.map((r) => [r.id, r]));
  const winner = new Map<string, Rule>();
  for (const [ruleId, mappings] of expanded) {
    const rule = rulesById.get(ruleId) as Rule;
    for (const m of mappings) {
      const key = `${m.season}:${m.episode}`;
      const current = winner.get(key);
      if (!current || beats(rule, current)) winner.set(key, rule);
    }
  }

  const mappingsByRule = new Map<string, Mapping[]>();
  let rewritten = 0;
  for (const [ruleId, mappings] of expanded) {
    const desired = mappings.filter((m) => winner.get(`${m.season}:${m.episode}`)?.id === ruleId);
    mappingsByRule.set(ruleId, desired);
    const current = await listMappingsForRule(ruleId);
    if (!sameMappings(desired, current)) {
      await replaceMappingsForRule(ruleId, desired);
      rewritten++;
    }
  }
  return { mappingsByRule, rewritten, failed };
}

/** Rules of one title that take part in reconciliation: everything except
 * rules still pending human review, plus `include` (the rule just saved,
 * which the callers have already committed). */
function groupFor(all: Rule[], titleId: string | null, include?: Rule): Rule[] {
  return all.filter((r) => r.titleId === titleId && (r.id === include?.id || !isPendingReview(r)));
}

/** Orchestration: DB read -> expandRule (pure) -> DB write. This is the only
 * place `mappings` ever gets written (§4: "materialised from rules; safe to
 * rebuild" -- never edited row-by-row). Returns what the rule ends up with
 * after overlaps with the title's other rules are resolved, which can be
 * fewer mappings than it expands to. */
export async function rebuildMappingsForRule(ruleId: string): Promise<Mapping[]> {
  const rule = await getRuleById(ruleId);
  if (!rule) {
    throw new NotFoundError(`rule ${ruleId}`);
  }
  const group = groupFor(await listRules(), rule.titleId, rule);
  const { mappingsByRule } = await reconcileGroup(group);
  return mappingsByRule.get(rule.id) ?? [];
}

export interface RebuildAllSummary {
  /** Rules reconciled without error -- checked, whether or not they changed. */
  rulesProcessed: number;
  /** The subset of those whose mappings actually had to be written. Steady
   * state is 0; anything else means real work happened this run. */
  rulesRewritten: number;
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
  const rules = (await listRules()).filter((r) => !isPendingReview(r));
  const byTitle = new Map<string | null, Rule[]>();
  for (const rule of rules) {
    byTitle.set(rule.titleId, [...(byTitle.get(rule.titleId) ?? []), rule]);
  }

  let rulesProcessed = 0;
  let rulesRewritten = 0;
  let rulesFailed = 0;
  for (const [titleId, group] of byTitle) {
    try {
      const { mappingsByRule, rewritten, failed } = await reconcileGroup(
        groupFor(group, titleId, undefined),
      );
      rulesProcessed += mappingsByRule.size;
      rulesRewritten += rewritten;
      rulesFailed += failed;
    } catch (err) {
      rulesFailed += group.length;
      logger.error({ err, titleId }, 'failed to reconcile mappings for title');
    }
  }

  return { rulesProcessed, rulesRewritten, rulesFailed };
}
