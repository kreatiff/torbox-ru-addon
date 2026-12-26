import { z } from 'zod';

// Raw DB row shapes (snake_case, matching the actual columns exactly) — the
// zod-at-the-read-boundary layer that stands in for an ORM's type safety
// without maintaining a second schema representation. titles/play_log/
// provider_seasons get their row schemas added alongside the repositories
// that need them (Milestone 4+).

export const torrentStatusSchema = z.enum(['active', 'gone']);

export const torrentRowSchema = z.object({
  hash: z.string(),
  torbox_id: z.number().int(),
  raw_name_at_ingest: z.string(),
  current_name: z.string().nullable(),
  total_size: z.number().int().nullable(),
  cached_at: z.date().nullable(),
  added_at: z.date().nullable(),
  first_seen: z.date(),
  last_seen: z.date(),
  status: torrentStatusSchema,
  files_fetched_at: z.date().nullable(),
});
export type TorrentRow = z.infer<typeof torrentRowSchema>;

export const fileRowSchema = z.object({
  id: z.number().int(),
  torrent_hash: z.string().nullable(),
  torbox_file_id: z.number().int(),
  raw_path: z.string(),
  mount_path: z.string().nullable(),
  size: z.number().int(),
  is_video: z.boolean(),
});
export type FileRow = z.infer<typeof fileRowSchema>;

export const ruleExceptionSchema = z.union([
  z.literal('ignore'),
  z.object({
    season: z.number().int(),
    episode: z.number().int(),
    part: z.number().int().optional(),
    absolute: z.literal(true).optional(),
  }),
]);

export const ruleNumberingSchema = z.enum(['sequential', 'parsed', 'continuous', 'manual']);
export const ruleSortSchema = z.enum(['natural', 'path']);
export const ruleSourceSchema = z.enum(['auto', 'manual']);

export const ruleRowSchema = z.object({
  id: z.string(),
  torrent_hash: z.string().nullable(),
  title_id: z.string().nullable(),
  season: z.number().int(),
  numbering: ruleNumberingSchema,
  sort: ruleSortSchema,
  start_episode: z.number().int(),
  absolute_offset: z.number().int().nullable(),
  exceptions: z.record(z.string(), ruleExceptionSchema),
  confidence: z.number(),
  source: ruleSourceSchema,
  proposal_reason: z.string().nullable().optional(),
  queue_reason: z
    .enum([
      'llm_unavailable',
      'no_title_match',
      'incomplete_coverage',
      'provider_mismatch',
      'llm_not_confident',
    ])
    .nullable()
    .optional(),
  torrent_name: z.string().nullable().optional(),
  release_numbering: z.boolean(),
  created_at: z.date(),
});
export type RuleRow = z.infer<typeof ruleRowSchema>;

export const mappingRowSchema = z.object({
  file_id: z.number().int(),
  title_id: z.string().nullable(),
  season: z.number().int(),
  episode: z.number().int(),
  rule_id: z.string().nullable(),
  part: z.number().int().nullable(),
});
export type MappingRow = z.infer<typeof mappingRowSchema>;

export const seasonSplitRowSchema = z.object({
  title_id: z.string(),
  season: z.number().int(),
  episode: z.number().int(),
  parts: z.number().int(),
  separate: z.boolean(),
  source: z.enum(['auto', 'manual']),
});
export type SeasonSplitRow = z.infer<typeof seasonSplitRowSchema>;

export const titleRowSchema = z.object({
  id: z.string(),
  imdb_id: z.string().nullable(),
  tvdb_id: z.number().int().nullable(),
  tmdb_id: z.number().int().nullable(),
  name_ru: z.string(),
  name_en: z.string().nullable(),
  year: z.number().int().nullable(),
  aliases: z.array(z.string()),
  poster_url: z.string().nullable().optional(),
  // Issue #28: cached Kinopoisk enrichment, backfilled opportunistically by
  // the addon's `meta` route (see src/http/routes/addon/meta.ts) rather
  // than at ingest/title-creation time -- kinopoisk_checked_at is null
  // until the first fetch attempt, whatever its outcome.
  kinopoisk_id: z.number().int().nullable().optional(),
  kinopoisk_description: z.string().nullable().optional(),
  kinopoisk_poster_url: z.string().nullable().optional(),
  kinopoisk_genres: z.array(z.string()).optional(),
  kinopoisk_cast: z.array(z.string()).optional(),
  kinopoisk_checked_at: z.date().nullable().optional(),
});
export type TitleRow = z.infer<typeof titleRowSchema>;

export const playLogRowSchema = z.object({
  id: z.number().int(),
  file_id: z.number().int().nullable(),
  at: z.date(),
  user_agent: z.string().nullable(),
});
export type PlayLogRow = z.infer<typeof playLogRowSchema>;

export const providerSeasonRowSchema = z.object({
  title_id: z.string(),
  season: z.number().int(),
  source: z.enum(['tmdb', 'tvdb']),
  episode_count: z.number().int(),
  episodes: z.array(
    z.object({
      episode: z.number().int(),
      air_date: z.string().nullable().optional(),
    }),
  ),
  fetched_at: z.date(),
});
export type ProviderSeasonRow = z.infer<typeof providerSeasonRowSchema>;

export const feedEntryRowSchema = z.object({
  topic_id: z.number().int(),
  title_id: z.string().nullable(),
  raw_title: z.string(),
  url: z.string(),
  first_seen: z.date(),
  last_updated: z.date(),
  notified_at: z.date().nullable(),
  downloaded_at: z.date().nullable(),
});
export type FeedEntryRow = z.infer<typeof feedEntryRowSchema>;

// Who did it, not which system it touched: 'ai' = an LLM decision, 'human' =
// an admin action, 'system' = housekeeping and failures.
export const activityLogSourceSchema = z.enum(['torbox', 'rutracker', 'ai', 'human', 'system']);

export const activityLogRowSchema = z.object({
  id: z.number().int(),
  source: activityLogSourceSchema,
  kind: z.string(),
  message: z.string(),
  data: z.record(z.string(), z.unknown()).nullable(),
  at: z.date(),
});
export type ActivityLogRow = z.infer<typeof activityLogRowSchema>;
