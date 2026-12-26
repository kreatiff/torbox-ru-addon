import type { PoolClient } from 'pg';
import { pool, withTransaction } from '../pool.js';
import { mappingRowSchema, type MappingRow } from '../schema.types.js';
import type { Mapping } from '../../resolve/types.js';

function toMapping(row: MappingRow): Mapping {
  if (row.title_id === null || row.rule_id === null) {
    throw new Error(`mapping for file ${row.file_id} has no title_id/rule_id`);
  }
  return {
    fileId: row.file_id,
    titleId: row.title_id,
    season: row.season,
    episode: row.episode,
    ...(row.part === null ? {} : { part: row.part }),
    ruleId: row.rule_id,
  };
}

/**
 * Deletes every existing mapping for this rule, then bulk-inserts the given
 * set, in one transaction. §4 calls mappings "materialised from rules; safe
 * to rebuild" -- this is that rebuild, and it's the only way mappings ever
 * get written (never edited row-by-row).
 */
export async function replaceMappingsForRule(ruleId: string, mappings: Mapping[]): Promise<void> {
  await withTransaction(async (client: PoolClient) => {
    await client.query('delete from mappings where rule_id = $1', [ruleId]);
    if (mappings.length === 0) {
      return;
    }
    await client.query(
      `insert into mappings (file_id, title_id, season, episode, rule_id, part)
       select * from unnest($1::bigint[], $2::uuid[], $3::int[], $4::int[], $5::uuid[], $6::int[])`,
      [
        mappings.map((m) => m.fileId),
        mappings.map((m) => m.titleId),
        mappings.map((m) => m.season),
        mappings.map((m) => m.episode),
        mappings.map((m) => m.ruleId),
        mappings.map((m) => m.part ?? null),
      ],
    );
  });
}

export async function listMappingsForRule(ruleId: string): Promise<Mapping[]> {
  const result = await pool.query('select * from mappings where rule_id = $1 order by file_id', [
    ruleId,
  ]);
  return result.rows.map((row) => toMapping(mappingRowSchema.parse(row)));
}

/**
 * Powers the addon's stream route (Milestone 3): every file currently
 * mapped to a given (title, season, episode), via the index created
 * alongside this table. Across different rules the latest torrent owns an
 * episode (see reconcileGroup in ingest/materialize.ts), so more than one row
 * now only happens when a single rule maps several files to it.
 */
export async function findMappingsForEpisode(
  titleId: string,
  season: number,
  episode: number,
): Promise<Mapping[]> {
  const result = await pool.query(
    'select * from mappings where title_id = $1 and season = $2 and episode = $3 order by part nulls first, file_id',
    [titleId, season, episode],
  );
  return result.rows.map((row) => toMapping(mappingRowSchema.parse(row)));
}

/**
 * Every (title, season, episode) combination already mapped, for the given
 * titles -- backs the Feed tab's "already in library" check. One query for
 * an entire page of feed entries rather than one per row: the caller
 * intersects this set against each entry's own (titleId, season, episode)
 * key (`${titleId}:${season}:${episode}`) computed from its raw title.
 * Each episode also gets a second key saying what is held: `...:<part>` for
 * one part of a split episode, `...:whole` otherwise -- so holding part 1
 * doesn't make part 2 look owned when both share an episode.
 */
export async function listMappedEpisodeKeys(titleIds: string[]): Promise<Set<string>> {
  if (titleIds.length === 0) {
    return new Set();
  }
  const result = await pool.query(
    'select distinct title_id, season, episode, part from mappings where title_id = any($1)',
    [titleIds],
  );
  return new Set(
    result.rows.flatMap((row) => {
      const key = `${row.title_id}:${row.season}:${row.episode}`;
      return [key, `${key}:${row.part ?? 'whole'}`];
    }),
  );
}

/**
 * Every (season, episode) mapped for a single title, deduped and ordered --
 * powers the addon's `meta` route's `videos[]` list (issue #20). Deliberately
 * not reusing listMappedEpisodeKeys: that one builds a cross-title Set for
 * the Feed tab's membership check, not an ordered per-title list. Served by
 * the (title_id, season, episode) index already on this table.
 */
export async function listMappedEpisodesForTitle(
  titleId: string,
): Promise<{ season: number; episode: number }[]> {
  const result = await pool.query(
    'select distinct season, episode from mappings where title_id = $1 order by season, episode',
    [titleId],
  );
  return result.rows.map((row) => ({
    season: Number(row.season),
    episode: Number(row.episode),
  }));
}
