import { useState } from 'react';
import { AlertTriangle, ArrowLeft, Pencil } from 'lucide-react';
import type { LibraryItem, TitleRecord } from '../types.js';
import {
  formatEpisodes,
  overlapsByRule,
  summariseShow,
  type EpisodeCell,
  type SeasonSummary,
} from '../library.js';
import { SeasonSplits } from '../components/SeasonSplits.js';
import { NUMBERING_OPTIONS } from '../numbering.js';

// One show: pick a season, see every episode as a tappable square, see which
// torrents supply them. Replaces the card that put all of this (plus
// provider ids and raw hashes) into one tall column per show.

interface Props {
  show: LibraryItem;
  onBack: () => void;
  onEditRule: (torrentHash: string, ruleId: string) => void;
  onRemapRule: (torrentHash: string, ruleId: string, label: string) => void;
  onEditTitle: (title: TitleRecord) => void;
}

function seasonSummaryText(s: SeasonSummary): string {
  return s.total !== null ? `${s.mapped} of ${s.total} episodes` : `${s.mapped} episodes`;
}

function stateLabel(c: EpisodeCell): string {
  switch (c.state) {
    case 'missing':
      return 'Missing';
    case 'duplicate':
      return `${c.files.length} files map here`;
    case 'extra':
      return 'Not on the provider list';
    case 'mapped':
      return 'In your Library';
  }
}

export function LibraryShowView({ show, onBack, onEditRule, onRemapRule, onEditTitle }: Props) {
  const summary = summariseShow(show);
  // Open on the season that needs attention, otherwise the newest one.
  const initial =
    summary.seasons.find((s) => s.duplicates.length + s.extras.length > 0) ??
    summary.seasons[summary.seasons.length - 1];
  const [seasonNo, setSeasonNo] = useState<number | null>(initial?.number ?? null);
  const [picked, setPicked] = useState<number | null>(null);

  const season = summary.seasons.find((s) => s.number === seasonNo) ?? initial;
  const ruleNames = new Map(
    (season?.season.rules ?? []).map((r) => [
      r.id,
      r.torrentName ?? `torrent ${r.torrentHash.slice(0, 8)}`,
    ]),
  );
  const overlaps = overlapsByRule(season?.season.rules ?? []);
  const pickedCell = season?.cells.find((c) => c.episode === picked) ?? null;
  const pickedRuleIds = new Set(pickedCell?.sources.map((src) => src.ruleId) ?? []);
  const poster = show.posterUrl ?? show.kinopoiskPosterUrl;
  const providers = [
    ['TMDB', show.tmdbId],
    ['IMDb', show.imdbId],
    ['TVDB', show.tvdbId],
  ] as const;

  return (
    <>
      <div className="view-header">
        <button className="btn btn-secondary" onClick={onBack}>
          <ArrowLeft size={14} /> Library
        </button>
      </div>
      <div className="view-body show-page">
        <header className="show-head">
          {poster ? (
            <img src={poster} alt="" className="show-poster" />
          ) : (
            <div className="show-poster shelf-poster-empty" aria-hidden="true">
              {show.nameRu.slice(0, 1)}
            </div>
          )}
          <div className="show-head-text">
            <h2>{show.nameRu}</h2>
            <p className="show-sub">
              {[show.nameEn, show.year].filter((v) => v !== null && v !== '').join(' · ')}
            </p>
            <div className="show-providers">
              {providers.map(([label, value]) => (
                <span
                  key={label}
                  className={`badge ${value ? 'success' : 'neutral'}`}
                  title={value ? `${label} id ${value}` : `No ${label} id`}
                >
                  {label}
                  {value ? '' : ' missing'}
                </span>
              ))}
            </div>
            <button
              className="btn btn-secondary show-edit"
              onClick={() =>
                onEditTitle({
                  id: show.id,
                  nameRu: show.nameRu,
                  nameEn: show.nameEn,
                  year: show.year,
                  posterUrl: show.posterUrl,
                  kinopoiskPosterUrl: show.kinopoiskPosterUrl,
                  aliases: show.aliases,
                  imdbId: show.imdbId,
                  tmdbId: show.tmdbId,
                  tvdbId: show.tvdbId,
                })
              }
            >
              <Pencil size={14} /> Edit details
            </button>
          </div>
        </header>

        {!season ? (
          <p className="panel-empty">No episodes are mapped for this show yet.</p>
        ) : (
          <>
            <div className="filter-chips" role="tablist" aria-label="Seasons">
              {summary.seasons.map((s) => {
                const bad = s.duplicates.length + s.extras.length > 0;
                return (
                  <button
                    key={s.number}
                    role="tab"
                    type="button"
                    aria-selected={s.number === season.number}
                    className={`filter-chip ${s.number === season.number ? 'active' : ''}`}
                    onClick={() => {
                      setSeasonNo(s.number);
                      setPicked(null);
                    }}
                  >
                    Season {s.number}
                    {bad && <AlertTriangle size={12} aria-label="needs a look" />}
                  </button>
                );
              })}
            </div>

            <section className="show-section">
              <div className="show-section-head">
                <h3>{seasonSummaryText(season)}</h3>
                <div className="show-flags">
                  {season.missing.length > 0 && (
                    <span className="badge info">{season.missing.length} missing</span>
                  )}
                  {season.duplicates.length > 0 && (
                    <span className="badge attention">{season.duplicates.length} doubled</span>
                  )}
                  {season.extras.length > 0 && (
                    <span className="badge attention">{season.extras.length} extra</span>
                  )}
                  {season.missing.length + season.duplicates.length + season.extras.length ===
                    0 && <span className="badge success">Complete</span>}
                </div>
              </div>
              <div className="ep-grid">
                {season.cells.map((c) => (
                  <button
                    key={c.episode}
                    type="button"
                    className={`ep-cell ${c.state} ${picked === c.episode ? 'picked' : ''}`}
                    aria-pressed={picked === c.episode}
                    aria-label={`Episode ${c.episode}: ${stateLabel(c)}`}
                    onClick={() => setPicked(picked === c.episode ? null : c.episode)}
                  >
                    {c.episode}
                    {(c.state === 'duplicate' || c.state === 'extra') && (
                      <AlertTriangle size={11} className="ep-flag" aria-hidden="true" />
                    )}
                  </button>
                ))}
              </div>
              <div className="ep-detail" aria-live="polite">
                {pickedCell ? (
                  <>
                    <strong>
                      Episode {pickedCell.episode}: {stateLabel(pickedCell)}
                    </strong>
                    {pickedCell.sources.map((src, i) => (
                      // Index key on purpose: two torrents can carry
                      // identically named files, so the path is not unique and
                      // duplicate keys made React keep stale rows.
                      <span key={i} className="ep-source">
                        <span className="mono ep-file">{src.path}</span>
                        {src.part !== null && <span className="ep-from">Part {src.part}</span>}
                        <span className="ep-from">
                          from {ruleNames.get(src.ruleId) ?? 'an unknown torrent'}
                        </span>
                      </span>
                    ))}
                  </>
                ) : (
                  <span className="ep-legend">
                    Tap an episode to see its file. Blue is in your Library, dashed is missing,
                    amber needs a look.
                  </span>
                )}
              </div>
            </section>

            <SeasonSplits
              key={`${show.id}:${season.number}`}
              titleId={show.id}
              season={season.number}
              splits={season.season.splits}
            />

            <section className="show-section">
              <h3>Where these episodes come from</h3>
              <ul className="source-list">
                {season.season.rules.map((rule) => {
                  const mode = NUMBERING_OPTIONS.find((o) => o.value === rule.numbering);
                  const overlap = (overlaps.get(rule.id) ?? []).filter((e) =>
                    season.duplicates.includes(e),
                  );
                  const mapsPicked = pickedRuleIds.has(rule.id);
                  return (
                    <li key={rule.id} className={`source-row ${mapsPicked ? 'highlight' : ''}`}>
                      <div className="source-text">
                        <span className="source-name" title={rule.torrentHash}>
                          {rule.torrentName ?? `Torrent ${rule.torrentHash.slice(0, 8)}`}
                        </span>
                        <span className="source-meta">
                          {rule.episodes.length > 0
                            ? `Episodes ${formatEpisodes(rule.episodes)}`
                            : 'No episodes mapped'}{' '}
                          · {mode?.label ?? rule.numbering} ·{' '}
                          {rule.source === 'manual' ? 'Set by you' : 'Automatic'}
                        </span>
                        {overlap.length > 0 && (
                          <span className="source-warn">
                            Also claimed by another torrent: episodes {formatEpisodes(overlap)}
                          </span>
                        )}
                        {mapsPicked && pickedCell && (
                          <span className="source-warn">Maps episode {pickedCell.episode}</span>
                        )}
                      </div>
                      <div className="source-actions">
                        <button
                          className="btn btn-secondary"
                          title="Fix which season and episode individual files play as"
                          onClick={() =>
                            onRemapRule(
                              rule.torrentHash,
                              rule.id,
                              `${show.nameRu} S${season.number}`,
                            )
                          }
                        >
                          Fix files
                        </button>
                        <button
                          className="btn btn-secondary"
                          onClick={() => onEditRule(rule.torrentHash, rule.id)}
                        >
                          Edit rule
                        </button>
                      </div>
                    </li>
                  );
                })}
              </ul>
            </section>
          </>
        )}
      </div>
    </>
  );
}
