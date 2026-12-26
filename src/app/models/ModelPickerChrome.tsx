import { useOpenDestination } from '../destinations/destinationNavigator';
import { Spinner } from 'folds';
import { useLayoutEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { formatRelativeTime } from '../lib/time';
import { useOpenConnections } from '../destinations/useOpenConnections';
import { KitButton } from '../ui/kit/Button';
import { Select } from '../ui/kit/Select';
import type { ProviderUsageSnapshot } from '../usage/providerUsageProtocol';
import type { ModelPickerState } from './useModelPicker';
import * as css from './ModelPicker.css';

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
    state.loading &&
    (roomSetting || state.models.length === 0) &&
    (!state.canMutate || waitingForCatalog || Boolean(state.error));
  const showChecking =
    !roomSetting && state.loading && state.models.length > 0 && (!state.canMutate || !!state.error);
  const quietStatus = !roomSetting && !showLoading && !state.pending;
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

      {quietStatus && (showChecking || (state.selectionUnknown && !state.error)) && (
        <div className={css.StatusRow} role="status">
          {t(
            showChecking
              ? 'mindroomUi.models.modelPicker.checkingAvailability'
              : 'mindroomUi.models.modelPicker.currentChoiceUnknown'
          )}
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
  const openDestination = useOpenDestination();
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
      <div className={css.UsageActions}>
        {usageAvailable &&
          action(t('mindroomUi.usage.allUsageAndLimits'), () =>
            openDestination({ destination: 'page/usage' })
          )}
        {action(t('mindroomUi.connectionsNav.manageAccounts'), () => openConnections('models'))}
      </div>
    </div>
  );
}
