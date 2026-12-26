import { describe, expect, it } from 'vitest';
import { proposeRule } from '../../src/resolve/proposeRule.js';
import type { TitleMatch } from '../../src/resolve/confidence.js';
import type { LlmExtraction } from '../../src/llm/opencodeZen.js';

const files = [
  { id: 1, rawPath: '09 выпуск 1 часть.mp4', isVideo: true },
  { id: 2, rawPath: '09 выпуск 2 часть.mp4', isVideo: true },
  { id: 3, rawPath: '10 выпуск.mp4', isVideo: true },
];
const llm: LlmExtraction = {
  title: 'Ставка на любовь',
  titleEn: null,
  year: 2026,
  season: 3,
  files: [
    { fileId: 1, episode: 9, part: 1 },
    { fileId: 2, episode: 9, part: 2 },
    { fileId: 3, episode: 10, part: null },
  ],
  confident: true,
  reasoning: 'ok',
};
const match = (episodeCount: number): TitleMatch => ({
  titleId: 't',
  nameRu: 'Ставка на любовь',
  nameEn: null,
  seasons: [
    {
      season: 3,
      episode_count: episodeCount,
      episodes: Array.from({ length: episodeCount }, (_, i) => ({
        episode: i + 1,
        air_date: null,
      })),
    },
  ],
});
const torrent = (name: string) => ({ hash: 'h', rawNameAtIngest: name });

describe('proposeRule with split episodes', () => {
  it('stores release numbers and parts', () => {
    const { proposal, tier } = proposeRule(torrent('Шоу 3 сезон'), files, match(13), llm);
    expect(tier).toBe('commit');
    expect(proposal.releaseNumbering).toBe(true);
    expect(proposal.exceptions).toEqual({
      '1': { season: 3, episode: 9, part: 1 },
      '2': { season: 3, episode: 9, part: 2 },
      '3': { season: 3, episode: 10 },
    });
  });

  it('checks the shifted number, not the stated one, against the provider', () => {
    // Release 10 lands on E11, which a 10-episode season doesn't have.
    expect(proposeRule(torrent('Шоу 3 сезон'), files, match(10), llm).tier).toBe('queue');
    expect(proposeRule(torrent('Шоу 3 сезон'), files, match(11), llm).tier).toBe('commit');
  });

  it('accepts a complete pack whose parts the provider lists once', () => {
    const name = 'Шоу 3 сезон 10 из 10 выпуск';
    expect(proposeRule(torrent(name), files, match(10), llm).tier).toBe('commit');
  });
});
