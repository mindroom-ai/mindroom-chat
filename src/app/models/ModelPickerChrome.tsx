import { Scroll, Spinner } from 'folds';
import { useLayoutEffect, useRef, type ReactNode, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import { formatRelativeTime } from '../lib/time';
import { getUsagePath } from '../routes/pathUtils';
import { useOpenConnections } from '../routes/useOpenConnections';
import { KitButton } from '../ui/kit/Button';
import { Select } from '../ui/kit/Select';
import type { ProviderUsageSnapshot } from '../usage/providerUsageProtocol';
import type { ModelPickerState } from './useModelPicker';
import * as css from './ModelPicker.css';

/** Keep the search and footer in place unless they would crowd the rows out of the menu. */
export function ModelPickerViewport({
  header,
  children,
  footer,
  scrollRef,
  viewKey,
}: {
  header: ReactNode;
  children: ReactNode;
  footer: ReactNode;
  scrollRef: RefObject<HTMLDivElement | null>;
  viewKey: string | undefined;
}) {
  const viewportRef = useRef<HTMLDivElement>(null);
  const headerRef = useRef<HTMLDivElement>(null);
  const footerRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const viewport = viewportRef.current;
    const top = headerRef.current;
    const bottom = footerRef.current;
    if (!viewport || !top || !bottom) return undefined;
    const fit = () => {
      // Leave at least one full target, including its insets, clear of any wrapped chrome.
      const rowSpace = 5 * Number.parseFloat(getComputedStyle(document.documentElement).fontSize);
      viewport.toggleAttribute(
        'data-scroll-chrome',
        viewport.clientHeight - top.offsetHeight - bottom.offsetHeight < rowSpace
      );
    };
    fit();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(fit);
    observer.observe(viewport);
    observer.observe(top);
    observer.observe(bottom);
    return () => observer.disconnect();
  }, []);

  return (
    <div ref={viewportRef} className={css.Viewport}>
      <div ref={headerRef} className={css.Chrome}>
        {header}
      </div>
      <Scroll
        key={viewKey}
        ref={scrollRef}
        size="300"
        hideTrack
        visibility="Hover"
        className={css.Scroll}
      >
        {children}
      </Scroll>
      <div ref={footerRef} className={css.Chrome}>
        {footer}
      </div>
    </div>
  );
}

export function ModelRuntimeChooser({ state }: { state: ModelPickerState }) {
  const { t } = useTranslation();
  if (state.runtimes.length < 2) return null;
  return (
    <div className={css.RuntimeRow}>
      <span className={css.RuntimeLabel}>{t('mindroomUi.models.modelPicker.runtime')}</span>
      <Select
        ariaLabel={t('mindroomUi.models.modelPicker.runtime')}
        variant="field"
        size="sm"
        disabled={state.pending}
        value={state.runtime?.id}
        placeholder={t('mindroomUi.models.modelPicker.chooseRuntime')}
        onChange={state.chooseRuntime}
        options={state.runtimes.map((runtime) => ({
          value: runtime.id,
          label: t('mindroomUi.models.modelPicker.runtimeLabel', {
            userId: runtime.userId,
            deviceId: runtime.deviceId,
          }),
        }))}
      />
    </div>
  );
}

/** Discovery and command status follow the user between the catalog and the effort view. */
export function ModelPickerStatus({
  state,
  roomSetting,
  waitingForCatalog,
}: {
  state: ModelPickerState;
  roomSetting: boolean;
  waitingForCatalog: boolean;
}) {
  const { t } = useTranslation();
  const showLoading =
    state.loading && (!state.canMutate || waitingForCatalog || Boolean(state.error));
  const showUnknown =
    !roomSetting && state.selectionUnknown && !showLoading && !state.pending && !state.error;
  const feedbackRef = useRef<HTMLDivElement>(null);
  const showError = !!state.error && !waitingForCatalog;
  useLayoutEffect(() => {
    // Reveal command feedback even when the user has browsed far from the top.
    feedbackRef.current?.scrollIntoView?.({ block: showError ? 'end' : 'nearest' });
  }, [state.pending, state.error, showError]);

  return (
    <>
      {(showLoading || state.pending) && (
        <div
          ref={state.pending && !showError ? feedbackRef : undefined}
          className={css.StatusRow}
          role="status"
        >
          <Spinner size="100" variant="Secondary" />
          {state.pending
            ? t('mindroomUi.models.modelPicker.pending')
            : t('mindroomUi.models.modelPicker.loading')}
        </div>
      )}

      {showUnknown && (
        <div className={css.StatusRow} role="status">
          {t('mindroomUi.models.modelPicker.currentChoiceUnknown')}
        </div>
      )}

      {showError && (
        <div ref={feedbackRef} className={css.Error} role="alert">
          <div>{state.error}</div>
          {!roomSetting && <div>{t('mindroomUi.models.modelPicker.commandFallback')}</div>}
          <div className={css.ErrorActions}>
            <KitButton
              size="sm"
              tone="critical"
              fill="Soft"
              aria-label={t('mindroomUi.models.modelPicker.retry')}
              onClick={state.refresh}
            >
              {t('mindroomUi.models.modelPicker.retry')}
            </KitButton>
          </div>
        </div>
      )}
    </>
  );
}

export function ModelPickerFooter({
  usageAvailable,
  snapshot,
  onBeforeNavigate,
}: {
  usageAvailable?: boolean;
  snapshot?: ProviderUsageSnapshot;
  onBeforeNavigate?: () => void;
}) {
  const { t, i18n } = useTranslation();
  const checkedAtMs = snapshot ? Date.parse(snapshot.checked_at) : Number.NaN;
  const usageUpdated = Number.isFinite(checkedAtMs)
    ? formatRelativeTime(checkedAtMs, i18n?.resolvedLanguage ?? i18n?.language ?? 'en')
    : '';
  const navigate = useNavigate();
  const openConnections = useOpenConnections();
  const action = (label: string, open: () => void) => (
    <KitButton
      size="sm"
      fill="None"
      tone="primary"
      className={css.UsageLink}
      onClick={() => {
        onBeforeNavigate?.();
        open();
      }}
    >
      {label}
    </KitButton>
  );

  return (
    <div className={css.UsageFooter} data-usage-footer={usageAvailable ? '' : undefined}>
      {usageAvailable && usageUpdated && (
        <span className={css.UsageUpdated}>
          {t('mindroomUi.usage.updatedAgo', { time: usageUpdated })}
        </span>
      )}
      {usageAvailable &&
        action(t('mindroomUi.usage.allUsageAndLimits'), () => void navigate(getUsagePath()))}
      {action(t('mindroomUi.connectionsNav.manageAccounts'), () => openConnections('models'))}
    </div>
  );
}
