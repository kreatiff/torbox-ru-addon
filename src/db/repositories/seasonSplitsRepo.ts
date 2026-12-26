import type { PoolClient } from 'pg';
import { pool, withTransaction } from '../pool.js';
import { seasonSplitRowSchema, type SeasonSplitRow } from '../schema.types.js';
import type { SeasonSplit } from '../../resolve/splits.js';

function toSplit(row: SeasonSplitRow): SeasonSplit {
  return { season: row.season, episode: row.episode, parts: row.parts, separate: row.separate };
}

export async function listSplitsForTitle(titleId: string): Promise<SeasonSplit[]> {
  return (await listSplitsForTitles([titleId])).get(titleId) ?? [];
}

export async function listSplitsForTitles(titleIds: string[]): Promise<Map<string, SeasonSplit[]>> {
  const byTitle = new Map<string, SeasonSplit[]>();
  if (titleIds.length === 0) {
    return byTitle;
  }
  const result = await pool.query(
    'select * from season_splits where title_id = any($1) order by season, episode',
    [titleIds],
  );
  for (const raw of result.rows) {
    const row = seasonSplitRowSchema.parse(raw);
    byTitle.set(row.title_id, [...(byTitle.get(row.title_id) ?? []), toSplit(row)]);
  }
  return byTitle;
}

/**
 * Records a split read off a release name. Never touches a manual row, and
 * only ever adds information to an automatic one: more parts than known, or
 * evidence that the provider lists the parts once. Returns whether anything
 * changed, i.e. whether the title's other mappings need rebuilding.
 */
export async function recordLearnedSplit(titleId: string, split: SeasonSplit): Promise<boolean> {
  const result = await pool.query(
    `insert into season_splits as s (title_id, season, episode, parts, separate, source)
     values ($1, $2, $3, $4, $5, 'auto')
     on conflict (title_id, season, episode) do update set
       parts = greatest(s.parts, excluded.parts),
       separate = s.separate and excluded.separate
     where s.source = 'auto'
       and (s.parts < excluded.parts or (s.separate and not excluded.separate))
     returning s.episode`,
    [titleId, split.season, split.episode, split.parts, split.separate],
  );
  return result.rows.length > 0;
}

/**
 * Replaces one season's splits with a human-edited list. An automatic split
 * the human removed is kept as a manual one-part row rather than deleted:
 * otherwise the next ingest would just learn it again from the same name.
 */
export async function replaceSeasonSplits(
  titleId: string,
  season: number,
  splits: Omit<SeasonSplit, 'season'>[],
): Promise<void> {
  await withTransaction(async (client: PoolClient) => {
    await client.query(
      `update season_splits set parts = 1, source = 'manual'
       where title_id = $1 and season = $2 and not (episode = any($3::int[]))`,
      [titleId, season, splits.map((s) => s.episode)],
    );
    for (const s of splits) {
      await client.query(
        `insert into season_splits (title_id, season, episode, parts, separate, source)
         values ($1, $2, $3, $4, $5, 'manual')
         on conflict (title_id, season, episode) do update set
           parts = excluded.parts, separate = excluded.separate, source = 'manual'`,
        [titleId, season, s.episode, s.parts, s.separate],
      );
    }
  });
}
