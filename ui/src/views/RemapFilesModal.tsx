import { useState, type ReactNode } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, X } from 'lucide-react';
import { apiFetch } from '../api.js';
import { expandRule } from '../../../src/resolve/expandRule.ts';
import type { Mapping, Rule, RuleException, RuleFile } from '../../../src/resolve/types.ts';
import type { SeasonSplit } from '../../../src/resolve/splits.ts';
import type { SaveExceptionsResponse, TorrentDetails } from '../types.js';
import { highlightHomoglyphs } from '../lib/format.js';
import { LoadingState } from '../components/states.js';

// --- REMAP FILES MODAL ---
// Per-file season/episode overrides for one rule, straight from the Library:
// "this file is really S03E08", "that one belongs to season 4", "ignore this
// one". Only the rule's `exceptions` change (PUT /api/rules/:id/exceptions);
// the numbering mode, sort and start episode stay as they are, and every file
// without an override keeps following the rule. The list below is a live
// client-side expandRule() run -- the same function the server materialises
// mappings with -- so what is shown here is what Save will produce, including
// the fact that an overridden file doesn't take a position slot (remapping
// one file never shifts the others).
interface RemapFilesModalProps {
  torrentHash: string;
  ruleId: string;
  label: string;
  onClose: () => void;
  // `warning` is set when the overrides saved but rebuilding mappings failed
  // (HTTP 207), so the caller can say so instead of looking like a success.
  onSaved: (warning?: string) => void;
}

type OverrideMode = 'rule' | 'set' | 'ignore';

function modeOf(value: RuleException | undefined): OverrideMode {
  if (value === undefined) return 'rule';
  return value === 'ignore' ? 'ignore' : 'set';
}

function formatSE(season: number, episode: number): string {
  return `S${String(season).padStart(2, '0')}E${String(episode).padStart(2, '0')}`;
}

// Different parts of a split episode may share a number without clashing.
function claimKey(m: Mapping): string {
  return `${m.season}:${m.episode}:${m.part ?? ''}`;
}

export function RemapFilesModal({
  torrentHash,
  ruleId,
  label,
  onClose,
  onSaved,
}: RemapFilesModalProps) {
  const queryClient = useQueryClient();
  // Same key as the Labeller's query, so opening this after (or before) it
  // reuses the cached torrent details instead of refetching.
  const { data: details, isLoading } = useQuery({
    queryKey: ['torrentDetails', torrentHash],
    queryFn: () => apiFetch<TorrentDetails>(`/api/torrents/${torrentHash}`),
  });

  // null = untouched. Seeding from the loaded rule lazily (rather than
  // copying it into state in an effect) keeps "nothing changed" distinct from
  // "changed back to what it was", which is what disables Save.
  const [draft, setDraft] = useState<Record<string, RuleException> | null>(null);

  const save = useMutation({
    mutationFn: (exceptions: Record<string, RuleException>) =>
      apiFetch<SaveExceptionsResponse>(`/api/rules/${ruleId}/exceptions`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ exceptions }),
      }),
    onSuccess: (result) => {
      queryClient.invalidateQueries({ queryKey: ['library'] });
      queryClient.invalidateQueries({ queryKey: ['queue'] });
      queryClient.invalidateQueries({ queryKey: ['torrentDetails'] });
      onSaved(result.warning);
    },
  });

  const rule = details?.rules.find((r) => r.id === ruleId);
  const { data: splits, isLoading: splitsLoading } = useQuery({
    queryKey: ['titleSplits', rule?.title.id],
    queryFn: () => apiFetch<SeasonSplit[]>(`/api/titles/${rule?.title.id}/splits`),
    enabled: Boolean(rule),
  });

  if (isLoading || splitsLoading || !details) {
    return (
      <Shell label={label} onClose={onClose}>
        <LoadingState label="Loading files..." />
      </Shell>
    );
  }
  if (!rule) {
    return (
      <Shell label={label} onClose={onClose}>
        <p className="panel-empty">
          This rule no longer exists (it may have been edited or deleted). Close this and reopen it
          from the Library.
        </p>
      </Shell>
    );
  }

  const exceptions = draft ?? rule.exceptions;
  const videoFiles = details.files.filter((f) => f.isVideo);
  const ruleFiles: RuleFile[] = videoFiles.map((f) => ({
    id: f.id,
    path: f.rawPath,
    isVideo: f.isVideo,
  }));

  const previewRule: Rule = {
    id: rule.id,
    torrentHash,
    // expandRule only needs titleId to be non-null; the real value is
    // irrelevant to which season/episode a file resolves to.
    titleId: rule.title.id,
    season: rule.season,
    numbering: rule.numbering,
    sort: rule.sort,
    startEpisode: rule.startEpisode,
    absoluteOffset: rule.absoluteOffset,
    exceptions,
    confidence: 1.0,
    source: 'manual',
    proposalReason: null,
    queueReason: null,
    torrentName: rule.torrentName,
    releaseNumbering: rule.releaseNumbering,
  };

  let mappings: Mapping[] = [];
  let previewError: string | null = null;
  try {
    mappings = expandRule(previewRule, ruleFiles, splits ?? []);
  } catch (err) {
    previewError = err instanceof Error ? err.message : 'Could not preview this rule.';
  }
  const mappingByFile = new Map(mappings.map((m) => [m.fileId, m]));

  // Episodes claimed by more than one file in this torrent -- allowed (an
  // "8 of 13" and a "13 of 13" release legitimately overlap), but worth
  // flagging because it's the usual symptom of a remap typo.
  const claimCount = new Map<string, number>();
  for (const m of mappings) {
    const key = claimKey(m);
    claimCount.set(key, (claimCount.get(key) ?? 0) + 1);
  }

  const update = (fileId: number, value: RuleException | undefined) => {
    setDraft((prev) => {
      const next = { ...(prev ?? rule.exceptions) };
      if (value === undefined) {
        delete next[String(fileId)];
      } else {
        next[String(fileId)] = value;
      }
      return next;
    });
  };

  const overrideCount = Object.keys(exceptions).length;

  return (
    <Shell label={label} onClose={onClose}>
      <div className="modal-body">
        <p className="form-hint" style={{ margin: 0 }}>
          Season {rule.season}, <span className="mono">{rule.numbering}</span> numbering. Files left
          on "Follow rule" keep their automatic episode; an overridden or ignored file doesn't take
          a slot, so the others don't shift.
        </p>

        {previewError ? (
          <div className="banner attention">
            <AlertTriangle size={16} />
            <span>
              <strong>Preview error:</strong> {previewError}
            </span>
          </div>
        ) : null}

        <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
          {videoFiles.map((file) => {
            const value = exceptions[String(file.id)];
            const mode = modeOf(value);
            const mapping = mappingByFile.get(file.id);
            // Overrides here are the final TMDB numbers. One stored by the
            // proposal can hold the release's number instead, so the fields
            // show what it resolves to and an edit pins that.
            const shown =
              value === undefined || value === 'ignore'
                ? null
                : value.absolute || !mapping
                  ? value
                  : mapping;
            const pin = (season: number, episode: number) =>
              update(file.id, { season, episode, absolute: true });
            const shared = mapping ? (claimCount.get(claimKey(mapping)) ?? 0) : 0;

            return (
              <div
                key={file.id}
                style={{
                  border: '1px solid var(--border)',
                  borderRadius: '8px',
                  padding: '10px 12px',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '8px',
                }}
              >
                <div className="mono" style={{ fontSize: '12px', wordBreak: 'break-all' }}>
                  {highlightHomoglyphs(file.rawPath)}
                </div>

                <div
                  style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}
                >
                  {mode === 'ignore' ? (
                    <span className="badge neutral">IGNORED</span>
                  ) : mapping ? (
                    <span className="mono" style={{ color: 'var(--accent-info)', fontWeight: 600 }}>
                      {formatSE(mapping.season, mapping.episode)}
                    </span>
                  ) : (
                    <span style={{ color: 'var(--text-dim)' }}>-</span>
                  )}
                  {mode !== 'rule' ? (
                    <span className="badge info" style={{ fontSize: '10px' }}>
                      overridden
                    </span>
                  ) : null}
                  {shared > 1 ? (
                    <span className="badge attention" style={{ fontSize: '10px' }}>
                      {shared} files on this episode
                    </span>
                  ) : null}

                  <select
                    aria-label={`Mapping for ${file.rawPath}`}
                    value={mode}
                    style={{ marginLeft: 'auto' }}
                    onChange={(e) => {
                      const next = e.target.value as OverrideMode;
                      if (next === 'rule') update(file.id, undefined);
                      else if (next === 'ignore') update(file.id, 'ignore');
                      else {
                        // Start from what it currently resolves to, so fixing
                        // "E08 should be E07" is a one-field edit.
                        pin(mapping?.season ?? rule.season, mapping?.episode ?? 1);
                      }
                    }}
                  >
                    <option value="rule">Follow rule</option>
                    <option value="set">Set season/episode</option>
                    <option value="ignore">Ignore file</option>
                  </select>
                </div>

                {shown ? (
                  <div className="form-row">
                    <div className="form-group" style={{ marginBottom: 0 }}>
                      <label>Season</label>
                      <input
                        type="number"
                        min={0}
                        value={shown.season}
                        onChange={(e) => {
                          const n = parseInt(e.target.value, 10);
                          pin(Number.isNaN(n) ? rule.season : Math.max(0, n), shown.episode);
                        }}
                      />
                    </div>
                    <div className="form-group" style={{ marginBottom: 0 }}>
                      <label>Episode</label>
                      <input
                        type="number"
                        min={1}
                        value={shown.episode}
                        onChange={(e) =>
                          pin(shown.season, Math.max(1, parseInt(e.target.value, 10) || 1))
                        }
                      />
                    </div>
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>

        {save.isError ? (
          <div className="banner attention">
            <AlertTriangle size={16} />
            <span>{save.error.message}</span>
          </div>
        ) : null}
      </div>

      {/* Sticky: a torrent can have a dozen-plus files, and Save must stay
          reachable without scrolling the whole sheet to the bottom. */}
      <div
        className="modal-footer"
        style={{ position: 'sticky', bottom: 0, backgroundColor: 'var(--bg-surface)' }}
      >
        <button
          className="btn btn-secondary"
          style={{ marginRight: 'auto' }}
          disabled={overrideCount === 0 || save.isPending}
          onClick={() => setDraft({})}
          title="Clear every override on this rule"
        >
          Reset all
        </button>
        <button className="btn btn-secondary" onClick={onClose}>
          Cancel
        </button>
        <button
          className="btn btn-primary"
          disabled={draft === null || save.isPending || previewError !== null}
          onClick={() => draft && save.mutate(draft)}
        >
          {save.isPending ? 'Saving...' : 'Save'}
        </button>
      </div>
    </Shell>
  );
}

function Shell({
  label,
  onClose,
  children,
}: {
  label: string;
  onClose: () => void;
  children: ReactNode;
}) {
  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal" style={{ maxWidth: '720px' }} onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <h3 style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' }}>
            Remap files: {label}
          </h3>
          <button className="icon-btn" onClick={onClose} aria-label="Close">
            <X size={16} />
          </button>
        </div>
        {children}
      </div>
    </div>
  );
}
