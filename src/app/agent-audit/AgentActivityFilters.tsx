import { useTranslation } from 'react-i18next';
import { useId, type KeyboardEvent } from 'react';
import { Button, Text } from 'folds';
import {
  ACTION_CATEGORIES,
  ACTION_STATUSES,
  isActionCategory,
  isActionStatus,
  type AgentActionFilters,
} from './agentAuditTypes';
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
  const { t } = useTranslation();
  const errorId = useId();
  const applyOnEnter = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key !== 'Enter' || event.nativeEvent.isComposing) return;
    event.preventDefault();
    applyText();
  };
  return (
    <form
      aria-label={t('featureUi.agentAudit.filters')}
      className={css.Filters}
      onSubmit={(event) => {
        event.preventDefault();
        applyText();
      }}
    >
      <div className={css.FilterGrid}>
        {origins.length > 1 && (
          <label className={css.Field}>
            {t('featureUi.agentAudit.server')}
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
          {t('featureUi.agentAudit.room')}
          <select
            className={css.Control}
            value={draft.room_id ?? ''}
            onChange={(event) => update({ room_id: event.target.value })}
          >
            <option value="">{t('featureUi.agentAudit.allRooms')}</option>
            {rooms.map(({ value, label }) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <label className={css.Field}>
          {t('featureUi.agentAudit.agent')}
          <input
            className={css.Control}
            maxLength={128}
            value={draft.agent_name ?? ''}
            onChange={(event) => update({ agent_name: event.target.value })}
            onKeyDown={applyOnEnter}
          />
        </label>
        <label className={css.Field}>
          {t('featureUi.agentAudit.search')}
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
          {t('featureUi.agentAudit.category')}
          <select
            className={css.Control}
            value={draft.category ?? ''}
            onChange={(event) => {
              const value = event.target.value;
              update({ category: isActionCategory(value) ? value : undefined });
            }}
          >
            <option value="">{t('featureUi.agentAudit.allCategories')}</option>
            {ACTION_CATEGORIES.map((value) => (
              <option key={value} value={value}>
                {t(`featureUi.agentAudit.categories.${value}`)}
              </option>
            ))}
          </select>
        </label>
        <label className={css.Field}>
          {t('featureUi.agentAudit.status')}
          <select
            className={css.Control}
            value={draft.status ?? ''}
            onChange={(event) => {
              const value = event.target.value;
              update({ status: isActionStatus(value) ? value : undefined });
            }}
          >
            <option value="">{t('featureUi.agentAudit.allStatuses')}</option>
            {ACTION_STATUSES.map((value) => (
              <option key={value} value={value}>
                {t(`featureUi.agentAudit.statuses.${value}`)}
              </option>
            ))}
          </select>
        </label>
        {(['since', 'until'] as const).map((key) => (
          <label key={key} className={css.Field}>
            {t(`featureUi.agentAudit.${key}`)}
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
          <Text size="B400">{t('featureUi.agentAudit.reset')}</Text>
        </Button>
        <Button
          type="button"
          variant="Secondary"
          fill="Soft"
          radii="300"
          disabled={refreshDisabled}
          onClick={refresh}
        >
          <Text size="B400">{t('featureUi.agentAudit.refresh')}</Text>
        </Button>
      </div>
    </form>
  );
}
