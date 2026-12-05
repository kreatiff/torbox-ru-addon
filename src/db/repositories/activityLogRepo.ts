import { pool } from '../pool.js';
import { logger } from '../../logger.js';
import {
  activityLogRowSchema,
  type activityLogSourceSchema,
  type ActivityLogRow,
} from '../schema.types.js';
import type { z } from 'zod';

export type ActivityLogSource = z.infer<typeof activityLogSourceSchema>;

export interface ActivityLogEntry {
  id: number;
  source: ActivityLogSource;
  kind: string;
  message: string;
  data: Record<string, unknown> | null;
  at: Date;
}

/** Optional structure behind the message. `kind` is what the UI filters on;
 * `data` is what it links with (titleId, hash, season, episodes...). */
export interface ActivityDetail {
  kind?: string;
  data?: Record<string, unknown>;
}

function toActivityLogEntry(row: ActivityLogRow): ActivityLogEntry {
  return {
    id: row.id,
    source: row.source,
    kind: row.kind,
    message: row.message,
    data: row.data,
    at: row.at,
  };
}

/**
 * Appends one entry to the in-app activity log (the Health tab's "Recent
 * Activity" panel) -- a lite, always-on alternative to the Discord
 * notifications in src/notify/discord.ts. Called from the same places that
 * build a Discord message (runIngest's proposal loop for 'torbox', pollFeed
 * for 'rutracker'), but independently of whether DISCORD_WEBHOOK_URL is
 * configured -- unlike Discord, this isn't opt-in. Never throws: a logging
 * failure shouldn't take down an ingest run any more than a Discord outage
 * does, so callers fire-and-forget this the same way they already do for
 * notifyDiscordNewMatches/notifyDiscordEpisodesProcessed.
 */
export async function logActivity(
  source: ActivityLogSource,
  message: string,
  detail: ActivityDetail = {},
): Promise<void> {
  try {
    await pool.query(
      'insert into activity_log (source, kind, message, data) values ($1, $2, $3, $4)',
      [source, detail.kind ?? 'note', message, detail.data ? JSON.stringify(detail.data) : null],
    );
  } catch (err) {
    logger.warn({ err, source }, 'failed to write activity log entry');
  }
}

const DEFAULT_ACTIVITY_LIMIT = 50;
const MAX_ACTIVITY_LIMIT = 200;

/** Backs `GET /api/activity` -- newest first, capped and clamped the same
 * way listFeedEntries is. */
export async function listRecentActivity(
  limit = DEFAULT_ACTIVITY_LIMIT,
): Promise<ActivityLogEntry[]> {
  const clampedLimit = Math.min(Math.max(limit, 1), MAX_ACTIVITY_LIMIT);
  const result = await pool.query('select * from activity_log order by at desc, id desc limit $1', [
    clampedLimit,
  ]);
  return result.rows.map((row) => toActivityLogEntry(activityLogRowSchema.parse(row)));
}

/** Newest-first page, optionally narrowed to some kinds. */
export async function listActivity(opts: {
  limit?: number | undefined;
  kinds?: string[] | undefined;
}): Promise<ActivityLogEntry[]> {
  const limit = Math.min(Math.max(opts.limit ?? DEFAULT_ACTIVITY_LIMIT, 1), MAX_ACTIVITY_LIMIT);
  const kinds = opts.kinds?.length ? opts.kinds : null;
  const result = await pool.query(
    'select * from activity_log where ($2::text[] is null or kind = any($2)) order by at desc, id desc limit $1',
    [limit, kinds],
  );
  return result.rows.map((row) => toActivityLogEntry(activityLogRowSchema.parse(row)));
}

/**
 * Drops entries older than `days`. The log is a glanceable history, not an
 * audit store, and an always-on log that logs every ingest would otherwise
 * grow forever. Never throws, same as logActivity.
 */
export async function pruneActivity(days = 90): Promise<number> {
  try {
    const r = await pool.query(
      `delete from activity_log where at < now() - make_interval(days => $1)`,
      [days],
    );
    return r.rowCount ?? 0;
  } catch (err) {
    logger.warn({ err }, 'failed to prune activity log');
    return 0;
  }
}
