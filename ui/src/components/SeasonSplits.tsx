import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { X } from 'lucide-react';
import { apiFetch } from '../api.js';
import type { SeasonSplit } from '../../../src/resolve/splits.ts';

// Which release episodes come out in several parts. Mostly learned from the
// names of torrents in the Library; editable for when the guess is wrong.
interface Props {
  titleId: string;
  season: number;
  splits: SeasonSplit[];
}

export function SeasonSplits({ titleId, season, splits }: Props) {
  const queryClient = useQueryClient();
  const [draft, setDraft] = useState<SeasonSplit[] | null>(null);
  const save = useMutation({
    mutationFn: (rows: SeasonSplit[]) =>
      apiFetch<{ success: boolean }>(`/api/titles/${titleId}/seasons/${season}/splits`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          splits: rows.map(({ episode, parts, separate }) => ({ episode, parts, separate })),
        }),
      }),
    onSuccess: () => {
      setDraft(null);
      queryClient.invalidateQueries({ queryKey: ['library'] });
      queryClient.invalidateQueries({ queryKey: ['titleSplits'] });
      queryClient.invalidateQueries({ queryKey: ['feed'] });
    },
  });

  const update = (index: number, patch: Partial<SeasonSplit>) =>
    setDraft((rows) => rows && rows.map((row, i) => (i === index ? { ...row, ...patch } : row)));

  if (!draft) {
    return (
      <section className="show-section">
        <div className="show-section-head">
          <h3>Split episodes</h3>
          <button
            className="btn btn-secondary"
            aria-label={`Edit split episodes for season ${season}`}
            onClick={() => setDraft(splits)}
          >
            Edit splits
          </button>
        </div>
        {splits.length === 0 ? (
          <p className="editor-hint">None. Add one if a release came out as part 1 and part 2.</p>
        ) : (
          <div className="show-flags">
            {splits.map((s) => (
              <span
                key={s.episode}
                className="badge neutral"
                title={
                  s.separate
                    ? 'TMDB numbers each part, so later episodes move up'
                    : 'TMDB lists this once; all parts share one episode'
                }
              >
                Release episode {s.episode}: {s.parts} parts{s.separate ? '' : ', shared'}
              </span>
            ))}
          </div>
        )}
      </section>
    );
  }

  const hasDuplicate = new Set(draft.map((s) => s.episode)).size !== draft.length;
  const nextEpisode = draft.reduce((max, s) => Math.max(max, s.episode), 0) + 1;

  return (
    <section className="show-section">
      <div className="show-section-head">
        <h3>Split episodes</h3>
      </div>
      {draft.map((row, i) => (
        <div key={i} className="split-row">
          <label className="number-field">
            <span>Release episode</span>
            <input
              type="number"
              min={1}
              value={row.episode}
              onChange={(e) => update(i, { episode: parseInt(e.target.value, 10) || 1 })}
            />
          </label>
          <label className="number-field">
            <span>Parts</span>
            <input
              type="number"
              min={2}
              max={9}
              value={row.parts}
              onChange={(e) =>
                update(i, { parts: Math.min(9, Math.max(2, parseInt(e.target.value, 10) || 2)) })
              }
            />
          </label>
          <label className="split-toggle">
            <input
              type="checkbox"
              checked={row.separate}
              onChange={(e) => update(i, { separate: e.target.checked })}
            />
            <span>TMDB numbers each part</span>
          </label>
          <button
            className="icon-btn icon-btn-neutral"
            aria-label={`Remove split for episode ${row.episode}`}
            onClick={() => setDraft(draft.filter((_, j) => j !== i))}
          >
            <X size={14} />
          </button>
        </div>
      ))}
      {hasDuplicate && (
        <p className="editor-hint split-error">Each episode can only be listed once.</p>
      )}
      {save.isError && (
        <p className="editor-hint split-error">Could not save: {save.error.message}</p>
      )}
      <div className="split-actions">
        <button
          className="btn btn-secondary"
          onClick={() =>
            setDraft([...draft, { season, episode: nextEpisode, parts: 2, separate: true }])
          }
        >
          Add split
        </button>
        <button className="btn btn-secondary" onClick={() => setDraft(null)}>
          Cancel
        </button>
        <button
          className="btn btn-primary"
          disabled={save.isPending || hasDuplicate}
          onClick={() => save.mutate(draft)}
        >
          {save.isPending ? 'Saving...' : 'Save splits'}
        </button>
      </div>
    </section>
  );
}
