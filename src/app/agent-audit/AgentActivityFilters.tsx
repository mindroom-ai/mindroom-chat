import { useId, type KeyboardEvent } from 'react';
import { Button, Text } from 'folds';
import {
  ACTION_CATEGORIES,
  ACTION_STATUSES,
  isActionCategory,
  isActionStatus,
  type AgentActionFilters,
} from './agentAuditTypes';
import { auditStrings as s, categoryLabels, statusLabels } from './strings';
import * as css from './agentAudit.css';

type Props = {
  origins: string[];
  origin?: string;
  selectOrigin: (origin: string) => void;
  rooms: { value: string; label: string }[];
  draft: AgentActionFilters;
  update: (patch: Partial<AgentActionFilters>) => void;
  applyText: () => void;
  filterError?: string;
  reset: () => void;
  refresh: () => void;
  refreshDisabled: boolean;
};

export function AgentActivityFilters({
  origins,
  origin,
  selectOrigin,
  rooms,
  draft,
  update,
  applyText,
  filterError,
  reset,
  refresh,
  refreshDisabled,
}: Props) {
  const errorId = useId();
  const applyOnEnter = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key !== 'Enter' || event.nativeEvent.isComposing) return;
    event.preventDefault();
    applyText();
  };
  return (
    <form
      aria-label={s.filters}
      className={css.Filters}
      onSubmit={(event) => {
        event.preventDefault();
        applyText();
      }}
    >
      <div className={css.FilterGrid}>
        {origins.length > 1 && (
          <label className={css.Field}>
            {s.server}
            <select
              className={css.Control}
              value={origin}
              onChange={(event) => selectOrigin(event.target.value)}
            >
              {origins.map((url) => (
                <option key={url} value={url}>
                  {url}
                </option>
              ))}
            </select>
          </label>
        )}
        <label className={css.Field}>
          {s.room}
          <select
            className={css.Control}
            value={draft.room_id ?? ''}
            onChange={(event) => update({ room_id: event.target.value })}
          >
            <option value="">{s.allRooms}</option>
            {rooms.map(({ value, label }) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <label className={css.Field}>
          {s.agent}
          <input
            className={css.Control}
            maxLength={128}
            value={draft.agent_name ?? ''}
            onChange={(event) => update({ agent_name: event.target.value })}
            onKeyDown={applyOnEnter}
          />
        </label>
        <label className={css.Field}>
          {s.search}
          <input
            className={css.Control}
            type="search"
            maxLength={128}
            value={draft.q ?? ''}
            onChange={(event) => update({ q: event.target.value })}
            onKeyDown={applyOnEnter}
          />
        </label>
        <label className={css.Field}>
          {s.category}
          <select
            className={css.Control}
            value={draft.category ?? ''}
            onChange={(event) => {
              const value = event.target.value;
              update({ category: isActionCategory(value) ? value : undefined });
            }}
          >
            <option value="">{s.allCategories}</option>
            {ACTION_CATEGORIES.map((value) => (
              <option key={value} value={value}>
                {categoryLabels[value]}
              </option>
            ))}
          </select>
        </label>
        <label className={css.Field}>
          {s.status}
          <select
            className={css.Control}
            value={draft.status ?? ''}
            onChange={(event) => {
              const value = event.target.value;
              update({ status: isActionStatus(value) ? value : undefined });
            }}
          >
            <option value="">{s.allStatuses}</option>
            {ACTION_STATUSES.map((value) => (
              <option key={value} value={value}>
                {statusLabels[value]}
              </option>
            ))}
          </select>
        </label>
        {(['since', 'until'] as const).map((key) => (
          <label key={key} className={css.Field}>
            {s[key]}
            <input
              className={css.Control}
              type="datetime-local"
              value={draft[key] ?? ''}
              aria-invalid={Boolean(filterError)}
              aria-describedby={filterError ? errorId : undefined}
              onChange={(event) => update({ [key]: event.target.value })}
            />
          </label>
        ))}
      </div>
      {filterError && (
        <p id={errorId} role="alert" className={css.Error}>
          {filterError}
        </p>
      )}
      <div className={css.Inline}>
        <Button type="button" variant="Secondary" fill="Soft" radii="300" onClick={reset}>
          <Text size="B400">{s.reset}</Text>
        </Button>
        <Button
          type="button"
          variant="Secondary"
          fill="Soft"
          radii="300"
          disabled={refreshDisabled}
          onClick={refresh}
        >
          <Text size="B400">{s.refresh}</Text>
        </Button>
      </div>
    </form>
  );
}
