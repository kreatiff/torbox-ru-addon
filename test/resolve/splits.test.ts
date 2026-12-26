import { describe, expect, it } from 'vitest';
import { expandRule } from '../../src/resolve/expandRule.js';
import { learnSplits, toProviderEpisode, type SeasonSplit } from '../../src/resolve/splits.js';
import type { Rule, RuleFile } from '../../src/resolve/types.js';

// Real case: "Ставка на любовь" season 3, where TMDB numbers each part.
const SPLITS: SeasonSplit[] = [
  { season: 3, episode: 9, parts: 2, separate: true },
  { season: 3, episode: 12, parts: 2, separate: true },
];

function rule(overrides: Partial<Rule> = {}): Rule {
  return {
    id: 'r',
    torrentHash: 'h',
    titleId: 't',
    season: 3,
    numbering: 'manual',
    sort: 'natural',
    startEpisode: 1,
    absoluteOffset: null,
    exceptions: {},
    confidence: 1,
    source: 'auto',
    proposalReason: null,
    torrentName: null,
    releaseNumbering: true,
    ...overrides,
  };
}
const files = (...paths: string[]): RuleFile[] =>
  paths.map((path, i) => ({ id: i + 1, path, isVideo: true }));
const episodes = (r: Rule, f: RuleFile[], s?: SeasonSplit[]) =>
  expandRule(r, f, s).map((m) => m.episode);

describe('toProviderEpisode', () => {
  it.each([
    [8, null, 8],
    [9, 1, 9],
    [9, 2, 10],
    [10, null, 11],
    [11, null, 12],
    [12, 1, 13],
    [12, 2, 14],
  ])('release %s part %s -> E%s', (episode, part, expected) => {
    expect(toProviderEpisode(3, episode, part, SPLITS)).toBe(expected);
  });

  it('leaves other seasons alone', () => {
    expect(toProviderEpisode(2, 10, null, SPLITS)).toBe(10);
  });

  it('keeps parts together and shifts nothing when the provider lists them once', () => {
    const shared = SPLITS.map((s) => ({ ...s, separate: false }));
    expect(toProviderEpisode(3, 9, 2, shared)).toBe(9);
    expect(toProviderEpisode(3, 10, null, shared)).toBe(10);
  });

  it('treats a one-part override as "not split"', () => {
    const off = [{ season: 3, episode: 9, parts: 1, separate: true }];
    expect(toProviderEpisode(3, 9, 2, off)).toBe(9);
    expect(toProviderEpisode(3, 10, null, off)).toBe(10);
  });
});

describe('expandRule with split episodes', () => {
  const PACK = files(
    'd/08 выпуск.mp4',
    'd/09 выпуск 1 часть.mp4',
    'd/09 выпуск 2 часть.mp4',
    'd/10 выпуск.mp4',
    'd/11 выпуск.mp4',
    'd/12 выпуск 1 часть.mp4',
    'd/12 выпуск 2 часть.mp4',
  );
  const PACK_EPISODES = [8, 9, 10, 11, 12, 13, 14];
  const manual = (eps: number[]) =>
    Object.fromEntries(eps.map((episode, i) => [String(i + 1), { season: 3, episode }]));

  it('maps a parsed pack from its own names, with no stored splits', () => {
    const r = rule({ numbering: 'parsed', torrentName: 'Ставка на любовь 3 сезон' });
    const result = expandRule(r, PACK);
    expect(result.map((m) => m.episode)).toEqual(PACK_EPISODES);
    expect(result.map((m) => m.part)).toEqual([undefined, 1, 2, undefined, undefined, 1, 2]);
  });

  it('reads parts written as 09.1 / 09.2', () => {
    const r = rule({ numbering: 'parsed', torrentName: 'Ставка на любовь 3 сезон' });
    expect(episodes(r, files('09.1 выпуск.mp4', '09.2 выпуск.mp4', '10 выпуск.mp4'))).toEqual([
      9, 10, 11,
    ]);
  });

  it('maps per-file release numbers, taking the part from the file name', () => {
    expect(episodes(rule({ exceptions: manual([8, 9, 9, 10, 11, 12, 12]) }), PACK)).toEqual(
      PACK_EPISODES,
    );
  });

  it('does not shift a pack that was already numbered the provider way', () => {
    expect(episodes(rule({ exceptions: manual(PACK_EPISODES) }), PACK, SPLITS)).toEqual(
      PACK_EPISODES,
    );
  });

  it('shifts a lone later episode only through stored splits', () => {
    const r = rule({
      numbering: 'sequential',
      startEpisode: 10,
      torrentName: 'Ставка на любовь 3 сезон 10 выпуск [2026]',
    });
    expect(episodes(r, files('video.mp4'))).toEqual([10]);
    expect(episodes(r, files('video.mp4'), SPLITS)).toEqual([11]);
  });

  it('places a single-part torrent by its title', () => {
    const r = rule({
      numbering: 'sequential',
      startEpisode: 9,
      torrentName: 'Ставка на любовь 3 сезон 9 выпуск 2 часть [2026, WEBRip]',
    });
    expect(expandRule(r, files('video.mp4'))).toMatchObject([{ episode: 10, part: 2 }]);
  });

  it('counts a sequential pack from its start without shifting twice', () => {
    expect(episodes(rule({ numbering: 'sequential', startEpisode: 8 }), PACK, SPLITS)).toEqual(
      PACK_EPISODES,
    );
  });

  it('leaves provider-numbered rules untouched', () => {
    const r = rule({
      releaseNumbering: false,
      exceptions: { '1': { season: 3, episode: 10 } },
    });
    expect(expandRule(r, files('09 выпуск 2 часть.mp4'), SPLITS)).toEqual([
      { fileId: 1, titleId: 't', season: 3, episode: 10, ruleId: 'r' },
    ]);
  });

  it('honours an explicit part over the file name', () => {
    const r = rule({ exceptions: { '1': { season: 3, episode: 9, part: 2 } } });
    expect(episodes(r, files('whatever.mp4'), SPLITS)).toEqual([10]);
  });
});

describe('learnSplits', () => {
  const entry = (episode: number, part: number | null) => ({
    fileId: episode * 10 + (part ?? 0),
    season: 3,
    episode,
    part,
    offset: 0,
    absolute: false,
  });
  const complete = [entry(9, 1), entry(9, 2), entry(12, null)];

  it('infers a second part from part 1 alone', () => {
    expect(learnSplits([entry(9, 1)], null)).toEqual([
      { season: 3, episode: 9, parts: 2, separate: true },
    ]);
  });

  it('ignores an implausibly high part, but honours one a human entered', () => {
    expect(learnSplits([entry(9, 4)], null)[0]?.parts).toBe(4);
    expect(learnSplits([entry(9, 5)], null)).toEqual([]);
    expect(toProviderEpisode(3, 9, 5, [])).toBe(9);
    const manual = [{ season: 3, episode: 9, parts: 6, separate: true }];
    expect(toProviderEpisode(3, 9, 5, manual)).toBe(13);
    expect(toProviderEpisode(3, 10, null, manual)).toBe(15);
  });

  it('shares one episode when a complete pack leaves the provider no room for parts', () => {
    expect(learnSplits(complete, 'Шоу 12 из 12', 12)[0]?.separate).toBe(false);
    expect(learnSplits(complete, 'Шоу 12 из 12', 13)[0]?.separate).toBe(true);
    expect(learnSplits(complete, 'Шоу 12 из 14', 12)[0]?.separate).toBe(true);
    expect(learnSplits(complete, 'Шоу 12 из 12', null)[0]?.separate).toBe(true);
  });
});
