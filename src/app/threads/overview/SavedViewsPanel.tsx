import { IconCheck, IconPencil, IconStar, IconTrash, IconX } from '@tabler/icons-react';
import { Button, Text } from 'folds';
import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  createDefaultThreadFilterState,
  type ThreadFilterState,
} from '../../event-store/threads/roomThreadOverviewModel';
import {
  canonicalFilterMatchKey,
  findMatchingSavedView,
  isCrossRoomOnlySavedView,
  MAX_SAVED_THREAD_VIEWS,
  MAX_SAVED_THREAD_VIEW_NAME_LENGTH,
  stripCrossRoomFilters,
  useSavedThreadViews,
  type RenameSavedViewResult,
  type SaveSavedViewResult,
} from '../../event-store/threads/savedThreadViews';
import { ownDirectionLine, revealDirectionControls } from '../../ui/directional';
import { IconButton } from '../../ui/glass/GlassPrimitives';
import * as shared from './ThreadFilterDropdown.css';
import type { SavedViewsFacet } from './threadFilterFacets';
import * as css from './UnifiedFiltersPopover.css';

const presets = [
  { label: 'allThreads.views.everything', filter: {}, room: true },
  { label: 'allThreads.views.waitingOnMe', filter: { waiting: 'include' } },
  { label: 'thread.status.unread', filter: { unread: 'include' }, room: true },
  { label: 'allThreads.views.agentsOnly', filter: { agent: 'include' } },
  { label: 'allThreads.views.humansOnly', filter: { agent: 'exclude' } },
] as const;

type ViewError = Extract<SaveSavedViewResult | RenameSavedViewResult, { ok: false }>['reason'];

export function useSavedViewsFacet({
  state,
  defaults,
  grouped,
  crossRoomDsl,
  hasMindroomAgents,
  onApplyView,
  getCurrentViewState,
}: {
  state: ThreadFilterState;
  defaults: ThreadFilterState;
  grouped: boolean;
  crossRoomDsl: boolean;
  hasMindroomAgents: boolean;
  onApplyView: (state: ThreadFilterState) => void;
  getCurrentViewState?: (() => ThreadFilterState) | undefined;
}): SavedViewsFacet {
  const { views, saveView, renameView, deleteView } = useSavedThreadViews();
  const project = (filter: ThreadFilterState) =>
    crossRoomDsl ? filter : stripCrossRoomFilters(filter);
  const current = project(getCurrentViewState?.() ?? state);
  const projectedDefaults = project(defaults);
  const ctx = { grouped, hasMindroomAgents };
  const visibleViews = crossRoomDsl
    ? views
    : views
        .filter((view) => !isCrossRoomOnlySavedView(view, projectedDefaults))
        .map((view) => ({ ...view, state: project(view.state) }));
  return {
    views: visibleViews,
    matchedSavedView: findMatchingSavedView(visibleViews, current, projectedDefaults, ctx),
    canSave:
      canonicalFilterMatchKey(current, ctx) !== canonicalFilterMatchKey(projectedDefaults, ctx),
    grouped,
    crossRoomDsl,
    hasMindroomAgents,
    onApplyView: (filter) => onApplyView(project(filter)),
    onSaveView: (name) => saveView(name, getCurrentViewState?.() ?? state),
    onRenameView: renameView,
    onDeleteView: deleteView,
  };
}

const focusRename = (input: HTMLInputElement | null) => input?.focus({ preventScroll: true });
const readName = (form: HTMLFormElement) =>
  form.querySelector<HTMLInputElement>('input[name="viewName"]')?.value ?? '';
const nameInput = {
  name: 'viewName',
  className: css.SavedViewInput,
  maxLength: MAX_SAVED_THREAD_VIEW_NAME_LENGTH,
  autoComplete: 'off',
  ...ownDirectionLine,
};

export function SavedViewsPanel({
  facet,
  state,
  autoFocusSave,
  onClose,
}: {
  facet: SavedViewsFacet;
  state: ThreadFilterState;
  autoFocusSave?: boolean | undefined;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const [editingId, setEditingId] = useState<string>();
  const [error, setError] = useState<ViewError>();
  const saveInput = useRef<HTMLInputElement>(null);
  const firstPreset = useRef<HTMLButtonElement>(null);
  const clearError = () => setError(undefined);
  const finishRename = (row: HTMLFormElement) => {
    row.querySelector<HTMLElement>('button[type="submit"]')?.focus({ preventScroll: true });
    setEditingId(undefined);
    clearError();
  };
  const storageError = t('allThreads.views.storageError');
  const errorText =
    error &&
    {
      empty: t('allThreads.views.emptyName'),
      tooLong: t('allThreads.views.nameTooLong', { max: MAX_SAVED_THREAD_VIEW_NAME_LENGTH }),
      duplicateName: t('allThreads.views.duplicateName'),
      limit: t('allThreads.views.limit', { max: MAX_SAVED_THREAD_VIEWS }),
      unavailable: storageError,
      notFound: storageError,
    }[error];
  const applyButton = (
    label: string,
    filter: ThreadFilterState,
    active: boolean,
    saved: boolean,
    first = false
  ) => {
    const Glyph = active ? IconCheck : saved ? IconStar : undefined;
    return (
      <button
        type="button"
        className={css.SavedViewApply}
        aria-pressed={active}
        ref={first ? firstPreset : undefined}
        title={saved ? label : undefined}
        onClick={() => {
          facet.onApplyView(filter);
          onClose();
        }}
      >
        {Glyph && <Glyph size={14} aria-hidden="true" />}
        <Text as="span" size="T300" truncate {...ownDirectionLine}>
          {label}
        </Text>
      </button>
    );
  };
  const matchKey = canonicalFilterMatchKey(
    facet.crossRoomDsl ? state : stripCrossRoomFilters(state),
    facet
  );
  return (
    <div className={shared.Panel}>
      <form
        className={shared.OptionRow}
        onChange={clearError}
        onSubmit={(event) => {
          event.preventDefault();
          if (!facet.canSave) return;
          const result = facet.onSaveView(readName(event.currentTarget));
          setError(result.ok ? undefined : result.reason);
          if (result.ok) event.currentTarget.reset();
        }}
      >
        <input
          {...nameInput}
          ref={saveInput}
          disabled={!facet.canSave}
          aria-label={t('allThreads.views.name')}
          placeholder={
            facet.canSave ? t('allThreads.views.saveCurrent') : t('threadFilter.saveCurrentHint')
          }
          data-initial-focus={autoFocusSave ? '' : undefined}
        />
        <Button type="submit" size="300" variant="Primary" disabled={!facet.canSave}>
          <Text size="B300">{t('allThreads.views.save')}</Text>
        </Button>
      </form>
      {errorText && (
        <Text as="p" size="T200" role="alert">
          {errorText}
        </Text>
      )}
      {facet.views.length > 0 && (
        <>
          <Text as="div" size="L400" className={shared.SectionLabel}>
            {t('allThreads.views.savedViews')}
          </Text>
          <div className={shared.List}>
            {facet.views.map((view) => {
              const name = revealDirectionControls(view.name);
              const renameLabel = t('threadFilter.renameView', { name });
              const editing = view.id === editingId;
              const EditIcon = editing ? IconCheck : IconPencil;
              const EndIcon = editing ? IconX : IconTrash;
              return (
                <form
                  key={view.id}
                  className={shared.OptionRow}
                  onChange={clearError}
                  onSubmit={(event) => {
                    event.preventDefault();
                    if (!editing) return;
                    const result = facet.onRenameView(view.id, readName(event.currentTarget));
                    if (result.ok) finishRename(event.currentTarget);
                    else setError(result.reason);
                  }}
                  onKeyDown={(event) => {
                    if (!editing || event.key !== 'Escape') return;
                    event.preventDefault();
                    event.stopPropagation();
                    finishRename(event.currentTarget);
                  }}
                >
                  {editing ? (
                    <input
                      {...nameInput}
                      ref={focusRename}
                      aria-label={renameLabel}
                      defaultValue={view.name}
                    />
                  ) : (
                    applyButton(name, view.state, facet.matchedSavedView?.id === view.id, true)
                  )}
                  <IconButton
                    type={editing ? 'submit' : 'button'}
                    size="300"
                    aria-label={editing ? t('allThreads.views.save') : renameLabel}
                    onClick={
                      editing
                        ? undefined
                        : () => {
                            setEditingId(view.id);
                            clearError();
                          }
                    }
                  >
                    <EditIcon size={14} aria-hidden="true" />
                  </IconButton>
                  <IconButton
                    type="button"
                    size="300"
                    aria-label={
                      editing
                        ? t('allThreads.views.cancel')
                        : t('allThreads.views.delete', { name })
                    }
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={(event) => {
                      const row = event.currentTarget.form;
                      if (!row) return;
                      if (editing) {
                        finishRename(row);
                        return;
                      }
                      const adjacent = row.nextElementSibling ?? row.previousElementSibling;
                      const fallback = facet.canSave ? saveInput.current : firstPreset.current;
                      (adjacent?.querySelector<HTMLElement>('input, button') ?? fallback)?.focus();
                      facet.onDeleteView(view.id);
                      clearError();
                    }}
                  >
                    <EndIcon size={14} aria-hidden="true" />
                  </IconButton>
                </form>
              );
            })}
          </div>
        </>
      )}
      <Text as="div" size="L400" className={shared.SectionLabel}>
        {t('threadFilter.presets')}
      </Text>
      {presets
        .filter((preset) => facet.crossRoomDsl || 'room' in preset)
        .map(({ label, filter }, index) => {
          const preset = { ...createDefaultThreadFilterState(), ...filter };
          const active =
            !facet.matchedSavedView && matchKey === canonicalFilterMatchKey(preset, facet);
          return (
            <div key={label} className={shared.OptionRow}>
              {applyButton(t(label), preset, active, false, index === 0)}
            </div>
          );
        })}
    </div>
  );
}
