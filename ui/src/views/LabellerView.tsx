import { useEffect, useEffectEvent, useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import type { UseMutationResult } from '@tanstack/react-query';
import { CheckCircle, AlertTriangle, Search, RefreshCw, Sparkles } from 'lucide-react';
import { apiFetch } from '../api.js';
import { expandRule } from '../../../src/resolve/expandRule.ts';
import type { RuleFile, Mapping, Rule, RuleException } from '../../../src/resolve/types.ts';
import type { SeasonSplit } from '../../../src/resolve/splits.ts';
import type {
  TmdbSearchResult,
  SelectedShowInfo,
  TorrentDetails,
  ExistingRule,
  QueueItem,
  SaveRuleBody,
  SaveRuleResponse,
  PreviewResponse,
} from '../types.js';
import { highlightHomoglyphs, parseXizY } from '../lib/format.js';
import { confidenceChip } from '../inbox.js';
import { LoadingState } from '../components/states.js';
import { NUMBERING_OPTIONS, type NumberingMode } from '../numbering.js';

type SortMode = 'natural' | 'path';

interface InitialForm {
  season: number;
  numbering: NumberingMode;
  sort: SortMode;
  startEpisode: number;
  absoluteOffset: number | null;
  exceptions: Record<string, RuleException>;
  // Whether the numbers are the release's own, so that split episodes
  // ("9 выпуск 1/2 часть") move the ones after them.
  releaseNumbering: boolean;
  selectedShow: SelectedShowInfo | null;
  searchQuery: string;
}

// Where the form starts, in priority order: the rule being edited, then the
// server's proposal for this queue item (so "accept" is one click, not a trip
// through the AI preview), then a guess from the torrent name.
function deriveInitialForm(
  details: TorrentDetails,
  editingRule: ExistingRule | undefined,
  proposal: QueueItem['proposal'] | null | undefined,
): InitialForm {
  if (editingRule) {
    return {
      season: editingRule.season,
      numbering: editingRule.numbering,
      sort: editingRule.sort,
      startEpisode: editingRule.startEpisode,
      absoluteOffset: editingRule.absoluteOffset,
      exceptions: editingRule.exceptions,
      releaseNumbering: editingRule.releaseNumbering,
      selectedShow: {
        titleId: editingRule.title.id,
        tmdbId: editingRule.title.tmdbId,
        nameRu: editingRule.title.nameRu,
        nameEn: editingRule.title.nameEn,
        year: editingRule.title.year,
        posterUrl: editingRule.title.posterUrl,
      },
      searchQuery: editingRule.title.nameRu,
    };
  }
  if (proposal) {
    return {
      season: proposal.proposedSeason,
      numbering: proposal.numbering,
      sort: proposal.sort,
      startEpisode: proposal.startEpisode,
      absoluteOffset: proposal.absoluteOffset,
      exceptions: proposal.exceptions,
      releaseNumbering: proposal.releaseNumbering,
      selectedShow:
        proposal.titleId && proposal.title
          ? {
              titleId: proposal.titleId,
              tmdbId: proposal.title.tmdbId,
              nameRu: proposal.title.nameRu,
              nameEn: proposal.title.nameEn,
              year: proposal.title.year,
              posterUrl: proposal.title.posterUrl,
            }
          : null,
      searchQuery: proposal.title?.nameRu ?? proposal.proposedTitle,
    };
  }
  const name = details.rawNameAtIngest.replace(/\[.*?\]/g, '').trim();
  const seasonMatch = name.match(/(\d+)\s*(сезон|season)/i);
  return {
    season: seasonMatch?.[1] ? parseInt(seasonMatch[1], 10) : 1,
    numbering: 'sequential',
    sort: 'natural',
    startEpisode: 1,
    absoluteOffset: null,
    exceptions: {},
    releaseNumbering: true,
    selectedShow: null,
    searchQuery: seasonMatch ? name.replace(seasonMatch[0], '').trim() : name,
  };
}

// --- LABELLER VIEW ---
// The rule editor. It is used in two places: inline in the Inbox (a fresh rule
// for a queued torrent, "Accept and next") and as a full page reached from the
// Library's Edit button (changing an existing rule). Same form either way.
interface LabellerViewProps {
  hash: string | null;
  details: TorrentDetails | undefined;
  isLoading: boolean;
  saveRule: UseMutationResult<SaveRuleResponse, Error, SaveRuleBody>;
  // The rule being edited (from the Library view), if any -- null for a
  // fresh rule started from the Inbox.
  initialRuleId: string | null;
  // The server's proposal for this torrent, when it came from the Inbox.
  proposal?: QueueItem['proposal'] | null;
  skipLabel?: string;
  acceptLabel?: string;
  onCancel: () => void;
}
export function LabellerView(props: LabellerViewProps) {
  const { details, isLoading, hash } = props;
  if (isLoading || !details || !hash) return <LoadingState label="Loading files..." />;
  // Split in two so the form's initial state can be derived once from
  // `details` at mount (see deriveInitialForm) instead of being patched in
  // during render after an early return.
  return <LabellerForm {...props} hash={hash} details={details} />;
}

function LabellerForm({
  hash,
  details,
  saveRule,
  initialRuleId,
  proposal,
  skipLabel = 'Cancel',
  acceptLabel,
  onCancel,
}: LabellerViewProps & { hash: string; details: TorrentDetails }) {
  const editingRule = initialRuleId ? details.rules.find((r) => r.id === initialRuleId) : undefined;
  const [init] = useState(() => deriveInitialForm(details, editingRule, proposal));

  const [searchQuery, setSearchQuery] = useState(init.searchQuery);
  const [searchResults, setSearchResults] = useState<TmdbSearchResult[]>([]);
  const [isSearching, setIsSearching] = useState(false);
  const [selectedShow, setSelectedShow] = useState<SelectedShowInfo | null>(init.selectedShow);
  // The search box is the whole show picker when nothing is chosen, and is
  // hidden behind "Change show" once a show is.
  const [pickerOpen, setPickerOpen] = useState(init.selectedShow === null);
  const [season, setSeason] = useState(init.season);
  const [numberingMode, setNumberingMode] = useState<NumberingMode>(init.numbering);
  const [sortMode, setSortMode] = useState<SortMode>(init.sort);
  const [startEpisode, setStartEpisode] = useState(init.startEpisode);
  const [absoluteOffset, setAbsoluteOffset] = useState<number | null>(init.absoluteOffset);
  const [exceptions, setExceptions] = useState<Record<string, RuleException>>(init.exceptions);
  const [releaseNumbering, setReleaseNumbering] = useState(init.releaseNumbering);
  const { data: knownSplits } = useQuery({
    queryKey: ['titleSplits', selectedShow?.titleId],
    queryFn: () => apiFetch<SeasonSplit[]>(`/api/titles/${selectedShow?.titleId}/splits`),
    enabled: Boolean(selectedShow?.titleId),
  });
  const [showAllFiles, setShowAllFiles] = useState(false);
  // Inline replacements for the old alert() calls: an alert blocks the page
  // and, on a phone, is easy to dismiss without reading.
  const [formError, setFormError] = useState<string | null>(null);

  // Last "Ask the AI" result, shown as a reasoning banner. Nothing is saved
  // until Accept; every field it fills in stays editable.
  const [lastPreview, setLastPreview] = useState<PreviewResponse | null>(null);
  const previewWithAi = useMutation({
    mutationFn: () =>
      apiFetch<PreviewResponse>(`/api/torrents/${hash}/preview`, { method: 'POST' }),
    onSuccess: (data) => {
      setFormError(null);
      setLastPreview(data);
      setSeason(data.proposal.season);
      setNumberingMode(data.proposal.numbering);
      setSortMode(data.proposal.sort);
      setStartEpisode(data.proposal.startEpisode);
      setAbsoluteOffset(data.proposal.absoluteOffset);
      setExceptions(data.proposal.exceptions);
      setReleaseNumbering(data.proposal.releaseNumbering);
      setSelectedShow(
        data.title
          ? {
              titleId: data.title.id,
              tmdbId: data.title.tmdbId,
              nameRu: data.title.nameRu,
              nameEn: data.title.nameEn,
              year: data.title.year,
              posterUrl: data.title.posterUrl,
            }
          : null,
      );
      setPickerOpen(!data.title);
    },
    onError: (err) => {
      setLastPreview(null);
      setFormError(`The AI could not suggest a mapping: ${err.message}`);
    },
  });

  const triggerSearch = async (query: string) => {
    if (!query.trim()) return;
    setIsSearching(true);
    setFormError(null);
    try {
      setSearchResults(
        await apiFetch<TmdbSearchResult[]>(`/api/titles/search?query=${encodeURIComponent(query)}`),
      );
    } catch (err) {
      setFormError(`Show search failed: ${err instanceof Error ? err.message : 'unknown error'}`);
    } finally {
      setIsSearching(false);
    }
  };

  const videoFiles = details.files.filter((f) => f.isVideo);

  // Client-side expandRule gives the live preview. It is the same pure
  // function the server runs, so what is shown is what will be saved.
  const rule: Rule = {
    id: 'preview-rule',
    torrentHash: hash,
    titleId: selectedShow?.tmdbId ? String(selectedShow.tmdbId) : 'placeholder-title',
    season,
    numbering: numberingMode,
    sort: sortMode,
    startEpisode,
    absoluteOffset,
    exceptions,
    confidence: 1.0,
    source: 'manual',
    proposalReason: null,
    queueReason: null,
    torrentName: details.rawNameAtIngest,
    releaseNumbering,
  };
  const ruleFiles: RuleFile[] = videoFiles.map((f) => ({
    id: f.id,
    path: f.rawPath,
    isVideo: f.isVideo,
  }));
  let previewMappings: Mapping[] = [];
  let previewError: string | null = null;
  try {
    previewMappings = expandRule(rule, ruleFiles, knownSplits ?? []);
  } catch (err) {
    previewError = err instanceof Error ? err.message : 'Error executing rule preview.';
  }

  const xizY = parseXizY(details.rawNameAtIngest);
  const ignoredCount = Object.values(exceptions).filter((v) => v === 'ignore').length;
  const activeFilesCount = videoFiles.length - ignoredCount;
  const fileCountWarning = xizY && activeFilesCount !== xizY.x;

  const handleSubmit = () => {
    if (saveRule.isPending) return;
    if (!selectedShow) {
      setFormError('Pick a show before saving.');
      setPickerOpen(true);
      return;
    }
    setFormError(null);
    saveRule.mutate({
      ruleId: initialRuleId ?? undefined,
      torrentHash: hash,
      season,
      numbering: numberingMode,
      sort: sortMode,
      startEpisode,
      absoluteOffset,
      exceptions,
      releaseNumbering,
      // A titleId carried over from the proposal or an edit (show unchanged)
      // skips re-resolving external ids from TMDB server-side; a fresh pick
      // from search always goes through `title` instead.
      ...(selectedShow.titleId
        ? { titleId: selectedShow.titleId }
        : {
            title: {
              tmdbId: selectedShow.tmdbId,
              nameRu: selectedShow.nameRu,
              nameEn: selectedShow.nameEn,
              year: selectedShow.year,
              posterUrl: selectedShow.posterUrl,
            },
          }),
    });
  };

  // Ctrl/Cmd+Enter saves from anywhere in the form, including inside a number
  // input where plain Enter would do nothing useful. useEffectEvent keeps the
  // listener registered once while always calling the latest handleSubmit.
  const onShortcutSubmit = useEffectEvent(handleSubmit);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        onShortcutSubmit();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const setException = (
    fileId: number,
    value: 'none' | 'ignore' | 'custom',
    customEp?: number,
    extra: { part?: number | undefined; absolute?: true | undefined } = {},
  ) => {
    setExceptions((prev) => {
      const copy = { ...prev };
      if (value === 'none') {
        delete copy[String(fileId)];
      } else if (value === 'ignore') {
        copy[String(fileId)] = 'ignore';
      } else if (value === 'custom' && customEp !== undefined) {
        copy[String(fileId)] = {
          season,
          episode: customEp,
          ...(extra.part ? { part: extra.part } : {}),
          ...(extra.absolute ? { absolute: true } : {}),
        };
      }
      return copy;
    });
  };

  const selectedNumbering = NUMBERING_OPTIONS.find((o) => o.value === numberingMode);
  const matchedCount = previewMappings.length;
  const lastEpisode = previewMappings.reduce((max, m) => Math.max(max, m.episode), 0);
  const firstEpisode = previewMappings.reduce((min, m) => Math.min(min, m.episode), Infinity);
  const PREVIEW_COLLAPSED = 6;
  const shownFiles = showAllFiles ? videoFiles : videoFiles.slice(0, PREVIEW_COLLAPSED);
  const chip =
    proposal && selectedShow?.titleId === proposal.titleId
      ? confidenceChip(proposal.confidence)
      : null;
  const saveLabel = saveRule.isPending
    ? 'Saving...'
    : (acceptLabel ?? (editingRule ? 'Save changes' : 'Save rule'));

  return (
    <div className="editor">
      <div className="editor-scroll">
        {formError && (
          <div className="banner danger" style={{ marginBottom: 0 }}>
            <AlertTriangle size={16} />
            <span>{formError}</span>
          </div>
        )}

        <div className="editor-section">
          <span className="editor-label">
            Torrent name
            {editingRule && <span className="badge info">Editing season {editingRule.season}</span>}
          </span>
          <div className="mono editor-raw">{highlightHomoglyphs(details.rawNameAtIngest)}</div>
        </div>

        {/* Which show */}
        <div className="editor-section">
          {selectedShow && (
            <div className="show-card">
              {selectedShow.posterUrl ? (
                <img src={selectedShow.posterUrl} alt="" className="show-card-poster" />
              ) : (
                <div className="show-card-poster show-card-poster-empty" aria-hidden="true">
                  {selectedShow.nameRu.charAt(0)}
                </div>
              )}
              <div className="show-card-body">
                {proposal && chip && (
                  <span className="show-card-ai">
                    <Sparkles size={13} /> AI suggestion
                  </span>
                )}
                <h3>{selectedShow.nameRu}</h3>
                <p>
                  {[selectedShow.nameEn, selectedShow.year].filter(Boolean).join(' · ') ||
                    'No original title or year'}
                </p>
                {proposal && chip && proposal.why && (
                  <p className="show-card-why">Why: {proposal.why}</p>
                )}
              </div>
              <div className="show-card-side">
                {chip && <span className={`badge ${chip.variant}`}>{chip.label}</span>}
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={() => setPickerOpen((open) => !open)}
                >
                  Change show
                </button>
              </div>
            </div>
          )}

          {pickerOpen && (
            <div className="form-group" style={{ position: 'relative', marginBottom: 0 }}>
              <label htmlFor="show-search">
                {selectedShow ? 'Search for another show' : 'Find the show'}
              </label>
              <div style={{ display: 'flex', gap: '8px' }}>
                <input
                  id="show-search"
                  type="text"
                  placeholder="Search in Russian or English..."
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  onKeyDown={(e) =>
                    e.key === 'Enter' && !e.ctrlKey && !e.metaKey && triggerSearch(searchQuery)
                  }
                />
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={() => triggerSearch(searchQuery)}
                  aria-label="Search"
                >
                  {isSearching ? <RefreshCw className="spin" size={16} /> : <Search size={16} />}
                </button>
              </div>
              {searchResults.length > 0 && (
                <div className="dropdown-panel">
                  {searchResults.map((show) => (
                    <div
                      key={show.tmdbId}
                      className="dropdown-panel-item"
                      onClick={() => {
                        // A fresh pick, never a stale titleId from the
                        // previously selected show -- the server resolves or
                        // creates the title from tmdbId.
                        setSelectedShow({
                          tmdbId: show.tmdbId,
                          nameRu: show.nameRu,
                          nameEn: show.nameEn,
                          year: show.year,
                          posterUrl: show.posterUrl,
                        });
                        setSearchResults([]);
                        setPickerOpen(false);
                        setFormError(null);
                      }}
                    >
                      {show.posterUrl ? (
                        <img
                          src={show.posterUrl}
                          alt=""
                          style={{ width: 30, height: 45, objectFit: 'cover', borderRadius: 4 }}
                        />
                      ) : (
                        <div
                          style={{
                            width: 30,
                            height: 45,
                            backgroundColor: 'var(--bg-main)',
                            borderRadius: 4,
                          }}
                        />
                      )}
                      <div>
                        <div style={{ fontSize: 13, fontWeight: 600 }}>{show.nameRu}</div>
                        <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                          {show.nameEn} {show.year ? `(${show.year})` : ''}
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>

        {lastPreview && (
          <div
            className={`banner ${lastPreview.tier === 'commit' ? 'success' : 'attention'}`}
            style={{ marginBottom: 0 }}
          >
            {lastPreview.tier === 'commit' ? (
              <CheckCircle size={16} />
            ) : (
              <AlertTriangle size={16} />
            )}
            <span>
              <strong>
                AI ({lastPreview.tier === 'commit' ? 'confident' : 'needs your review'}):
              </strong>{' '}
              {lastPreview.reasoning}
            </span>
          </div>
        )}

        {/* How episodes are numbered */}
        <div className="editor-section">
          <span className="editor-label">How are episodes numbered?</span>
          <div className="editor-numbers">
            <label className="number-field">
              <span>Season</span>
              <input
                type="number"
                min={1}
                value={season}
                onChange={(e) => setSeason(parseInt(e.target.value, 10) || 1)}
              />
            </label>
            <label className="number-field">
              <span>
                {numberingMode === 'continuous' ? 'First file is episode' : 'Start at episode'}
              </span>
              <input
                type="number"
                min={1}
                value={startEpisode}
                onChange={(e) => setStartEpisode(parseInt(e.target.value, 10) || 1)}
              />
            </label>
            {numberingMode === 'continuous' && (
              <label className="number-field">
                <span>Subtract</span>
                <input
                  type="number"
                  value={absoluteOffset ?? ''}
                  placeholder="e.g. 12"
                  onChange={(e) => {
                    const val = parseInt(e.target.value, 10);
                    setAbsoluteOffset(isNaN(val) ? null : val);
                  }}
                />
              </label>
            )}
            <label className="number-field">
              <span>Sort files by</span>
              <select value={sortMode} onChange={(e) => setSortMode(e.target.value as SortMode)}>
                <option value="natural">Name (1, 2, 10)</option>
                <option value="path">Folder path</option>
              </select>
            </label>
          </div>
          <div className="segmented" role="radiogroup" aria-label="Numbering">
            {NUMBERING_OPTIONS.map((o) => (
              <label key={o.value} className="segmented-option">
                <input
                  type="radio"
                  name="numbering"
                  value={o.value}
                  checked={numberingMode === o.value}
                  onChange={() => setNumberingMode(o.value)}
                />
                <span>{o.label}</span>
              </label>
            ))}
          </div>
          <p className="editor-hint">{selectedNumbering?.hint}</p>
          <label className="split-toggle">
            <input
              type="checkbox"
              checked={releaseNumbering}
              onChange={(e) => setReleaseNumbering(e.target.checked)}
            />
            <span>
              Use the release&apos;s episode numbers
              <span className="editor-hint">
                Episodes after a split one (part 1, part 2) are moved up to match TMDB. Turn off if
                the numbers here are already TMDB&apos;s.
              </span>
            </span>
          </label>
        </div>

        {/* Live preview, also where per-file overrides live */}
        <div className="editor-section">
          <div className="preview-head">
            <span className="editor-label" style={{ margin: 0 }}>
              {previewError
                ? 'Preview'
                : `Preview: ${matchedCount} of ${videoFiles.length} files mapped${
                    matchedCount > 0
                      ? ` (S${String(season).padStart(2, '0')}E${String(firstEpisode).padStart(2, '0')} to E${String(lastEpisode).padStart(2, '0')})`
                      : ''
                  }`}
            </span>
            {xizY && (
              <span className={`badge ${fileCountWarning ? 'attention' : 'success'}`}>
                {fileCountWarning
                  ? `Name says ${xizY.x} из ${xizY.y}, found ${activeFilesCount}`
                  : `Matches "${xizY.x} из ${xizY.y}"`}
              </span>
            )}
          </div>
          {previewError ? (
            <div className="banner danger" style={{ marginBottom: 0 }}>
              <AlertTriangle size={16} />
              <span>{previewError}</span>
            </div>
          ) : (
            <div className="preview-list">
              {shownFiles.map((file) => {
                const resolved = previewMappings.find((m) => m.fileId === file.id);
                const exceptionVal = exceptions[String(file.id)];
                return (
                  <div key={file.id} className="preview-row">
                    <span className="mono preview-file">{highlightHomoglyphs(file.rawPath)}</span>
                    <span className="preview-episode">
                      {resolved ? (
                        <span
                          className="mono"
                          style={{ color: 'var(--accent-info)', fontWeight: 600 }}
                        >
                          S{String(resolved.season).padStart(2, '0')}E
                          {String(resolved.episode).padStart(2, '0')}
                          {resolved.part ? ` part ${resolved.part}` : ''}
                        </span>
                      ) : exceptionVal === 'ignore' ? (
                        <span className="badge neutral">Skipped</span>
                      ) : (
                        <span style={{ color: 'var(--text-muted)' }}>Not mapped</span>
                      )}
                    </span>
                    <span className="preview-override">
                      <select
                        aria-label={`Override for ${file.rawPath}`}
                        value={
                          exceptionVal === undefined
                            ? 'none'
                            : exceptionVal === 'ignore'
                              ? 'ignore'
                              : 'custom'
                        }
                        onChange={(e) => {
                          const val = e.target.value;
                          if (val === 'none') setException(file.id, 'none');
                          else if (val === 'ignore') setException(file.id, 'ignore');
                          else setException(file.id, 'custom', 1);
                        }}
                      >
                        <option value="none">Automatic</option>
                        <option value="ignore">Skip this file</option>
                        <option value="custom">Set episode</option>
                      </select>
                      {typeof exceptionVal === 'object' && exceptionVal !== null && (
                        <>
                          <input
                            type="number"
                            min={1}
                            aria-label="Episode number"
                            value={exceptionVal.episode}
                            onChange={(e) =>
                              setException(
                                file.id,
                                'custom',
                                parseInt(e.target.value, 10) || 1,
                                exceptionVal,
                              )
                            }
                            style={{ width: 72 }}
                          />
                          {releaseNumbering && !exceptionVal.absolute && (
                            <input
                              type="number"
                              min={1}
                              max={9}
                              aria-label="Part"
                              title="Part of a split episode. Leave empty to read it from the file name."
                              placeholder="part"
                              value={exceptionVal.part ?? ''}
                              onChange={(e) =>
                                setException(file.id, 'custom', exceptionVal.episode, {
                                  part: parseInt(e.target.value, 10) || undefined,
                                })
                              }
                              style={{ width: 64 }}
                            />
                          )}
                        </>
                      )}
                    </span>
                  </div>
                );
              })}
              {videoFiles.length > PREVIEW_COLLAPSED && (
                <button
                  type="button"
                  className="preview-more"
                  onClick={() => setShowAllFiles((v) => !v)}
                >
                  {showAllFiles ? 'Show fewer files' : `Show all ${videoFiles.length} files`}
                </button>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Always visible: no scrolling past the preview to find Save */}
      <div className="editor-actions">
        <div className="editor-actions-left">
          <button type="button" className="btn btn-secondary" onClick={onCancel}>
            {skipLabel}
          </button>
          <button
            type="button"
            className="btn btn-secondary"
            onClick={() => previewWithAi.mutate()}
            disabled={previewWithAi.isPending}
            title="Asks the AI for a fresh suggestion and fills in the form. Nothing is saved until you accept."
          >
            <Sparkles size={14} />
            {previewWithAi.isPending ? 'Asking... (up to a minute)' : 'Ask AI again'}
          </button>
        </div>
        <button
          type="button"
          className="btn btn-primary btn-large"
          onClick={handleSubmit}
          disabled={saveRule.isPending}
        >
          {saveLabel}
          <kbd className="kbd-hint">Ctrl Enter</kbd>
        </button>
      </div>
    </div>
  );
}
