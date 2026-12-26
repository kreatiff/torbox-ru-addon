import type { MigrationBuilder } from 'node-pg-migrate';

// Split episodes: some releases ship one episode as several parts ("9 выпуск
// 1 часть" / "2 часть") which TMDB/TVDB number as separate episodes, so every
// later release number is off by the parts before it. `season_splits` records
// which episodes are split (episode = the RELEASE's number); mappings are
// derived from it at rebuild time, so a split discovered late still corrects
// episodes that are already mapped.
//
// rules.release_numbering says whether a rule's numbers are the release's own
// (splits apply) or already the provider's (leave alone). Auto rules have
// always stored what the torrent name said; manual ones may have been typed
// against TMDB, so they stay untouched until a human opts them in.

export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    create table season_splits (
      title_id  uuid not null references titles(id) on delete cascade,
      season    integer not null,
      episode   integer not null,
      parts     integer not null constraint season_splits_parts_check check (parts between 1 and 9),
      separate  boolean not null default true,
      source    text not null
                  constraint season_splits_source_check check (source in ('auto', 'manual')),
      primary key (title_id, season, episode)
    );

    alter table rules add column release_numbering boolean not null default false;
    update rules set release_numbering = true where source = 'auto';

    alter table mappings add column part integer;
  `);
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    alter table mappings drop column if exists part;
    alter table rules drop column if exists release_numbering;
    drop table if exists season_splits;
  `);
}
