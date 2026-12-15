import { useTranslation } from 'react-i18next';
import { useId, type KeyboardEvent } from 'react';
import { Icon, Icons } from 'folds';
import { isComposingKey } from '../lib/keyboard';
import { KitButton } from '../ui/kit/Button';
import { DateTimeField } from '../ui/kit/DateTimeField';
import { Field, Label } from '../ui/kit/Fields.css';
import { Select, type SelectProps } from '../ui/kit/Select';
import { TextField } from '../ui/kit/TextField';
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

function FilterSelect(props: SelectProps) {
  return (
    <div className={Field}>
      <span className={Label} aria-hidden>
        {props.ariaLabel}
      </span>
      <Select {...props} variant="field" />
    </div>
  );
}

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
    if (event.key !== 'Enter' || isComposingKey(event)) return;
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
          <FilterSelect
            ariaLabel={t('featureUi.agentAudit.server')}
            value={origin}
            onChange={selectOrigin}
            options={origins.map((url) => ({ value: url, label: url }))}
          />
        )}
        <FilterSelect
          ariaLabel={t('featureUi.agentAudit.room')}
          value={draft.room_id ?? ''}
          searchable={rooms.length > 6}
          onChange={(room_id) => update({ room_id })}
          options={[{ value: '', label: t('featureUi.agentAudit.allRooms') }, ...rooms]}
        />
        <TextField
          label={t('featureUi.agentAudit.agent')}
          maxLength={128}
          value={draft.agent_name ?? ''}
          onChange={(event) => update({ agent_name: event.currentTarget.value })}
          onKeyDown={applyOnEnter}
        />
        <TextField
          label={t('featureUi.agentAudit.search')}
          type="search"
          before={<Icon src={Icons.Search} size="100" aria-hidden />}
          clear={
            draft.q
              ? { label: t('commandPalette.clearSearch'), onClear: () => update({ q: '' }) }
              : undefined
          }
          maxLength={128}
          value={draft.q ?? ''}
          onChange={(event) => update({ q: event.currentTarget.value })}
          onKeyDown={applyOnEnter}
        />
        <FilterSelect
          ariaLabel={t('featureUi.agentAudit.category')}
          value={draft.category ?? ''}
          onChange={(value) => update({ category: isActionCategory(value) ? value : undefined })}
          options={[
            { value: '', label: t('featureUi.agentAudit.allCategories') },
            ...ACTION_CATEGORIES.map((value) => ({
              value,
              label: t(`featureUi.agentAudit.categories.${value}`),
            })),
          ]}
        />
        <FilterSelect
          ariaLabel={t('featureUi.agentAudit.status')}
          value={draft.status ?? ''}
          onChange={(value) => update({ status: isActionStatus(value) ? value : undefined })}
          options={[
            { value: '', label: t('featureUi.agentAudit.allStatuses') },
            ...ACTION_STATUSES.map((value) => ({
              value,
              label: t(`featureUi.agentAudit.statuses.${value}`),
            })),
          ]}
        />
        {(['since', 'until'] as const).map((key) => {
          const label = t(`featureUi.agentAudit.${key}`);
          return (
            <DateTimeField
              key={key}
              label={label}
              ariaLabel={label}
              aria-invalid={filterError ? true : undefined}
              aria-describedby={filterError ? errorId : undefined}
              clearable
              defaultTime={key === 'since' ? '00:00' : '23:59'}
              value={draft[key] ?? ''}
              onChange={(value) => update({ [key]: value })}
            />
          );
        })}
      </div>
      {filterError && (
        <p id={errorId} role="alert" className={css.Error}>
          {filterError}
        </p>
      )}
      <div className={css.Inline}>
        <KitButton onClick={reset}>{t('featureUi.agentAudit.reset')}</KitButton>
        <KitButton disabled={refreshDisabled} onClick={refresh}>
          {t('featureUi.agentAudit.refresh')}
        </KitButton>
      </div>
    </form>
  );
}
