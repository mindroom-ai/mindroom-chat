import { Switch } from '../ui/kit/Switch';
import { useTranslation } from 'react-i18next';
import { useId, useRef, useState, type KeyboardEvent } from 'react';
import { Icon, Icons } from 'folds';
import { IconAdjustmentsHorizontal, IconRefresh } from '@tabler/icons-react';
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
  everyCall: boolean;
  setEveryCall: (value: boolean) => void;
  update: (patch: Partial<AgentActionFilters>) => void;
  applyText: () => void;
  filterError?: string;
  reset: () => void;
  refresh: () => void;
  refreshDisabled: boolean;
};

const quickFilters = [
  ['activity.tabs.all', undefined, undefined],
  ['featureUi.agentAudit.timeline.approvals', 'approval', undefined],
  ['featureUi.agentAudit.timeline.writes', 'external_write', undefined],
  ['featureUi.agentAudit.statuses.failed', undefined, 'failed'],
] as const;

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
  everyCall,
  setEveryCall,
  update,
  applyText,
  filterError,
  reset,
  refresh,
  refreshDisabled,
}: Props) {
  const { t } = useTranslation();
  const errorId = useId();
  const filtersId = useId();
  const filtersButtonRef = useRef<HTMLButtonElement>(null);
  const [showFilters, setShowFilters] = useState(false);
  const serverLabel = t('featureUi.agentAudit.server');
  const active = [
    draft.room_id,
    draft.agent_name?.trim(),
    draft.category,
    draft.status,
    draft.since,
    draft.until,
  ].filter(Boolean).length;
  const filtersLabel = active
    ? t('featureUi.agentAudit.timeline.activeFilters', { count: active })
    : t('thread.filters.open');
  const applyOnEnter = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key !== 'Enter' || isComposingKey(event)) return;
    event.preventDefault();
    applyText();
  };
  const resetFilters = () => {
    filtersButtonRef.current?.focus();
    reset();
  };
  return (
    <div className={css.Filters}>
      <div className={css.Toolbar}>
        <div role="group" aria-label={t('featureUi.agentAudit.filters')} className={css.Inline}>
          {quickFilters.map(([label, category, status]) => {
            const pressed = draft.category === category && draft.status === status;
            return (
              <KitButton
                key={label}
                className={css.WrapButton}
                size="sm"
                tone={pressed ? 'primary' : 'neutral'}
                fill={pressed ? 'Soft' : 'None'}
                aria-pressed={pressed}
                onClick={() => update({ category, status })}
              >
                {t(label)}
              </KitButton>
            );
          })}
        </div>
        <label className={css.Toggle}>
          <span>{t('featureUi.agentAudit.timeline.everyCall')}</span>
          <Switch checked={everyCall} onChange={setEveryCall} />
        </label>
      </div>
      <div className={css.Toolbar}>
        <div className={css.Search}>
          <TextField
            ariaLabel={t('featureUi.agentAudit.search')}
            placeholder={t('featureUi.agentAudit.searchScope')}
            title={t('featureUi.agentAudit.searchScope')}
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
        </div>
        <div className={css.Inline}>
          <KitButton
            ref={filtersButtonRef}
            className={css.WrapButton}
            aria-expanded={showFilters}
            aria-controls={filtersId}
            tone={active ? 'primary' : 'neutral'}
            onClick={() => setShowFilters(!showFilters)}
            before={<IconAdjustmentsHorizontal size={16} aria-hidden />}
          >
            {filtersLabel}
          </KitButton>
          {(active > 0 || !!draft.q) && (
            <KitButton className={css.WrapButton} fill="None" onClick={resetFilters}>
              {t('featureUi.agentAudit.reset')}
            </KitButton>
          )}
          <KitButton
            fill="None"
            className={css.Refresh}
            aria-label={t('featureUi.agentAudit.refresh')}
            title={t('featureUi.agentAudit.refresh')}
            disabled={refreshDisabled}
            onClick={refresh}
          >
            <IconRefresh size={17} aria-hidden />
          </KitButton>
        </div>
      </div>
      {!showFilters && origins.length > 1 && origin && (
        <p className={css.Origin}>
          <strong>{serverLabel}</strong> <bdi dir="ltr">{origin}</bdi>
        </p>
      )}
      <div id={filtersId} hidden={!showFilters}>
        {showFilters && (
          <div className={css.FilterGrid}>
            {origins.length > 1 && (
              <FilterSelect
                ariaLabel={serverLabel}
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
            <FilterSelect
              ariaLabel={t('featureUi.agentAudit.category')}
              value={draft.category ?? ''}
              onChange={(value) =>
                update({ category: isActionCategory(value) ? value : undefined })
              }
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
        )}
      </div>
      {filterError && (
        <p id={errorId} role="alert" className={css.Error}>
          {filterError}
        </p>
      )}
    </div>
  );
}
