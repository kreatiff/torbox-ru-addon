import { describe, it, expect } from 'vitest';
import {
  parseFeedEntrySeasonEpisode,
  parseFeedEntryRangeStart,
} from '../../src/rutracker/parseFeedEntryEpisode.js';

describe('parseFeedEntrySeasonEpisode', () => {
  it('extracts season and episode from "N сезон: M выпуск" (real feed data)', () => {
    expect(
      parseFeedEntrySeasonEpisode(
        'Большой куш. Бангкок 2 сезон: 5 выпуск. Выпуск от 02.08.2026. [2026, ТВ-шоу, реалити-шоу, HDTV 1080p] [6.37 GB]',
      ),
    ).toEqual({ season: 2, episode: 5 });
  });

  it('extracts the present count from an "N выпуск из M" phrase (real feed data)', () => {
    expect(
      parseFeedEntrySeasonEpisode(
        'Погоня 2 сезон: 3 выпуск из 9. Выпуск от 02.08.2026. [2026, ТВ-шоу, реалити-шоу, спорт, HDTV 1080p] [4.79 GB]',
      ),
    ).toEqual({ season: 2, episode: 3 });
  });

  it('falls back to the absolute episode number when no season is stated (real feed data)', () => {
    const result = parseFeedEntrySeasonEpisode(
      '[Обновлено] Милашка Бу-Бу / Here Comes Honey Boo Boo (Сезон 1-5, серии 54 из 59) [2012–2014, Reality-TV/Реалити шоу, WEBRip 720p] [22.49 GB]',
    );
    expect(result.episode).toBe(54);
    expect(result.season).toBeNull();
  });

  it('returns nulls when neither season nor episode can be found', () => {
    expect(parseFeedEntrySeasonEpisode('Some Movie [2026, BDRip]')).toEqual({
      season: null,
      episode: null,
    });
  });

  it('reports the part of a split episode', () => {
    expect(
      parseFeedEntrySeasonEpisode('Ставка на любовь 3 сезон: 9 выпуск 2 часть [2026, WEBRip]'),
    ).toEqual({ season: 3, episode: 9, part: { from: 2, to: 2 } });
  });

  it.each([
    'Ставка на любовь 3 сезон 1-12 выпуск из 12 [2026]',
    'Ставка на любовь (3 сезон: 1-12 выпуски из 12) [2026]',
    'Ставка на любовь 3 сезон: серии 1-12 из 12 [2026]',
    'Ставка на любовь 3 сезон 12 из 12 выпуск [2026, реалити, WEBRip, 1080p]',
  ])('recognises a pack: %s', (title) => {
    expect(parseFeedEntrySeasonEpisode(title)).toEqual({ season: 3, episode: 12, isPack: true });
  });
});

describe('parseFeedEntryRangeStart', () => {
  it.each([
    ['[Обновлено] Ставка на любовь 3 сезон 1-6 серии [2026, Реалити, WEBRip, 1080p]', 1],
    ['Ставка на любовь 3 сезон 1-5 серии [2026, Реалити, WEBRip, 1080p]', 1],
    ['Выжить в Стамбуле Сезон: 5 / Серии: 3-14 из 14 (Никита Снегов) [2026, ТВ-шоу]', 3],
  ])('reads the first episode of a range: %s', (title, start) => {
    expect(parseFeedEntryRangeStart(title)).toBe(start);
  });

  it.each([
    'Большой куш. Бангкок 2 сезон: 5 выпуск. Выпуск от 02.08.2026. [2026, ТВ-шоу] [6.37 GB]',
    'Погоня 2 сезон: 3 выпуск из 9 [2026, ТВ-шоу]',
    'Милашка Бу-Бу (Сезон 1-5, серии 54 из 59) [2012–2014, Reality-TV]',
    'Some Movie [2026, BDRip]',
  ])('returns null when there is no explicit episode range: %s', (title) => {
    expect(parseFeedEntryRangeStart(title)).toBeNull();
  });
});
