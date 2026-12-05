import { describe, it, expect } from 'vitest';
import { naturalCompare } from '../../src/extract/naturalSort.js';

describe('naturalCompare', () => {
  it('orders digit runs numerically', () => {
    expect(['e10', 'e2', 'e1'].sort(naturalCompare)).toEqual(['e1', 'e2', 'e10']);
  });

  it('ignores case when ordering, so one uppercase name does not jump the queue (real torrent)', () => {
    const names = [
      'Ставка на любовь/Season 3/Ставка на любовь - S03E08.mp4',
      'Ставка на любовь/Season 3/Ставка на любовь - s03e01.mp4',
      'Ставка на любовь/Season 3/Ставка на любовь - s03e02.mp4',
      'Ставка на любовь/Season 3/Ставка на любовь - s03e07-.mp4',
      'Ставка на любовь/Season 3/Ставка на любовь - s03e03.mp4',
    ];
    expect([...names].sort(naturalCompare).map((n) => /e(\d+)/i.exec(n)?.[1])).toEqual([
      '01',
      '02',
      '03',
      '07',
      '08',
    ]);
  });

  it('is deterministic for names that differ only in case', () => {
    expect(naturalCompare('a.mp4', 'A.mp4')).not.toBe(0);
    expect(naturalCompare('a.mp4', 'A.mp4')).toBe(-naturalCompare('A.mp4', 'a.mp4'));
    expect(naturalCompare('a.mp4', 'a.mp4')).toBe(0);
  });
});
