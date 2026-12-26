import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import { hasTestDb, truncateAll } from '../testDb.js';
import { pool } from '../../../src/db/pool.js';
import {
  logActivity,
  listRecentActivity,
  listActivity,
  pruneActivity,
} from '../../../src/db/repositories/activityLogRepo.js';

describe.skipIf(!hasTestDb)('activityLogRepo', () => {
  beforeEach(async () => {
    await truncateAll();
  });

  afterAll(async () => {
    await pool.end();
  });

  it('logs and lists entries newest first', async () => {
    await logActivity('torbox', 'Suits — S01E01 processed and added to the library.');
    await logActivity('rutracker', 'Matched "Форс-мажоры 2 сезон" to Форс-мажоры.');

    const entries = await listRecentActivity();
    expect(entries).toHaveLength(2);
    // Second call is newer -- listed first.
    expect(entries[0]?.source).toBe('rutracker');
    expect(entries[0]?.message).toBe('Matched "Форс-мажоры 2 сезон" to Форс-мажоры.');
    expect(entries[1]?.source).toBe('torbox');
    expect(entries[0]?.at).toBeInstanceOf(Date);
  });

  it('clamps limit between 1 and 200', async () => {
    for (let i = 0; i < 5; i++) {
      await logActivity('torbox', `Entry ${i}`);
    }

    expect(await listRecentActivity(0)).toHaveLength(1);
    expect(await listRecentActivity(2)).toHaveLength(2);
    expect(await listRecentActivity(1000)).toHaveLength(5);
  });

  it('returns an empty list when nothing has been logged yet', async () => {
    expect(await listRecentActivity()).toEqual([]);
  });

  it('stores kind and data, defaulting old-style calls to a plain note', async () => {
    await logActivity('torbox', 'plain');
    await logActivity('ai', 'mapped', {
      kind: 'auto_mapped',
      data: { titleName: 'Suits', season: 1, episodes: [1, 2] },
    });
    const [mapped, plain] = await listRecentActivity();
    expect(mapped).toMatchObject({
      source: 'ai',
      kind: 'auto_mapped',
      data: { titleName: 'Suits', season: 1, episodes: [1, 2] },
    });
    expect(plain).toMatchObject({ kind: 'note', data: null });
  });

  it('filters by kind', async () => {
    await logActivity('ai', 'a', { kind: 'auto_mapped' });
    await logActivity('torbox', 'b', { kind: 'torrents_fetched' });
    await logActivity('human', 'c', { kind: 'rule_saved' });
    const only = await listActivity({ kinds: ['auto_mapped', 'rule_saved'] });
    expect(only.map((e) => e.message).sort()).toEqual(['a', 'c']);
    expect(await listActivity({})).toHaveLength(3);
  });

  it('prunes entries older than the retention window', async () => {
    await logActivity('torbox', 'old');
    await logActivity('torbox', 'new');
    await pool.query(
      `update activity_log set at = now() - interval '100 days' where message = 'old'`,
    );
    expect(await pruneActivity(90)).toBe(1);
    expect((await listRecentActivity()).map((e) => e.message)).toEqual(['new']);
  });
});
