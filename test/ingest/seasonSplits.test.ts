import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { hasTestDb, truncateAll } from '../db/testDb.js';
import { pool } from '../../src/db/pool.js';
import {
  rebuildAllMappings,
  rebuildMappingsForRule,
  rebuildMappingsForTitle,
} from '../../src/ingest/materialize.js';
import { upsertRule } from '../../src/db/repositories/rulesRepo.js';
import {
  findMappingsForEpisode,
  listMappedEpisodeKeys,
} from '../../src/db/repositories/mappingsRepo.js';
import {
  listSplitsForTitle,
  recordLearnedSplit,
  replaceSeasonSplits,
} from '../../src/db/repositories/seasonSplitsRepo.js';
import type { Rule } from '../../src/resolve/types.js';

let titleId: string;

/** One single-episode torrent, ruled the way the feed's Download button does. */
async function addEpisodeTorrent(
  episode: number,
  suffix = '',
  overrides: Partial<Rule> = {},
  addedAt = '2026-01-01',
): Promise<Rule> {
  const name = `Ставка на любовь 3 сезон ${episode} выпуск${suffix} [2026, WEBRip]`;
  const hash = `h${episode}${suffix}`;
  await pool.query(
    `insert into torrents (hash, torbox_id, raw_name_at_ingest, last_seen, added_at) values ($1, 1, $2, now(), $3)`,
    [hash, name, addedAt],
  );
  await pool.query(
    `insert into files (torrent_hash, torbox_file_id, raw_path, size, is_video) values ($1, 1, 'video.mp4', 1, true)`,
    [hash],
  );
  return upsertRule({
    torrentHash: hash,
    titleId,
    season: 3,
    numbering: 'sequential',
    sort: 'natural',
    startEpisode: episode,
    absoluteOffset: null,
    exceptions: {},
    confidence: 1,
    source: 'auto',
    proposalReason: null,
    queueReason: null,
    torrentName: name,
    releaseNumbering: true,
    ...overrides,
  });
}

async function mapped(): Promise<Record<string, number>> {
  const result = await pool.query(
    `select f.torrent_hash as hash, m.episode from mappings m join files f on f.id = m.file_id`,
  );
  return Object.fromEntries(result.rows.map((r) => [r.hash, r.episode]));
}

describe.skipIf(!hasTestDb)('split episodes (real Postgres)', () => {
  beforeEach(async () => {
    await truncateAll();
    const title = await pool.query(
      `insert into titles (name_ru) values ('Ставка на любовь') returning id`,
    );
    titleId = title.rows[0].id;
  });
  afterAll(async () => {
    await pool.end();
  });

  it('renumbers an episode mapped before the split was known', async () => {
    const ten = await addEpisodeTorrent(10);
    await rebuildMappingsForRule(ten.id);
    expect(await mapped()).toEqual({ h10: 10 });

    const part2 = await addEpisodeTorrent(9, ' 2 часть');
    await rebuildMappingsForRule(part2.id);
    expect(await mapped()).toEqual({ h10: 11, 'h9 2 часть': 10 });
  });

  it('is independent of rule order in a full rebuild', async () => {
    await addEpisodeTorrent(12, ' 2 часть');
    await addEpisodeTorrent(12, ' 1 часть');
    await addEpisodeTorrent(11);
    await addEpisodeTorrent(9, ' 1 часть');
    expect(await rebuildAllMappings()).toMatchObject({ rulesProcessed: 4, rulesFailed: 0 });
    const expected = { 'h9 1 часть': 9, h11: 12, 'h12 1 часть': 13, 'h12 2 часть': 14 };
    expect(await mapped()).toEqual(expected);
    await rebuildAllMappings();
    expect(await mapped()).toEqual(expected);
  });

  it('leaves provider-numbered rules and pending proposals alone', async () => {
    await addEpisodeTorrent(9, ' 1 часть');
    await addEpisodeTorrent(11, '', { releaseNumbering: false, source: 'manual' });
    await addEpisodeTorrent(3, ' 1 часть', { confidence: 0.1 });
    await rebuildAllMappings();
    expect(await mapped()).toEqual({ 'h9 1 часть': 9, h11: 11 });
    expect((await listSplitsForTitle(titleId)).map((s) => s.episode)).toEqual([9]);
  });

  it('keeps a human correction through later ingests', async () => {
    await addEpisodeTorrent(9, ' 2 часть');
    await addEpisodeTorrent(10);
    await rebuildAllMappings();

    await replaceSeasonSplits(titleId, 3, [{ episode: 9, parts: 2, separate: false }]);
    await rebuildAllMappings();
    expect(await mapped()).toEqual({ 'h9 2 часть': 9, h10: 10 });

    await replaceSeasonSplits(titleId, 3, []);
    await rebuildMappingsForTitle(titleId);
    await rebuildAllMappings();
    expect(await listSplitsForTitle(titleId)).toMatchObject([{ episode: 9, parts: 1 }]);
    expect(await mapped()).toEqual({ 'h9 2 часть': 9, h10: 10 });
  });

  it('only reports a learned split as a change when it adds something', async () => {
    const split = { season: 3, episode: 9, parts: 2, separate: true };
    expect(await recordLearnedSplit(titleId, split)).toBe(true);
    expect(await recordLearnedSplit(titleId, split)).toBe(false);
    expect(await recordLearnedSplit(titleId, { ...split, separate: false })).toBe(true);
    expect(await recordLearnedSplit(titleId, split)).toBe(false);
    expect(await recordLearnedSplit(titleId, { ...split, parts: 3 })).toBe(true);
  });

  it('writes nothing on a second rebuild of a split season', async () => {
    await addEpisodeTorrent(9, ' 1 часть');
    await addEpisodeTorrent(9, ' 2 часть');
    await addEpisodeTorrent(10);
    await rebuildAllMappings();
    expect((await rebuildAllMappings()).rulesRewritten).toBe(0);
  });

  it('lets the newest torrent win a part without dropping the other part', async () => {
    await replaceSeasonSplits(titleId, 3, [{ episode: 9, parts: 2, separate: false }]);
    await addEpisodeTorrent(9, ' 1 часть');
    await addEpisodeTorrent(9, ' 2 часть', {}, '2026-01-02');
    await addEpisodeTorrent(9, ' 1 часть HD', {}, '2026-01-03');
    await rebuildAllMappings();
    expect(await mapped()).toEqual({ 'h9 2 часть': 9, 'h9 1 часть HD': 9 });

    // A newer torrent with the whole episode replaces both parts.
    await addEpisodeTorrent(9, '', {}, '2026-01-04');
    await rebuildAllMappings();
    expect(await mapped()).toEqual({ h9: 9 });
  });

  it('never shifts a number pinned per file', async () => {
    await addEpisodeTorrent(9, ' 1 часть');
    const ten = await addEpisodeTorrent(10);
    const file = await pool.query(`select id from files where torrent_hash = 'h10'`);
    await upsertRule({
      ...ten,
      exceptions: { [file.rows[0].id]: { season: 3, episode: 10, absolute: true } },
    });
    await rebuildAllMappings();
    expect(await mapped()).toEqual({ 'h9 1 часть': 9, h10: 10 });
  });

  it('orders parts that share an episode and tells them apart', async () => {
    await replaceSeasonSplits(titleId, 3, [{ episode: 9, parts: 2, separate: false }]);
    await addEpisodeTorrent(9, ' 2 часть');
    await rebuildAllMappings();
    expect(await listMappedEpisodeKeys([titleId])).toEqual(
      new Set([`${titleId}:3:9`, `${titleId}:3:9:2`]),
    );
    await addEpisodeTorrent(9, ' 1 часть');
    await rebuildAllMappings();
    expect((await findMappingsForEpisode(titleId, 3, 9)).map((m) => m.part)).toEqual([1, 2]);
  });
});
