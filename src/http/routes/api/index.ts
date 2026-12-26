import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { pool } from '../../../db/pool.js';
import { config } from '../../../config.js';
import { verifySession } from '../../auth.js';
import {
  findOrCreateTitle,
  getTitleById,
  updateTitle,
  listTitlesWithSeasons,
  upsertRule,
  getRuleById,
  deleteRule,
  getTorrentByHash,
  listVideoFilesForTorrent,
  listFeedEntries,
  setTitleId,
  listMappedEpisodeKeys,
  listSplitsForTitle,
  listSplitsForTitles,
  replaceSeasonSplits,
  deleteTorrent,
  deleteGoneTorrents,
  listActivity,
  logActivity,
} from '../../../db/repositories/index.js';
import { formatEpisodeRange } from '../../../notify/discord.js';
import { toConflictError } from '../../../db/errors.js';
import { searchTitles, fetchExternalIds, resolveTitleIds } from '../../../metadata/tmdb.js';
import { getOrRefreshProviderSeason } from '../../../metadata/providerSeasonCache.js';
import { runIngestDeduped, pollFeedDeduped, resolveTitleMatch } from '../../../ingest/pipeline.js';
import { rebuildMappingsForRule, rebuildMappingsForTitle } from '../../../ingest/materialize.js';
import { downloadFeedEntry } from '../../../ingest/downloadFeedEntry.js';
import { parseFeedEntrySeasonEpisode } from '../../../rutracker/index.js';
import { naturalCompare } from '../../../extract/naturalSort.js';
import { toProviderEpisode } from '../../../resolve/splits.js';
import { MEDIUM_SCORE_THRESHOLD } from '../../../resolve/confidence.js';
import { proposeRule } from '../../../resolve/proposeRule.js';
import { extractEpisodes } from '../../../llm/deepseek.js';
import { findNonRussianTitles, deleteTitleWithRules } from '../../../library/nonRussianAudit.js';

const activityQuerySchema = z.object({
  limit: z.coerce.number().int().positive().optional(),
  // Comma-separated, e.g. ?kinds=auto_mapped,queued_for_review
  kinds: z
    .string()
    .optional()
    .transform((v) => (v ? v.split(',').filter(Boolean) : undefined)),
});

const feedQuerySchema = z.object({
  limit: z.coerce.number().int().positive().optional(),
  offset: z.coerce.number().int().nonnegative().optional(),
});

const saveRuleBodySchema = z.object({
  torrentHash: z.string(),
  season: z.number().int().positive(),
  numbering: z.enum(['sequential', 'parsed', 'continuous', 'manual']),
  sort: z.enum(['natural', 'path']),
  startEpisode: z.number().int().positive().default(1),
  absoluteOffset: z.number().int().nullable().optional(),
  exceptions: z
    .record(
      z.string(),
      z.union([
        z.literal('ignore'),
        z.object({
          season: z.number().int(),
          episode: z.number().int(),
          part: z.number().int().min(1).max(9).optional(),
          absolute: z.literal(true).optional(),
        }),
      ]),
    )
    .default({}),
  title: z
    .object({
      tmdbId: z.number().int().optional().nullable(),
      nameRu: z.string(),
      nameEn: z.string().optional().nullable(),
      year: z.number().int().optional().nullable(),
      posterUrl: z.string().optional().nullable(),
      imdbId: z.string().optional().nullable(),
      tvdbId: z.number().int().optional().nullable(),
    })
    .optional(),
  titleId: z.string().optional(),
  // Set when editing an already-mapped rule from the Library view (as
  // opposed to creating a fresh one from the Queue) -- lets the handler
  // below clean up the old row if the edit also changed the season.
  ruleId: z.string().optional(),
  torrentName: z.string().optional(),
  // Whether episode numbers are the release's own (split episodes then shift
  // them) or already TMDB's. Defaults to the latter: never move numbers a
  // client didn't say were movable.
  releaseNumbering: z.boolean().default(false),
});

const seasonSplitsBodySchema = z.object({
  splits: z
    .array(
      z.object({
        episode: z.number().int().positive(),
        parts: z.number().int().min(1).max(9),
        separate: z.boolean(),
      }),
    )
    .refine((s) => new Set(s.map((x) => x.episode)).size === s.length, 'duplicate episode'),
});

// Body for PUT /rules/:id/exceptions. Season 0 is allowed (Stremio/TMDB
// "Specials"); episodes are 1-based.
const exceptionsBodySchema = z.object({
  exceptions: z.record(
    z.string().regex(/^\d+$/, 'exception keys must be file ids'),
    z.union([
      z.literal('ignore'),
      z.object({
        season: z.number().int().min(0),
        episode: z.number().int().min(1),
        part: z.number().int().min(1).max(9).optional(),
        absolute: z.literal(true).optional(),
      }),
    ]),
  ),
});

// Body for POST /titles and PATCH /titles/:id -- manual Library entry, kept
// separate from saveRuleBodySchema's nested `title` since it stands alone
// (no torrent/rule attached) and every field but nameRu is independently
// optional for a partial edit.
const createTitleBodySchema = z.object({
  nameRu: z.string().min(1),
  nameEn: z.string().optional().nullable(),
  year: z.number().int().optional().nullable(),
  posterUrl: z.string().optional().nullable(),
  tmdbId: z.number().int().optional().nullable(),
  imdbId: z.string().optional().nullable(),
  tvdbId: z.number().int().optional().nullable(),
});

// Alternative names the feed matcher and torrent-name resolver also accept for
// this show (findTitleByCleanedName / matchEntries read `aliases`). Trimmed,
// blank-dropped and de-duplicated here rather than trusted from the client.
function normaliseAliases(aliases: string[]): string[] {
  return [...new Set(aliases.map((a) => a.trim()).filter((a) => a.length > 0))];
}

const updateTitleBodySchema = z.object({
  nameRu: z.string().min(1).optional(),
  aliases: z.array(z.string()).optional(),
  kinopoiskPosterUrl: z.string().optional().nullable(),
  nameEn: z.string().optional().nullable(),
  year: z.number().int().optional().nullable(),
  posterUrl: z.string().optional().nullable(),
  tmdbId: z.number().int().optional().nullable(),
  imdbId: z.string().optional().nullable(),
  tvdbId: z.number().int().optional().nullable(),
});

function escapeHtml(input: string): string {
  return input
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// rawTitle comes from the RuTracker feed (external, adversarial-ish input),
// so it's HTML-escaped before being interpolated into a text/html response
// -- this route exists specifically to be opened as a plain link (from
// Discord or a browser), unlike the rest of /api which only ever returns
// JSON to fetch() calls.
function renderDownloadResultHtml(success: boolean, message: string): string {
  const escaped = escapeHtml(message);
  const title = success ? 'Downloaded' : 'Download failed';
  const icon = success ? '✅' : '❌';
  return `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head><body style="font-family: system-ui, sans-serif; padding: 2rem; max-width: 40rem;"><h2>${icon} ${escaped}</h2></body></html>`;
}

export async function apiRoutes(app: FastifyInstance): Promise<void> {
  // Gated by session cookie for all /api endpoints. Use preHandler so the
  // secure-session onRequest hook has already decoded the cookie.
  app.addHook('preHandler', verifySession);

  // GET /api/queue - Torrents needing review
  app.get('/queue', async (_request, _reply) => {
    const result = await pool.query(
      `select t.hash, t.raw_name_at_ingest, t.first_seen, count(f.id) as file_count,
              r.id as rule_id, r.season as rule_season, r.numbering as rule_numbering,
              r.sort as rule_sort, r.start_episode as rule_start_episode,
              r.absolute_offset as rule_absolute_offset, r.exceptions as rule_exceptions,
              r.release_numbering as rule_release_numbering,
              r.confidence as rule_confidence, r.proposal_reason, r.torrent_name,
              ti.id as title_id, ti.tmdb_id, ti.imdb_id, ti.tvdb_id, ti.name_ru, ti.name_en,
              ti.year, ti.poster_url
       from torrents t
       left join files f on f.torrent_hash = t.hash and f.is_video = true
       left join rules r on r.torrent_hash = t.hash
       left join titles ti on ti.id = r.title_id
       where t.status = 'active'
         and (r.id is null or (r.source = 'auto' and (r.title_id is null or r.confidence < $1)))
       group by t.hash, r.id, ti.id
       order by t.first_seen desc`,
      [MEDIUM_SCORE_THRESHOLD],
    );

    const queueItems = result.rows.map((row) => {
      const name = row.raw_name_at_ingest;
      let proposedTitle = name;
      const proposedSeason = row.rule_season ?? 1;

      // Basic fallback show/season proposal using regex heuristics
      const cleanName = name.replace(/\[.*?\]/g, '').trim();
      const seasonMatch = cleanName.match(/(\d+)\s*(сезон|season)/i);
      if (seasonMatch && seasonMatch[1]) {
        proposedTitle = cleanName.replace(seasonMatch[0], '').trim();
      }
      proposedTitle = proposedTitle.replace(/\s+/g, ' ').trim();

      return {
        hash: row.hash,
        rawNameAtIngest: name,
        firstSeen: row.first_seen,
        fileCount: parseInt(row.file_count, 10),
        ruleId: row.rule_id ?? null,
        proposal: {
          proposedTitle: row.proposal_reason ? (row.torrent_name ?? proposedTitle) : proposedTitle,
          proposedSeason,
          confidence: row.rule_confidence ?? 0.1,
          why:
            row.proposal_reason ??
            'Proposal engine not run yet (Milestone 5). Text-extracted defaults.',
          numbering: row.rule_numbering ?? 'parsed',
          // Full server-computed proposal, so a client can accept it
          // faithfully (e.g. the Queue's quick-accept) instead of
          // reconstructing/guessing it -- only meaningful together with
          // titleId below, since expandRule requires a resolved title to
          // run at all (see proposeRule.ts).
          sort: row.rule_sort ?? 'natural',
          startEpisode: row.rule_start_episode ?? 1,
          absoluteOffset: row.rule_absolute_offset ?? null,
          exceptions: row.rule_exceptions ?? {},
          releaseNumbering: row.rule_release_numbering ?? true,
          // Null when the LLM/regex proposal has no resolved title match
          // yet (or no rule exists at all) -- callers must not fabricate a
          // title in that case; route to the Labeller instead.
          titleId: row.title_id ?? null,
          title: row.title_id
            ? {
                id: row.title_id,
                tmdbId: row.tmdb_id,
                imdbId: row.imdb_id,
                tvdbId: row.tvdb_id,
                nameRu: row.name_ru,
                nameEn: row.name_en,
                year: row.year,
                posterUrl: row.poster_url,
              }
            : null,
        },
      };
    });

    return queueItems;
  });

  // GET /api/torrents/:hash - Get files for torrent
  app.get('/torrents/:hash', async (request, reply) => {
    const { hash } = request.params as { hash: string };

    const torrentResult = await pool.query('select * from torrents where hash = $1', [hash]);
    const torrent = torrentResult.rows[0];
    if (!torrent) {
      return reply.code(404).send({ error: 'Torrent not found' });
    }

    const filesResult = await pool.query(
      'select id, raw_path, size, is_video, mount_path from files where torrent_hash = $1',
      [hash],
    );

    // Natural sort in JS to respect layout flow
    const sortedFiles = filesResult.rows
      .map((row) => ({
        id: parseInt(row.id, 10),
        rawPath: row.raw_path,
        size: parseInt(row.size, 10),
        isVideo: row.is_video,
        mountPath: row.mount_path,
      }))
      .sort((a, b) => naturalCompare(a.rawPath, b.rawPath));

    // Existing rules for this torrent (if any), with their title joined in --
    // lets the Labeller UI pre-fill an edit form instead of only supporting
    // fresh rules for not-yet-mapped torrents from the Queue.
    const rulesResult = await pool.query(
      `select r.id, r.season, r.numbering, r.sort, r.start_episode, r.absolute_offset, r.exceptions,
              r.release_numbering,
              r.torrent_name,
              t.id as title_id, t.tmdb_id, t.imdb_id, t.tvdb_id, t.name_ru, t.name_en, t.year, t.poster_url
       from rules r
       join titles t on t.id = r.title_id
       where r.torrent_hash = $1
       order by r.season`,
      [hash],
    );
    const rules = rulesResult.rows.map((row) => ({
      id: row.id,
      season: row.season,
      numbering: row.numbering,
      sort: row.sort,
      startEpisode: row.start_episode,
      absoluteOffset: row.absolute_offset,
      exceptions: row.exceptions,
      releaseNumbering: row.release_numbering,
      torrentName: row.torrent_name ?? null,
      title: {
        id: row.title_id,
        tmdbId: row.tmdb_id,
        imdbId: row.imdb_id,
        tvdbId: row.tvdb_id,
        nameRu: row.name_ru,
        nameEn: row.name_en,
        year: row.year,
        posterUrl: row.poster_url,
      },
    }));

    return {
      hash: torrent.hash,
      rawNameAtIngest: torrent.raw_name_at_ingest,
      status: torrent.status,
      files: sortedFiles,
      rules,
    };
  });

  // DELETE /api/torrents/:hash - Delete a single gone torrent. Scoped to
  // status='gone' at the repo layer, so an active torrent is refused with a
  // 409 rather than silently no-op'd -- the UI needs a clear reason why
  // nothing happened. Cascades to files/rules/mappings via existing FKs.
  app.delete('/torrents/:hash', async (request, reply) => {
    const { hash } = request.params as { hash: string };

    const torrent = await getTorrentByHash(hash);
    if (!torrent) {
      return reply.code(404).send({ success: false, error: 'Torrent not found' });
    }
    if (torrent.status !== 'gone') {
      return reply.code(409).send({ success: false, error: 'Cannot delete an active torrent' });
    }

    await deleteTorrent(hash);
    await logActivity('human', `Removed gone torrent "${torrent.rawNameAtIngest}".`, {
      kind: 'torrents_purged',
      data: { count: 1, hash },
    });
    return { success: true };
  });

  // POST /api/torrents/purge-gone - Bulk-delete every gone torrent.
  app.post('/torrents/purge-gone', async (_request, _reply) => {
    const deletedCount = await deleteGoneTorrents();
    if (deletedCount > 0) {
      await logActivity(
        'human',
        `Purged ${deletedCount} gone torrent${deletedCount === 1 ? '' : 's'}.`,
        {
          kind: 'torrents_purged',
          data: { count: deletedCount },
        },
      );
    }
    return { success: true, deletedCount };
  });

  // POST /api/torrents/:hash/preview - Run the LLM extraction for one
  // torrent on demand and return its suggested mapping WITHOUT persisting
  // anything (no rule/mappings written) -- the Labeller populates its
  // existing live-preview form from this response, and only POST /rules
  // (below) actually commits it. Mirrors runIngest()'s per-torrent LLM step
  // (src/ingest/pipeline.ts) but for exactly one torrent, on demand, with
  // nothing auto-committed regardless of the LLM's confidence.
  app.post('/torrents/:hash/preview', async (request, reply) => {
    const { hash } = request.params as { hash: string };

    const torrent = await getTorrentByHash(hash);
    if (!torrent) {
      return reply.code(404).send({ error: 'Torrent not found' });
    }

    const files = await listVideoFilesForTorrent(hash);
    if (files.length === 0) {
      return reply.code(400).send({ error: 'Torrent has no video files' });
    }

    let llm;
    try {
      llm = await extractEpisodes(
        torrent.rawNameAtIngest,
        files.map((f) => ({ fileId: f.id, path: f.rawPath, size: f.size })),
      );
    } catch (err) {
      app.log.error({ err, hash }, 'LLM extraction failed for preview request');
      return reply.code(502).send({ error: 'LLM extraction failed -- see server logs' });
    }
    if (!llm) {
      return reply.code(400).send({ error: 'DEEPSEEK_API_KEY is not configured' });
    }

    const resolution = await resolveTitleMatch(llm);

    const { proposal, tier } = proposeRule(
      { hash: torrent.hash, rawNameAtIngest: torrent.rawNameAtIngest },
      files.map((f) => ({ id: f.id, rawPath: f.rawPath, isVideo: f.isVideo, size: f.size })),
      resolution?.titleMatch ?? null,
      llm,
    );

    return {
      tier,
      confident: llm.confident,
      reasoning: llm.reasoning,
      proposal: {
        season: proposal.season,
        numbering: proposal.numbering,
        sort: proposal.sort,
        startEpisode: proposal.startEpisode,
        absoluteOffset: proposal.absoluteOffset,
        exceptions: proposal.exceptions,
        releaseNumbering: proposal.releaseNumbering ?? false,
      },
      title: resolution
        ? {
            id: resolution.title.id,
            tmdbId: resolution.title.tmdbId,
            nameRu: resolution.title.nameRu,
            nameEn: resolution.title.nameEn,
            year: resolution.title.year,
            posterUrl: resolution.title.posterUrl,
          }
        : null,
    };
  });

  // GET /api/titles/search - Search TMDB
  app.get('/titles/search', async (request, _reply) => {
    const { query } = request.query as { query?: string };
    if (!query) {
      return [];
    }
    const results = await searchTitles(query);
    return results;
  });

  // GET /api/titles/resolve - Reliable multi-service id matching: given any
  // one of tmdbId/imdbId/tvdbId, cross-reference TMDB to backfill the other
  // two plus a name/year/poster preview (src/metadata/tmdb.ts's
  // resolveTitleIds). Read-only/idempotent, nothing is persisted -- the
  // Library "Add Title" / "Edit IDs" forms call this to let a human preview
  // and confirm before POST /titles or PATCH /titles/:id actually saves it.
  app.get('/titles/resolve', async (request, reply) => {
    const query = request.query as { tmdbId?: string; imdbId?: string; tvdbId?: string };
    const tmdbId = query.tmdbId ? Number(query.tmdbId) : null;
    const imdbId = query.imdbId?.trim() || null;
    const tvdbId = query.tvdbId ? Number(query.tvdbId) : null;

    if (query.tmdbId && (tmdbId === null || isNaN(tmdbId))) {
      return reply.code(400).send({ error: 'tmdbId must be numeric' });
    }
    if (query.tvdbId && (tvdbId === null || isNaN(tvdbId))) {
      return reply.code(400).send({ error: 'tvdbId must be numeric' });
    }
    if (!tmdbId && !imdbId && !tvdbId) {
      return reply
        .code(400)
        .send({ error: 'At least one of tmdbId, imdbId, or tvdbId is required' });
    }

    const resolved = await resolveTitleIds({ tmdbId, imdbId, tvdbId });
    return resolved;
  });

  // POST /api/titles - Manually add a Library title, independent of any
  // torrent/rule (the existing POST /rules also creates titles, but only as
  // a side effect of mapping a specific torrent). Backfills whichever
  // external ids weren't provided via resolveTitleIds, same as /rules does
  // for tmdbId-only submissions -- so a manual add by IMDb id alone still
  // ends up with a tmdbId/tvdbId when TMDB has a match.
  app.post('/titles', async (request, reply) => {
    const body = createTitleBodySchema.parse(request.body);

    let tmdbId = body.tmdbId ?? null;
    let imdbId = body.imdbId ?? null;
    let tvdbId = body.tvdbId ?? null;

    if (tmdbId || imdbId || tvdbId) {
      try {
        const resolved = await resolveTitleIds({ tmdbId, imdbId, tvdbId });
        tmdbId = tmdbId ?? resolved.tmdbId;
        imdbId = imdbId ?? resolved.imdbId;
        tvdbId = tvdbId ?? resolved.tvdbId;
      } catch (err) {
        app.log.warn(
          { err, tmdbId, imdbId, tvdbId },
          'Failed to backfill external ids for a manually added title',
        );
      }
    }

    try {
      const title = await findOrCreateTitle({
        imdbId,
        tvdbId,
        tmdbId,
        nameRu: body.nameRu,
        nameEn: body.nameEn ?? null,
        year: body.year ?? null,
        aliases: [],
        posterUrl: body.posterUrl ?? null,
      });
      return reply.code(201).send({ success: true, title });
    } catch (err) {
      const conflict = toConflictError(err);
      if (conflict) {
        return reply.code(409).send({ success: false, error: conflict.message });
      }
      throw err;
    }
  });

  // PATCH /api/titles/:id - Manually edit an existing Library title's
  // name/year/poster or provider ids -- e.g. correcting a wrong TMDB match,
  // or filling in an imdb/tvdb id the automatic resolver couldn't find.
  // Only the fields present in the body are changed.
  app.patch('/titles/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = updateTitleBodySchema.parse(request.body);

    const existing = await getTitleById(id);
    if (!existing) {
      return reply.code(404).send({ success: false, error: 'Title not found' });
    }

    try {
      const title = await updateTitle(id, {
        ...body,
        aliases: body.aliases === undefined ? undefined : normaliseAliases(body.aliases),
        kinopoiskPosterUrl:
          body.kinopoiskPosterUrl === undefined
            ? undefined
            : body.kinopoiskPosterUrl?.trim() || null,
      });
      return { success: true, title };
    } catch (err) {
      const conflict = toConflictError(err);
      if (conflict) {
        return reply.code(409).send({ success: false, error: conflict.message });
      }
      throw err;
    }
  });

  // GET /api/titles/non-russian-audit - Health tab's "Non-Russian Titles"
  // panel: re-checks every title with a tmdb_id against TMDB's *live*
  // original_language (see src/library/nonRussianAudit.ts, shared with
  // scripts/audit-non-russian-titles.ts) and reports anything that isn't
  // "ru". Read-only -- deletes nothing. Can take a while (one TMDB call per
  // title, throttled), so this is a manually-triggered scan, not something
  // polled automatically like /health.
  app.get('/titles/non-russian-audit', async (_request, reply) => {
    if (!config.tmdbApiKey) {
      return reply.code(400).send({ error: 'TMDB_API_KEY is not configured' });
    }
    const { checked, total, flagged } = await findNonRussianTitles();
    return {
      checked,
      total,
      flagged: flagged.map((f) => ({
        id: f.title.id,
        nameRu: f.title.nameRu,
        nameEn: f.title.nameEn,
        tmdbId: f.title.tmdbId,
        imdbId: f.title.imdbId,
        originalLanguage: f.originalLanguage,
        ruleCount: f.ruleCount,
        mappingCount: f.mappingCount,
      })),
    };
  });

  // DELETE /api/titles/:id - Removes a title and every rule that points at
  // it (which cascades to that rule's mappings -- see rulesRepo.deleteRule).
  // Used by the Non-Russian Titles panel's per-row delete button; no other
  // admin UI surface exposes deleting a title today.
  app.delete('/titles/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const title = await getTitleById(id);
    if (!title) {
      return reply.code(404).send({ success: false, error: 'Title not found' });
    }
    await deleteTitleWithRules(id);
    return { success: true };
  });

  // POST /api/rules - Create or update manual rule
  app.post('/rules', async (request, reply) => {
    const body = saveRuleBodySchema.parse(request.body);

    // 'parsed' needs a stored torrent_name so expandRule can re-run the
    // extractor cascade, and every mode reads the part of a split episode
    // from it -- copied from the raw ingest snapshot when not supplied.
    let torrentName = body.torrentName;
    if (!torrentName) {
      const torrentResult = await pool.query(
        'select raw_name_at_ingest from torrents where hash = $1',
        [body.torrentHash],
      );
      torrentName = torrentResult.rows[0]?.raw_name_at_ingest ?? null;
      if (body.numbering === 'parsed' && !torrentName) {
        return reply.code(400).send({
          error: "numbering 'parsed' requires the torrent name to be available",
        });
      }
    }

    let titleId = body.titleId;

    // Create show if missing
    if (!titleId && body.title) {
      let imdbId = body.title.imdbId ?? null;
      let tvdbId = body.title.tvdbId ?? null;

      // Fetch external IDs if TMDB is selected but external IDs are missing
      if (body.title.tmdbId && (!imdbId || !tvdbId)) {
        try {
          const external = await fetchExternalIds(body.title.tmdbId);
          imdbId = imdbId || external.imdbId;
          tvdbId = tvdbId || external.tvdbId;
        } catch (err) {
          app.log.warn(
            { err, tmdbId: body.title.tmdbId },
            'Failed to fetch external ids from TMDB',
          );
        }
      }

      const createdTitle = await findOrCreateTitle({
        imdbId,
        tvdbId,
        tmdbId: body.title.tmdbId ?? null,
        nameRu: body.title.nameRu,
        nameEn: body.title.nameEn ?? null,
        year: body.title.year ?? null,
        aliases: [],
        posterUrl: body.title.posterUrl ?? null,
      });
      titleId = createdTitle.id;
    }

    if (!titleId) {
      return reply.code(400).send({ error: 'titleId or title is required' });
    }

    // Cache TMDB season details if TMDB ID is available -- check the cache
    // first (self-healing: see providerSeasonCache.ts). Without this, every
    // rule saved against the same show+season re-fetches identical data live
    // from TMDB, e.g. once per torrent for a one-torrent-per-episode show;
    // the episode numbers a human just assigned via `exceptions` are passed
    // through so a cache that predates this episode gets refreshed rather
    // than left stale.
    if (body.title?.tmdbId) {
      const requiredEpisodes = Object.values(body.exceptions)
        .filter((e): e is { season: number; episode: number } => e !== 'ignore')
        .filter((e) => e.season === body.season)
        .map((e) => e.episode);
      try {
        await getOrRefreshProviderSeason(titleId, body.title.tmdbId, body.season, requiredEpisodes);
      } catch (err) {
        app.log.warn(
          { err, tmdbId: body.title.tmdbId, season: body.season },
          'Failed to fetch/cache season details from TMDB',
        );
      }
    }

    // Editing an existing rule (from the Library view) into a different
    // season: upsertRule's ON CONFLICT target is (torrent_hash, season), so
    // a season change doesn't overwrite the rule being edited -- it would
    // leave the old row (and its now-stale mappings) behind as an orphan.
    // Delete it first in that case. Ownership is checked against
    // torrentHash so a mismatched/stale ruleId can't delete an unrelated
    // rule.
    if (body.ruleId) {
      const existingRule = await getRuleById(body.ruleId);
      if (
        existingRule &&
        existingRule.torrentHash === body.torrentHash &&
        existingRule.season !== body.season
      ) {
        await deleteRule(body.ruleId);
      }
    }

    // Save/upsert rule
    const rule = await upsertRule({
      torrentHash: body.torrentHash,
      titleId: titleId,
      season: body.season,
      numbering: body.numbering,
      sort: body.sort,
      startEpisode: body.startEpisode,
      absoluteOffset: body.absoluteOffset ?? null,
      exceptions: body.exceptions,
      confidence: 1.0, // Manual rules are 100% confident
      source: 'manual',
      proposalReason: null,
      // A human accepting or editing a rule takes it out of the Queue, so
      // whatever reason it was held for no longer applies.
      queueReason: null,
      torrentName: torrentName ?? null,
      releaseNumbering: body.releaseNumbering,
    });

    // Rebuild mappings for this rule. The rule is already committed at this
    // point, so a failure here (a malformed exceptions map, a torrent with
    // no video files, etc.) shouldn't surface as a bare 500 -- report it
    // clearly and let the rule get picked up by the next full ingest's
    // rebuildAllMappings(), which already tolerates per-rule failures.
    try {
      const mappings = await rebuildMappingsForRule(rule.id);
      const title = await getTitleById(titleId);
      const titleName = title?.nameRu ?? 'Unknown show';
      const bySeason = new Map<number, number[]>();
      for (const m of mappings)
        bySeason.set(m.season, [...(bySeason.get(m.season) ?? []), m.episode]);
      if (bySeason.size === 0) {
        await logActivity('human', `Saved rule for ${titleName} (no episodes mapped).`, {
          kind: 'rule_saved',
          data: { titleId, titleName, hash: body.torrentHash, season: body.season, episodes: [] },
        });
      }
      for (const [season, eps] of bySeason) {
        const episodes = [...new Set(eps)].sort((a, b) => a - b);
        await logActivity(
          'human',
          `You mapped ${titleName} — ${formatEpisodeRange(season, episodes)}.`,
          {
            kind: 'rule_saved',
            data: { titleId, titleName, hash: body.torrentHash, season, episodes },
          },
        );
      }
    } catch (err) {
      app.log.error({ err, ruleId: rule.id }, 'Failed to rebuild mappings for saved rule');
      return reply.code(207).send({
        success: true,
        rule,
        warning: 'Rule saved, but rebuilding its mappings failed -- check server logs.',
      });
    }

    return { success: true, rule };
  });

  // GET /api/titles/:id/splits - Known split episodes, for the Labeller's
  // client-side preview.
  app.get('/titles/:id/splits', async (request, _reply) => {
    const { id } = request.params as { id: string };
    return listSplitsForTitle(id);
  });

  // PUT /api/titles/:id/seasons/:season/splits - Replace one season's split
  // episodes and renumber everything already mapped for the title.
  app.put('/titles/:id/seasons/:season/splits', async (request, reply) => {
    const { id, season: seasonRaw } = request.params as { id: string; season: string };
    const season = Number(seasonRaw);
    const body = seasonSplitsBodySchema.safeParse(request.body);
    if (!Number.isInteger(season) || season < 0 || !body.success) {
      return reply.code(400).send({ success: false, error: 'Invalid season or splits' });
    }
    if (!(await getTitleById(id))) {
      return reply.code(404).send({ success: false, error: 'Title not found' });
    }
    await replaceSeasonSplits(id, season, body.data.splits);
    await rebuildMappingsForTitle(id);
    return { success: true };
  });

  // PUT /api/rules/:id/exceptions - Replace one rule's per-file overrides,
  // i.e. "this file is really S03E08", "this one is episode 2 of season 4",
  // "ignore this one". The Library's Remap dialog sends the full desired map
  // (not a delta), computed from the exceptions it loaded, so a concurrent
  // edit in another tab is last-write-wins on the whole map rather than a
  // silent merge. Only `exceptions` changes: numbering/sort/start/offset stay
  // exactly as they were, which is the point -- the files not listed here keep
  // following the rule, and (per expandRule) an overridden file doesn't take
  // a position slot, so remapping one file never shifts the others.
  //
  // A human edit takes the rule out of the Queue and makes it authoritative,
  // same as POST /rules: source 'manual', confidence 1, queue_reason cleared.
  // Without that, remapping a still-queued (inert) auto rule would save
  // successfully and change nothing visible.
  app.put('/rules/:id/exceptions', async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = exceptionsBodySchema.parse(request.body);

    const rule = await getRuleById(id);
    if (!rule) {
      return reply.code(404).send({ success: false, error: 'Rule not found' });
    }

    // Every override must name a video file of *this rule's* torrent. An id
    // from another torrent would otherwise materialise a mapping to a file
    // this rule has no business owning (expandRule only looks exceptions up
    // for the files it's given, so it would be silently inert -- better to
    // refuse than to store something that does nothing).
    const files = await listVideoFilesForTorrent(rule.torrentHash);
    const validIds = new Set(files.map((f) => String(f.id)));
    const unknown = Object.keys(body.exceptions).filter((fileId) => !validIds.has(fileId));
    if (unknown.length > 0) {
      return reply.code(400).send({
        success: false,
        error: `Not video files of this rule's torrent: ${unknown.join(', ')}`,
      });
    }

    const saved = await upsertRule({
      torrentHash: rule.torrentHash,
      titleId: rule.titleId,
      season: rule.season,
      numbering: rule.numbering,
      sort: rule.sort,
      startEpisode: rule.startEpisode,
      absoluteOffset: rule.absoluteOffset,
      exceptions: body.exceptions,
      confidence: 1.0,
      source: 'manual',
      proposalReason: rule.proposalReason,
      queueReason: null,
      torrentName: rule.torrentName,
      releaseNumbering: rule.releaseNumbering,
    });

    // Same partial-failure contract as POST /rules: the rule is committed, and
    // the next ingest's rebuildAllMappings() will reconcile it even if this
    // immediate rebuild fails.
    try {
      await rebuildMappingsForRule(saved.id);
    } catch (err) {
      app.log.error({ err, ruleId: saved.id }, 'Failed to rebuild mappings after remap');
      return reply.code(207).send({
        success: true,
        rule: saved,
        warning: 'Overrides saved, but rebuilding the mappings failed -- check server logs.',
      });
    }

    return { success: true, rule: saved };
  });

  // GET /api/library - Grouped titles + seasons + episode coverage grid
  app.get('/library', async (_request, _reply) => {
    const titles = await listTitlesWithSeasons();
    const splitsByTitle = await listSplitsForTitles(titles.map((t) => t.id));

    const result = await Promise.all(
      titles.map(async (t) => {
        const seasonsWithCoverage = await Promise.all(
          t.seasons.map(async (s) => {
            // Find all mappings for this show & season
            const mappingsResult = await pool.query(
              `select m.episode, count(m.file_id) as file_count, json_agg(f.raw_path) as files,
                      json_agg(json_build_object('path', f.raw_path, 'ruleId', m.rule_id, 'part', m.part)) as sources
               from mappings m
               join files f on f.id = m.file_id
               where m.title_id = $1 and m.season = $2
               group by m.episode
               order by m.episode`,
              [t.id, s.seasonNumber],
            );

            const episodes = mappingsResult.rows.map((row) => ({
              episode: parseInt(row.episode, 10),
              count: parseInt(row.file_count, 10),
              files: row.files,
              // Which rule put each file here. When two torrents carry
              // identically named files, the path alone cannot say which
              // mapping is which, and that is exactly the case a human needs
              // to untangle.
              sources: row.sources as { path: string; ruleId: string; part: number | null }[],
            }));

            // All rules for this title + season, with what a human needs to
            // tell them apart: the torrent's real name (manual rules store no
            // torrent_name, which left rows reading "Torrent 1fcb8768") and
            // the episodes each rule actually produces mappings for.
            const rulesResult = await pool.query(
              `select r.*, t.raw_name_at_ingest,
                      coalesce((
                        select array_agg(distinct m.episode order by m.episode)
                        from mappings m
                        where m.rule_id = r.id and m.title_id = r.title_id and m.season = r.season
                      ), '{}') as episodes
               from rules r
               left join torrents t on t.hash = r.torrent_hash
               where r.title_id = $1 and r.season = $2
               order by r.created_at`,
              [t.id, s.seasonNumber],
            );

            return {
              seasonNumber: s.seasonNumber,
              mappedEpisodesCount: s.mappedEpisodesCount,
              totalEpisodesCount: s.totalEpisodesCount,
              episodes,
              splits: (splitsByTitle.get(t.id) ?? []).filter(
                (split) => split.season === s.seasonNumber && split.parts > 1,
              ),
              rules: rulesResult.rows.map((r) => ({
                id: r.id,
                torrentHash: r.torrent_hash,
                numbering: r.numbering,
                source: r.source,
                torrentName: r.torrent_name ?? r.raw_name_at_ingest ?? null,
                episodes: (r.episodes as number[]).map(Number),
              })),
            };
          }),
        );

        return {
          id: t.id,
          nameRu: t.nameRu,
          nameEn: t.nameEn,
          year: t.year,
          posterUrl: t.posterUrl,
          kinopoiskPosterUrl: t.kinopoiskPosterUrl,
          aliases: t.aliases,
          imdbId: t.imdbId,
          tmdbId: t.tmdbId,
          tvdbId: t.tvdbId,
          seasons: seasonsWithCoverage,
        };
      }),
    );

    return result;
  });

  // GET /api/health - Diagnostic dashboard data
  app.get('/health', async (_request, _reply) => {
    // 1. Last ingest run timestamp (max last_seen of active torrents)
    const ingestResult = await pool.query('select max(last_seen) as last_seen from torrents');
    const lastIngestRun = ingestResult.rows[0]?.last_seen ?? null;

    // 2. Count of gone torrents
    const goneCountResult = await pool.query("select count(*) from torrents where status = 'gone'");
    const goneCount = parseInt(goneCountResult.rows[0]?.count ?? '0', 10);

    // 3. List of gone torrents
    const goneTorrentsResult = await pool.query(
      "select hash, raw_name_at_ingest, last_seen from torrents where status = 'gone' order by last_seen desc limit 10",
    );
    const goneTorrents = goneTorrentsResult.rows.map((row) => ({
      hash: row.hash,
      name: row.raw_name_at_ingest,
      lastSeen: row.last_seen,
    }));

    // 4. Dangling mappings (mappings linked to gone torrents)
    const danglingResult = await pool.query(
      `select count(m.file_id) as count
       from mappings m
       join files f on f.id = m.file_id
       join torrents t on t.hash = f.torrent_hash
       where t.status = 'gone'`,
    );
    const danglingMappings = parseInt(danglingResult.rows[0]?.count ?? '0', 10);

    // 5. Files with no mount_path
    const noMountResult = await pool.query(
      'select count(*) from files where is_video = true and mount_path is null',
    );
    const filesNoMountPath = parseInt(noMountResult.rows[0]?.count ?? '0', 10);

    // 6. Recent plays
    const playsResult = await pool.query(
      `select pl.id, pl.at, pl.user_agent, f.raw_path, t.name_ru, m.season, m.episode
       from play_log pl
       left join files f on f.id = pl.file_id
       left join mappings m on m.file_id = f.id
       left join titles t on t.id = m.title_id
       order by pl.at desc
       limit 50`,
    );
    const recentPlays = playsResult.rows.map((row) => ({
      id: parseInt(row.id, 10),
      at: row.at,
      userAgent: row.user_agent,
      rawPath: row.raw_path ?? 'Unknown File',
      titleRu: row.name_ru ?? 'Unknown Show',
      season: row.season,
      episode: row.episode,
    }));

    return {
      lastIngestRun,
      goneCount,
      goneTorrents,
      danglingMappings,
      filesNoMountPath,
      recentPlays,
    };
  });

  // GET /api/activity - Recent activity log (both TorBox auto-mapped
  // episodes and RuTracker feed matches), newest first. Lite, always-on
  // alternative to the Discord notifications in src/notify/discord.ts --
  // see activityLogRepo.ts and where runIngest calls logActivity.
  app.get('/activity', async (request, reply) => {
    const parsed = activityQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'limit must be a positive integer' });
    }
    return listActivity({ limit: parsed.data.limit, kinds: parsed.data.kinds });
  });

  // GET /api/feed - RuTracker feed entries matched against the library
  // (docs/rutracker-scraper-plan.md), newest last_updated first. season/
  // episode are recomputed from raw_title on every read (cheap, pure
  // string parsing -- see parseFeedEntrySeasonEpisode) rather than stored,
  // same "derive, don't persist" choice as the matching step itself.
  // alreadyInLibrary flags an entry whose (title, season, episode) is
  // already mapped, so a human doesn't waste a download on an episode they
  // already have.
  app.get('/feed', async (request, reply) => {
    const parsed = feedQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      return reply
        .code(400)
        .send({ error: 'limit must be a positive integer and offset a non-negative integer' });
    }
    const options: Parameters<typeof listFeedEntries>[0] = {};
    if (parsed.data.limit !== undefined) options.limit = parsed.data.limit;
    if (parsed.data.offset !== undefined) options.offset = parsed.data.offset;
    const entries = await listFeedEntries(options);

    const matchedTitleIds = [
      ...new Set(entries.map((e) => e.titleId).filter((id): id is string => id !== null)),
    ];
    const mappedKeys = await listMappedEpisodeKeys(matchedTitleIds);
    const splitsByTitle = await listSplitsForTitles(matchedTitleIds);

    return entries.map((e) => {
      const { season, episode, part, isPack } = parseFeedEntrySeasonEpisode(e.rawTitle);
      let alreadyInLibrary = false;
      if (e.titleId !== null && season !== null && episode !== null) {
        const splits = splitsByTitle.get(e.titleId) ?? [];
        // A pack is judged by its last episode, so by that one's last part.
        const lastPart =
          part?.to ??
          (isPack
            ? splits.find((s) => s.season === season && s.episode === episode && s.parts > 1)?.parts
            : undefined);
        const mapped = toProviderEpisode(season, episode, lastPart ?? null, splits);
        const key = `${e.titleId}:${season}:${mapped}`;
        alreadyInLibrary =
          lastPart === undefined
            ? mappedKeys.has(key)
            : mappedKeys.has(`${key}:${lastPart}`) || mappedKeys.has(`${key}:whole`);
      }
      return {
        topicId: e.topicId,
        titleId: e.titleId,
        titleName: e.titleName,
        rawTitle: e.rawTitle,
        url: e.url,
        firstSeen: e.firstSeen,
        lastUpdated: e.lastUpdated,
        notifiedAt: e.notifiedAt,
        downloadedAt: e.downloadedAt,
        season,
        episode,
        part: part ?? null,
        alreadyInLibrary,
      };
    });
  });

  // POST /api/feed/:topicId/match - manual match override from the Feed
  // tab's autocomplete picker, for entries the automatic matcher left
  // unmatched. 200 {success:false} for a bad/missing topicId or titleId
  // (same "expected outcome, not a server error" reasoning as the download
  // route below), 400 only for a malformed topicId.
  app.post('/feed/:topicId/match', async (request, reply) => {
    const { topicId } = request.params as { topicId: string };
    const id = Number(topicId);
    if (!Number.isInteger(id)) {
      return reply.code(400).send({ success: false, error: 'topicId must be an integer' });
    }
    const body = z.object({ titleId: z.string() }).safeParse(request.body);
    if (!body.success) {
      return reply.code(400).send({ success: false, error: 'titleId is required' });
    }
    const updated = await setTitleId(id, body.data.titleId);
    if (!updated) {
      return { success: false, error: 'No such feed entry or title' };
    }
    return { success: true };
  });

  // POST /api/feed/:topicId/download - manual Download action from the
  // admin UI's Feed tab. JSON in, JSON out. A failed magnet/TorBox lookup is
  // a normal, expected outcome here (Cloudflare flakiness, a dead topic),
  // not a server error -- returned as 200 {success:false, error} like the
  // rest of this file's mutation routes, so the UI's apiFetch (which throws
  // on any non-2xx status) can distinguish "call succeeded, action failed"
  // from a real protocol/auth failure. Only a malformed topicId is a genuine
  // 400.
  app.post('/feed/:topicId/download', async (request, reply) => {
    const { topicId } = request.params as { topicId: string };
    const id = Number(topicId);
    if (!Number.isInteger(id)) {
      return reply.code(400).send({ success: false, error: 'topicId must be an integer' });
    }
    const result = await downloadFeedEntry(id);
    if (!result.ok) {
      return { success: false, error: result.error };
    }
    return {
      success: true,
      alreadyDownloaded: result.alreadyDownloaded,
      rawTitle: result.rawTitle,
    };
  });

  // GET /api/feed/:topicId/download - same action, reachable as a plain
  // clickable link (the Discord notification's download link uses this --
  // a Discord embed link can only ever issue a GET). Still gated by the
  // same session cookie as every other /api route. Deliberately mutates on
  // GET rather than being REST-pure, because a clickable link can't issue a
  // POST -- mitigated by being both auth-gated and idempotent
  // (downloadFeedEntry short-circuits if already downloaded), so an
  // accidental re-fetch (e.g. a link-preview bot, if one ever got past the
  // auth gate) is harmless rather than compounding.
  app.get('/feed/:topicId/download', async (request, reply) => {
    const { topicId } = request.params as { topicId: string };
    const id = Number(topicId);
    reply.type('text/html');
    if (!Number.isInteger(id)) {
      return reply.code(400).send(renderDownloadResultHtml(false, 'topicId must be an integer'));
    }
    const result = await downloadFeedEntry(id);
    if (!result.ok) {
      return reply.code(502).send(renderDownloadResultHtml(false, result.error));
    }
    const message = result.alreadyDownloaded
      ? `Already sent to TorBox: ${result.rawTitle}`
      : `Added to TorBox: ${result.rawTitle}`;
    return renderDownloadResultHtml(true, message);
  });

  // POST /api/ingest/run - Trigger ingest run
  app.post('/ingest/run', async (_request, _reply) => {
    // Run in background so we don't timeout the response. Deduped so an
    // admin click that lands while the scheduler or the webhook already has
    // a run in flight joins that run instead of racing it (runIngest() isn't
    // re-entrant -- see runIngestDeduped's own doc comment).
    runIngestDeduped().catch((err) => {
      app.log.error({ err }, 'Background Ingest Run failed');
    });

    return { success: true, message: 'Ingest run triggered in background' };
  });

  // POST /api/feed/refresh - Poll the RuTracker feed only, without paying
  // for a full ingest run (TorBox mylist + LLM extraction). Awaited rather
  // than backgrounded like /ingest/run: a single Atom feed fetch + match +
  // upsert is fast enough to return synchronously, so the Feed tab's
  // "Refresh Feed" button can show the result immediately.
  app.post('/feed/refresh', async (_request, reply) => {
    try {
      const result = await pollFeedDeduped();
      return { success: true, ...result };
    } catch (err) {
      app.log.error({ err }, 'Manual feed refresh failed');
      return reply.code(502).send({ success: false, error: 'Failed to refresh RuTracker feed' });
    }
  });
}
