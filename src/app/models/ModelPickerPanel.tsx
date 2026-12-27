import { FocusTrap } from 'focus-trap-react';
import { PopOutContainerProvider, Scroll, toRem } from 'folds';
import { IconSearch } from '@tabler/icons-react';
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEventHandler,
  type RefObject,
} from 'react';
import { useTranslation } from 'react-i18next';
import { useInRouterContext } from 'react-router-dom';
import { useLatestRef } from '../lib/hooks/useLatestRef';
import { isComposingKey, stopPropagation } from '../lib/keyboard';
import { mobileOrTablet } from '../lib/user-agent';
import { Menu } from '../ui/glass/GlassPrimitives';
import { documentIsRightToLeft } from '../ui/directional';
import { TextField } from '../ui/kit/TextField';
import { useNestedMenuHost } from '../ui/useNestedMenuHost';
import type { ProviderUsageSnapshot } from '../usage/providerUsageProtocol';
import { InlineQuotaSummary, singleAccountForModels } from '../usage/QuotaBar';
import { EffortChoices, EffortHeading, entryChoice } from './ModelEffort';
import { ModelPickerFooter, ModelPickerStatus, ModelRuntimeChooser } from './ModelPickerChrome';
import { ModelIdentity, ModelPickerRow } from './ModelPickerRow';
import type { ModelCatalogEntry, ReasoningLevel } from './modelProtocol';
import type { ModelPickerState } from './useModelPicker';
import * as css from './ModelPicker.css';

const FILTER_AFTER = 8;
const MAX_HEIGHT = 464;
export type DefaultWords = { label: string; agents: string; description: string };

type ModelPickerPanelProps = {
  state: ModelPickerState;
  newThread?: boolean;
  /** The words for the row that clears the model: its title, optional agents and description. */
  defaults: DefaultWords;
  /** The height the menu may take, a CSS length. */
  room: string;
  /** Accessible dialog label; defaults to the thread model picker label. */
  ariaLabel?: string;
  /**
   * The menu sets a room setting, not a thread's model: its default row needs no catalog, so it
   * shows and counts as current without one, and writes while `canReset` whatever `canMutate`
   * says of the models; picking the current row writes it again; and an error names no thread
   * command.
   */
  roomSetting?: { canReset: boolean };
  usageSnapshot?: ProviderUsageSnapshot;
  usageAvailable?: boolean;
  onBeforeFooterNavigate?: () => void;
  requestClose: () => void;
  onCommand: () => void;
  staging?: {
    model?: ModelCatalogEntry;
    stage: (key: string) => void;
    apply: (level: ReasoningLevel) => void;
    triggerRef: RefObject<HTMLButtonElement | null>;
  };
};

const modelMatches = (model: ModelCatalogEntry, query: string): boolean =>
  `${model.display_name} ${model.key} ${model.provider} ${model.id}`
    .toLocaleLowerCase()
    .includes(query);

// JSON escapes lone UTF-16 surrogates before URI encoding and keeps distinct keys distinct.
const optionId = (listId: string, key: string): string =>
  `${listId}-${encodeURIComponent(JSON.stringify(key))}`;
/**
 * The model the thread runs on now, its own or else the one every agent falls back to, and the
 * reasoning level it runs it at; no level without such a model, or while the agents' levels differ.
 */
export const currentChoice = (state: ModelPickerState) => {
  if (!state.runtime || state.selectionUnknown) return { model: undefined, level: undefined };
  const inheritedKey = state.inherited[0]?.model;
  const shared = state.inherited.every(({ model }) => model === inheritedKey);
  const key = state.override ?? (shared ? inheritedKey : undefined);
  const model = state.models.find((entry) => entry.key === key);
  const named =
    state.override === null ? state.inherited.map(({ reasoning }) => reasoning) : [state.reasoning];
  const levels = new Set(named.map((level) => level ?? model?.reasoning_default));
  const [level] = levels;
  return { model, level: model && levels.size === 1 ? level : undefined };
};

function ModelPickerPanel({
  state,
  newThread,
  defaults,
  room,
  ariaLabel,
  roomSetting,
  usageSnapshot,
  usageAvailable,
  onBeforeFooterNavigate,
  requestClose,
  onCommand,
  staging,
}: ModelPickerPanelProps) {
  const { t } = useTranslation();
  const inRouter = useInRouterContext();
  const [query, setQuery] = useState('');
  const [movedId, setMovedId] = useState<string>();
  const [target, setTarget] = useState<{ runtimeId: string; key: string }>();
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const returnFocus = useRef<string>(undefined);
  const listId = useId();
  const inputId = `${listId}-search`;
  const filterShown = state.models.length > FILTER_AFTER;
  // A catalog that shrinks under the field takes its filter with it.
  if (!filterShown && query) setQuery('');
  const normalizedQuery = query.trim().toLocaleLowerCase();
  const filtering = query.length > 0;
  const waitingForCatalog = state.loading && !state.selectionUnknown && state.models.length === 0;
  const defaultVisible =
    (roomSetting || !waitingForCatalog) &&
    `${defaults.label} ${defaults.description}`.toLocaleLowerCase().includes(normalizedQuery);
  const current = currentChoice(state);
  const stagedModel = staging?.model;
  const stagedKey = stagedModel?.key;
  const featuredModel = !filtering ? (stagedModel ?? current.model) : undefined;
  const featuredKey = featuredModel?.key;
  const groups = useMemo(() => {
    const grouped = new Map<string, ModelCatalogEntry[]>();
    for (const model of state.models) {
      if (!modelMatches(model, normalizedQuery)) continue;
      const group = grouped.get(model.provider);
      if (group) group.push(model);
      else grouped.set(model.provider, [model]);
    }
    return [...grouped].map(([provider, models]) => ({
      provider,
      models,
      alternatives: models.filter(({ key }) => key !== featuredKey),
    }));
  }, [state.models, normalizedQuery, featuredKey]);
  const items = [
    ...(featuredModel ? [featuredModel] : []),
    ...(defaultVisible ? [null] : []),
    ...groups.flatMap(({ alternatives }) => alternatives),
  ];
  const confirmed = (model: ModelCatalogEntry | null): boolean =>
    model
      ? !!state.runtime && !state.selectionUnknown && state.override === model.key
      : state.override === null && (!!roomSetting || (!!state.runtime && !state.selectionUnknown));
  const selected = (model: ModelCatalogEntry | null) =>
    stagedKey ? model?.key === stagedKey : confirmed(model);
  const rowId = (model: ModelCatalogEntry | null) =>
    optionId(listId, model ? `model:${model.key}` : 'default-action');
  // Follow a confirmed selection until the user moves; after a filter edit, start at its first match.
  const activeIndex = Math.max(
    items.findIndex((model) =>
      movedId === undefined ? selected(model) : rowId(model) === movedId
    ),
    0
  );
  const activeItem = items[activeIndex];
  const stagedEffortId =
    stagedModel && featuredModel === stagedModel ? `${rowId(stagedModel)}-effort` : undefined;
  const activeId = activeItem !== undefined ? rowId(activeItem) : undefined;
  const disabled = !state.canMutate || state.pending;
  const disabledItem = (model: ModelCatalogEntry | null) =>
    !model && roomSetting ? !roomSetting.canReset : disabled;
  const runtimeId = state.runtime?.id;
  const effortModel =
    target && target.runtimeId === runtimeId
      ? state.models.find((model) => model.key === target.key && model.reasoning_levels)
      : undefined;
  if (target && !effortModel) setTarget(undefined);
  const effortActive = (model: ModelCatalogEntry) =>
    current.model?.key === model.key ? current.level : undefined;

  useEffect(() => {
    (mobileOrTablet() ? listRef.current : (inputRef.current ?? listRef.current))?.focus({
      preventScroll: true,
    });
  }, []);

  useEffect(() => {
    if (effortModel) return;
    if (returnFocus.current) {
      const origin = document.getElementById(returnFocus.current);
      returnFocus.current = undefined;
      if (origin && origin === inputRef.current) origin.focus();
      else (origin ?? listRef.current)?.focus({ preventScroll: true });
    } else if (document.activeElement === document.body) {
      // A focused control disappeared (for example, a filter or Retry after a refresh).
      listRef.current?.focus({ preventScroll: true });
    }
  });

  const revealActiveRow = useCallback(() => {
    const id = listRef.current?.getAttribute('aria-activedescendant');
    if (id) document.getElementById(id)?.scrollIntoView?.({ block: 'nearest' });
  }, []);
  const revealFocusedRow = useCallback(() => {
    const focused = document.activeElement;
    if (
      !state.error &&
      !mobileOrTablet() &&
      (focused === inputRef.current ||
        (focused === listRef.current && focused?.matches(':focus-visible')))
    )
      revealActiveRow();
  }, [state.error, revealActiveRow]);
  useLayoutEffect(() => {
    if (!effortModel && (movedId || document.activeElement === inputRef.current)) revealActiveRow();
  }, [activeId, effortModel, movedId, revealActiveRow]);
  useLayoutEffect(() => {
    if (!stagedEffortId || effortModel) return;
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
    entryChoice(document.getElementById(stagedEffortId))?.focus({ preventScroll: true });
  }, [stagedEffortId, effortModel]);
  useLayoutEffect(() => {
    const body = scrollRef.current;
    const grid = listRef.current;
    if (effortModel || !body || !grid || typeof ResizeObserver === 'undefined') return undefined;
    // Zoom can reflow the rows and PopOut can resize the body after focus lands.
    const observer = new ResizeObserver(revealFocusedRow);
    observer.observe(body);
    observer.observe(grid);
    return () => observer.disconnect();
  }, [effortModel, revealFocusedRow]);

  const selectItem = (model: ModelCatalogEntry | null) => {
    if (disabledItem(model)) return;
    if (staging && model?.reasoning_levels) {
      if (model.key === stagedKey) requestClose();
      else {
        if (mobileOrTablet()) inputRef.current?.blur();
        setQuery('');
        setMovedId(undefined);
        staging.stage(model.key);
      }
      return;
    }
    // A named override can return to its plain key. Picking an inherited model pins that key.
    onCommand();
    if (!roomSetting && confirmed(model) && (!model || state.reasoning === null)) return;
    if (model) state.selectModel(model.key);
    else state.resetToRoomDefault();
  };
  const selectLevel = (model: ModelCatalogEntry, level: ReasoningLevel) => {
    if (disabled || !model.reasoning_levels?.includes(level)) return;
    if (level === effortActive(model)) {
      if (staging) onCommand();
      else requestClose();
      return;
    }
    onCommand();
    state.selectModel(model.key, level);
  };
  const openEffort = (model: ModelCatalogEntry, originId: string) => {
    if (!runtimeId || disabled || !model.reasoning_levels) return;
    returnFocus.current = originId;
    setMovedId(rowId(model));
    setTarget({ runtimeId, key: model.key });
  };

  const rtl = documentIsRightToLeft();
  const forward = rtl ? 'ArrowLeft' : 'ArrowRight';
  const backward = rtl ? 'ArrowRight' : 'ArrowLeft';
  const handleKeyDown: KeyboardEventHandler<HTMLElement> = (event) => {
    if (isComposingKey(event)) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const step = event.key === 'ArrowDown' ? 1 : -1;
      const next = items[(activeIndex + step + items.length) % items.length];
      if (next !== undefined) setMovedId(rowId(next));
    } else if (event.key === 'Enter' && activeItem !== undefined) {
      event.preventDefault();
      if (!event.repeat) selectItem(activeItem);
    } else if (event.key === forward && activeItem?.reasoning_levels && !disabled) {
      const field =
        event.currentTarget instanceof HTMLInputElement ? event.currentTarget : undefined;
      if (
        field &&
        (event.shiftKey ||
          event.altKey ||
          event.ctrlKey ||
          event.metaKey ||
          field.selectionStart !== field.value.length ||
          field.selectionEnd !== field.value.length)
      )
        return;
      event.preventDefault();
      if (activeItem === featuredModel) {
        entryChoice(document.getElementById(`${activeId}-effort`))?.focus();
      } else {
        openEffort(activeItem, event.currentTarget.id);
      }
    }
  };

  const row = (model: ModelCatalogEntry | null, featured = false) => (
    <ModelPickerRow
      key={rowId(model)}
      id={rowId(model)}
      model={model}
      defaults={defaults}
      featured={featured}
      selected={selected(model)}
      checked={
        model ? model.key === current.model?.key && model.key !== stagedKey : confirmed(null)
      }
      mark={
        model && model.key === stagedKey
          ? 'selected'
          : model && (featured || stagedKey)
            ? 'current'
            : undefined
      }
      disabled={disabledItem(model)}
      active={activeId === rowId(model)}
      activationHint={
        model && model.key !== stagedKey && confirmed(model) && state.reasoning !== null
          ? 'useModelDefault'
          : featured && !stagedKey && state.override === null
            ? 'pinModel'
            : undefined
      }
      onSelect={() => selectItem(model)}
      onFocus={() => setMovedId(rowId(model))}
      effort={
        model?.reasoning_levels && runtimeId && !featured
          ? {
              shortcut: forward,
              onOpen: () => openEffort(model, `${rowId(model)}-action`),
            }
          : undefined
      }
    />
  );

  const status = (
    <ModelPickerStatus
      state={state}
      roomSetting={!!roomSetting}
      waitingForCatalog={waitingForCatalog}
    />
  );
  const leaveEffort = () => setTarget(undefined);
  const header = effortModel ? (
    <EffortHeading back={leaveEffort}>
      <ModelIdentity model={effortModel} detailId={`${rowId(effortModel)}-detail`} />
    </EffortHeading>
  ) : (
    filterShown && (
      <div className={css.Controls}>
        <TextField
          ref={inputRef}
          id={inputId}
          before={<IconSearch size={16} aria-hidden />}
          role="searchbox"
          aria-label={t('mindroomUi.models.modelPicker.search')}
          placeholder={t('mindroomUi.models.modelPicker.search')}
          aria-controls={listId}
          aria-activedescendant={activeId}
          autoComplete="off"
          spellCheck={false}
          value={query}
          onChange={(event) => {
            setQuery(event.currentTarget.value);
            setMovedId('');
            if (scrollRef.current) scrollRef.current.scrollTop = 0;
          }}
          onFocus={revealActiveRow}
          onKeyDown={handleKeyDown}
        />
      </div>
    )
  );
  return (
    <Menu
      role="dialog"
      aria-label={
        ariaLabel ??
        t(
          newThread
            ? 'mindroomUi.models.modelPicker.chooseNextThread'
            : 'mindroomUi.models.modelPicker.modelForThread'
        )
      }
      className={css.Panel}
      style={{ maxHeight: `min(${toRem(MAX_HEIGHT)}, ${room})` }}
      onKeyDown={(event) => {
        // The runtime chooser owns its separately mounted menu, including its Escape.
        if (event.defaultPrevented || !event.currentTarget.contains(event.target as Node)) return;
        if (isComposingKey(event)) {
          if (event.key === 'Escape') event.stopPropagation();
          return;
        }
        const back = effortModel && event.key === backward;
        if (!back && event.key !== 'Escape') return;
        event.preventDefault();
        event.stopPropagation();
        if (effortModel && (back || !stagedKey)) leaveEffort();
        else requestClose();
      }}
    >
      {header}
      <Scroll
        key={effortModel?.key}
        ref={scrollRef}
        size="300"
        hideTrack
        visibility="Hover"
        className={css.Scroll}
      >
        {effortModel ? (
          <>
            {status}
            <EffortChoices
              vertical
              model={effortModel}
              describedBy={`${rowId(effortModel)}-detail`}
              active={effortActive(effortModel)}
              disabled={disabled}
              onPick={(level) => selectLevel(effortModel, level)}
            />
          </>
        ) : (
          <>
            <ModelRuntimeChooser state={state} />
            {status}
            <div
              ref={listRef}
              id={listId}
              role="grid"
              aria-colcount={2}
              aria-label={t('mindroomUi.models.modelPicker.models')}
              tabIndex={0}
              aria-activedescendant={activeId}
              onFocus={revealFocusedRow}
              // Staging moves the rows, so a double-click's second click would pick something else.
              onClickCapture={(event) => {
                if (stagedKey && event.detail > 1) event.stopPropagation();
              }}
              onKeyDown={(event) => {
                if (event.target === event.currentTarget) {
                  handleKeyDown(event);
                } else if (
                  (event.key === 'ArrowDown' || event.key === 'ArrowUp') &&
                  event.target instanceof Element &&
                  event.target.closest('[role="row"][aria-selected]')
                ) {
                  event.currentTarget.focus({ preventScroll: true });
                  handleKeyDown(event);
                }
              }}
              className={css.Results}
            >
              {featuredModel && (
                <div key={featuredModel.key} role="rowgroup" className={css.Current}>
                  {row(featuredModel, true)}
                  {featuredModel.reasoning_levels && (
                    <div role="row">
                      <div role="gridcell" aria-colspan={2} id={`${rowId(featuredModel)}-effort`}>
                        <EffortChoices
                          model={featuredModel}
                          describedBy={`${rowId(featuredModel)}-detail`}
                          active={stagedKey ? featuredModel.reasoning_default : current.level}
                          disabled={disabled}
                          onPick={
                            staging?.model
                              ? staging.apply
                              : (level) => selectLevel(featuredModel, level)
                          }
                        />
                      </div>
                    </div>
                  )}
                </div>
              )}
              {items.some((model) => model !== featuredModel) && (
                <div role="row" className={css.SectionHeading}>
                  <span role="columnheader" aria-colspan={2}>
                    {t('mindroomUi.models.modelPicker.switchModel')}
                  </span>
                </div>
              )}
              {defaultVisible && row(null)}
              {groups.map(({ provider, models, alternatives }) => {
                const account = usageSnapshot
                  ? singleAccountForModels(
                      usageSnapshot.accounts,
                      models.map((model) => model.key)
                    )
                  : undefined;
                const quotaId = account?.windows.length
                  ? optionId(listId, `quota:${provider}`)
                  : undefined;
                if (!alternatives.length && !quotaId) return null;
                return (
                  <div
                    key={provider}
                    role="rowgroup"
                    aria-label={provider}
                    aria-describedby={quotaId}
                  >
                    <div role="row">
                      <div role="gridcell" aria-colspan={2} className={css.GroupHeader}>
                        <bdi className={css.GroupTitle}>{provider}</bdi>
                        {quotaId && account && (
                          <InlineQuotaSummary id={quotaId} account={account} />
                        )}
                      </div>
                    </div>
                    {alternatives.map((model) => row(model))}
                  </div>
                );
              })}
            </div>
            {!waitingForCatalog && items.length === 0 && (
              <div className={css.Empty} role="status">
                {t('mindroomUi.models.modelPicker.noResults')}
              </div>
            )}
          </>
        )}
        {inRouter && !roomSetting && !effortModel && (
          <ModelPickerFooter
            usageAvailable={usageAvailable}
            snapshot={usageSnapshot}
            onBeforeNavigate={onBeforeFooterNavigate}
          />
        )}
      </Scroll>
    </Menu>
  );
}

export function TrappedModelPickerPanel(props: ModelPickerPanelProps) {
  const { menus, mountMenus, hasMenu, hadMenuOnPress } = useNestedMenuHost();
  const close = useLatestRef(props.requestClose);
  const triggerRef = props.staging?.triggerRef;
  // Only handle real dismissals here. Unmount can also deactivate the trap, but the composer
  // handles that separately so it can check the latest runtime and catalog before committing.
  const dismiss = () => {
    if (props.staging) close.current();
    return true;
  };
  return (
    <FocusTrap
      focusTrapOptions={{
        initialFocus: false,
        clickOutsideDeactivates: () => !hasMenu() && !hadMenuOnPress.current && dismiss(),
        escapeDeactivates: (event) => !hasMenu() && stopPropagation(event) && dismiss(),
        onDeactivate: props.staging ? undefined : props.requestClose,
        setReturnFocus: triggerRef ? () => triggerRef.current ?? false : undefined,
        returnFocusOnDeactivate: true,
      }}
    >
      <div>
        <PopOutContainerProvider value={menus ?? undefined}>
          <ModelPickerPanel {...props} />
          <div ref={mountMenus} />
        </PopOutContainerProvider>
      </div>
    </FocusTrap>
  );
}
