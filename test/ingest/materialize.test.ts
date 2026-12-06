import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { hasTestDb, truncateAll } from '../db/testDb.js';
import { pool } from '../../src/db/pool.js';
import {
  rebuildAllMappings,
  rebuildMappingsForRule,
  type RebuildAllSummary,
} from '../../src/ingest/materialize.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const seedSql = readFileSync(
  path.join(__dirname, '../../scripts/seed/milestone-2-example.sql'),
  'utf-8',
);

async function mappingsFor(torrentHash: string) {
  const result = await pool.query(
    `select f.raw_path as "rawPath", m.season, m.episode
     from mappings m
     join files f on f.id = m.file_id
     where f.torrent_hash = $1
     order by m.episode`,
    [torrentHash],
  );
  return result.rows;
}

describe.skipIf(!hasTestDb)('overlapping rules: the latest torrent owns the episode', () => {
  let titleId: string;

  async function addTorrent(hash: string, addedAt: string, files: number, status = 'active') {
    await pool.query(
      `insert into torrents (hash, torbox_id, raw_name_at_ingest, added_at, status, last_seen)
       values ($1, $2, $1, $3, $4, now())`,
      [hash, Math.floor(Math.random() * 1e9), addedAt, status],
    );
    for (let i = 1; i <= files; i++) {
      await pool.query(
        `insert into files (torrent_hash, torbox_file_id, raw_path, size, is_video)
         values ($1, $2, $3, 100, true)`,
        [hash, i, `Show/${hash}-e${String(i).padStart(2, '0')}.mp4`],
      );
    }
    const rule = await pool.query(
      `insert into rules (torrent_hash, title_id, season, numbering, sort, start_episode, confidence, source)
       values ($1, $2, 1, 'sequential', 'natural', 1, 1.0, 'manual') returning id`,
      [hash, titleId],
    );
    return rule.rows[0].id as string;
  }

  async function owners(): Promise<Record<number, string>> {
    const r = await pool.query(
      `select m.episode, f.torrent_hash from mappings m join files f on f.id = m.file_id order by m.episode`,
    );
    return Object.fromEntries(r.rows.map((x) => [x.episode as number, x.torrent_hash as string]));
  }

  beforeAll(async () => {
    await truncateAll();
    const t = await pool.query(`insert into titles (name_ru) values ('Show') returning id`);
    titleId = t.rows[0].id as string;
  });
  afterAll(async () => {
    await truncateAll();
  });

  it('keeps the newest torrent per episode and lets the older one fill the rest', async () => {
    await addTorrent('old-full', '2025-01-01T00:00:00Z', 6);
    await addTorrent('new-part', '2025-03-01T00:00:00Z', 3);
    await rebuildAllMappings();
    expect(await owners()).toEqual({
      1: 'new-part',
      2: 'new-part',
      3: 'new-part',
      4: 'old-full',
      5: 'old-full',
      6: 'old-full',
    });
  });

  it('does not rewrite anything on the next run', async () => {
    const again = await rebuildAllMappings();
    expect(again.rulesRewritten).toBe(0);
  });

  it('a gone torrent never hides an active older one', async () => {
    await pool.query(`update torrents set status = 'gone' where hash = 'new-part'`);
    await rebuildAllMappings();
    expect(Object.values(await owners()).every((h) => h === 'old-full')).toBe(true);
  });

  it('saving a rule for a newer torrent takes the episodes over immediately', async () => {
    await pool.query(`update torrents set status = 'active' where hash = 'new-part'`);
    const newer = await addTorrent('newest', '2025-06-01T00:00:00Z', 2);
    const mine = await rebuildMappingsForRule(newer);
    expect(mine).toHaveLength(2);
    const o = await owners();
    expect(o[1]).toBe('newest');
    expect(o[2]).toBe('newest');
    expect(o[3]).toBe('new-part');
  });
});

// Exercises the literal Build Order Milestone 2 requirement (spec §6):
// hand-written SQL rules, materialised through the real DB layer end to
// end (not just the pure expandRule function in isolation).
describe.skipIf(!hasTestDb)('Milestone 2: hand-written SQL rules -> mappings', () => {
  let summary: RebuildAllSummary;

  beforeAll(async () => {
    await truncateAll();
    await pool.query(seedSql);
    summary = await rebuildAllMappings();
  });

  afterAll(async () => {
    await pool.end();
  });

  it('processes both hand-written rules with no failures', () => {
    expect(summary.rulesProcessed).toBe(2);
    expect(summary.rulesRewritten).toBe(2);
    expect(summary.rulesFailed).toBe(0);
  });

  it('materialises Сокровища императора season 3 as episodes 1-8, in order', async () => {
    const mappings = await mappingsFor('sokrovishcha-imperatora-s03-milestone2');
    expect(mappings).toEqual(
      Array.from({ length: 8 }, (_, i) => ({
        rawPath: `0${i + 1} выпуск.mp4`,
        season: 3,
        episode: i + 1,
      })),
    );
  });

  it('materialises Ставка на любовь season 2 as episodes 1-10, in natural (not lexical) order', async () => {
    const mappings = await mappingsFor('stavka-na-lyubov-s02-milestone2');
    expect(mappings).toHaveLength(10);
    expect(mappings.map((m: { episode: number }) => m.episode)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10,
    ]);
    // Natural sort: "10 выпуск.mp4" must land at episode 10, not right after
    // "1"-prefixed names the way a lexical sort would place it.
    expect(mappings[9]).toEqual({ rawPath: '10 выпуск.mp4', season: 2, episode: 10 });
  });

  // Declared last on purpose: these two touch the shared seeded state the
  // assertions above read (the second one deliberately corrupts a row and
  // relies on the reconcile to repair it).
  describe('reconciliation', () => {
    // The reconcile-don't-rewrite property: rebuildAllMappings runs over
    // every rule on every ingest tick, so a steady-state run must check
    // everything and write nothing. Without this test the old
    // delete-plus-reinsert-every-time can come back and nothing fails.
    it('rewrites nothing on a second run when no inputs changed', async () => {
      const before = await pool.query('select xmin, file_id from mappings order by file_id');

      const second = await rebuildAllMappings();
      expect(second.rulesProcessed).toBe(2);
      expect(second.rulesRewritten).toBe(0);
      expect(second.rulesFailed).toBe(0);

      // xmin is the inserting transaction id: unchanged means these are the
      // same physical rows, not identical-looking replacements.
      const after = await pool.query('select xmin, file_id from mappings order by file_id');
      expect(after.rows).toEqual(before.rows);
    });

    it('still repairs a rule whose stored mappings have drifted', async () => {
      await pool.query(
        `update mappings set episode = 99 where file_id = (select min(file_id) from mappings)`,
      );

      const repaired = await rebuildAllMappings();
      expect(repaired.rulesRewritten).toBe(1);
      expect(repaired.rulesFailed).toBe(0);

      const drifted = await pool.query(`select count(*) from mappings where episode = 99`);
      expect(Number(drifted.rows[0].count)).toBe(0);
    });
  });
});
