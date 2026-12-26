import type { MigrationBuilder } from 'node-pg-migrate';

// Turns the flat activity log into one that can be filtered and linked.
// `message` stays the pre-rendered line (it is what the Discord-less in-app
// panel always showed, and old rows have nothing else), but each row now also
// carries a machine-readable `kind` plus a `data` blob with the show,
// season, episodes and ids behind the sentence. That lets the UI filter by
// kind and deep-link to the title or torrent without parsing prose.
//
// `source` is widened from "which external system" to "who did it": 'ai' for
// LLM-driven decisions, 'human' for admin actions, 'system' for housekeeping
// and failures. Existing rows keep their 'torbox'/'rutracker' source, and
// get kind 'note' so nothing needs backfilling.
export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    alter table activity_log drop constraint activity_log_source_check;
    alter table activity_log add constraint activity_log_source_check
      check (source in ('torbox', 'rutracker', 'ai', 'human', 'system'));
    alter table activity_log add column kind text not null default 'note';
    alter table activity_log add column data jsonb;
    create index activity_log_kind_at_idx on activity_log (kind, at desc);
  `);
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  // Rows written under the new sources cannot satisfy the old constraint,
  // so fold them into 'torbox' rather than failing the rollback.
  pgm.sql(`
    drop index if exists activity_log_kind_at_idx;
    alter table activity_log drop column if exists data;
    alter table activity_log drop column if exists kind;
    update activity_log set source = 'torbox' where source in ('ai', 'human', 'system');
    alter table activity_log drop constraint activity_log_source_check;
    alter table activity_log add constraint activity_log_source_check
      check (source in ('torbox', 'rutracker'));
  `);
}
