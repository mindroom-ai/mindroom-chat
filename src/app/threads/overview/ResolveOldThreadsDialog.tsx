import { useId, useMemo, useRef, useState } from 'react';
import { useStore } from 'jotai';
import { Box, Button, Text } from 'folds';
import { useTranslation } from 'react-i18next';
import type { Room } from 'matrix-js-sdk';
import {
  DEFAULT_STALE_THREAD_DAYS,
  STALE_THREAD_CUTOFF_OPTIONS,
  type classifyStaleThreads,
  type StaleThreadCutoffDays,
  type StaleThreadSkipReason,
} from '../../event-store/threads/staleThreads';
import { markOverlayDismissed } from '../../lib/overlayFocus';
import { formatRelativeTime } from '../../lib/time';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { DialogCloseButton, SheetScrollArea } from '../../ui/DialogChrome';
import { SheetFooter, SheetRow, SheetTitleBar } from '../../ui/DialogChrome.css';
import { Header } from '../../ui/glass/GlassPrimitives';
import { Modal500 } from '../../ui/Modal500';
import { Segment, Segments } from '../../ui/styles/Segmented.css';
import { resolveThreadsBatch } from '../tags/useMutateThreadTags';
import { getCompactThreadTitleText } from './compactThreadCardUtils';
import { getCompactThreadMessageCountLabel } from './compactThreadCardViewModel';
import * as css from './ResolveOldThreadsDialog.css';

type Props = {
  room: Room;
  classifyForDays: (days: StaleThreadCutoffDays) => ReturnType<typeof classifyStaleThreads>;
  now: number;
  refreshNow: () => void;
  opener: HTMLElement;
  canSubmit: boolean;
  onClose: () => void;
};

export default function ResolveOldThreadsDialog({
  room,
  classifyForDays,
  now,
  refreshNow,
  opener,
  canSubmit,
  onClose,
}: Props) {
  const { t, i18n } = useTranslation();
  const language = i18n.language;
  const mx = useMatrixClient();
  const store = useStore();
  const [days, setDays] = useState<StaleThreadCutoffDays>(DEFAULT_STALE_THREAD_DAYS);
  const [uncheckedIds, setUncheckedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [submitting, setSubmitting] = useState(false);
  const [failureCount, setFailureCount] = useState(0);
  const inFlight = useRef(false);
  const closeRef = useRef<HTMLButtonElement>(null);
  const rowPrefix = useId();
  const { eligible, eligibleIds, skipped, skippedCounts } = useMemo(
    () => classifyForDays(days),
    [classifyForDays, days]
  );
  const selectedIds = [...eligibleIds].filter((id) => !uncheckedIds.has(id));
  const requestClose = () => {
    if (inFlight.current) return;
    markOverlayDismissed(closeRef.current);
    onClose();
  };
  const reasonLabel = (reason: StaleThreadSkipReason) => t(`staleThreads.reasons.${reason}`);
  const number = new Intl.NumberFormat(language);
  const breakdown = (Object.keys(skippedCounts) as StaleThreadSkipReason[])
    .filter((reason) => skippedCounts[reason] > 0)
    .map((reason) => `${number.format(skippedCounts[reason])} ${reasonLabel(reason)}`)
    .join(' · ');

  const submit = async () => {
    if (!canSubmit || inFlight.current) return;
    // Signal updates are coalesced for the list. Read the SDK again before writing.
    const live = classifyForDays(days);
    const targetIds = selectedIds.filter((id) => live.eligibleIds.has(id));
    if (!targetIds.length) return;
    inFlight.current = true;
    setSubmitting(true);
    setFailureCount(0);
    let failedCount = targetIds.length;
    try {
      const { failedIds } = await resolveThreadsBatch(mx, room, targetIds, store);
      failedCount = failedIds.length;
    } catch {
      // An unexpected batch error can be retried from the dialog too.
    } finally {
      inFlight.current = false;
      setSubmitting(false);
      setFailureCount(failedCount);
    }
    if (failedCount === 0) requestClose();
  };

  return (
    <Modal500
      narrow
      fitContent
      fillPhoneScreen
      opener={opener}
      requestClose={requestClose}
      closeDisabled={submitting}
    >
      <Header size="500" className={SheetTitleBar}>
        <Box grow="Yes" alignItems="Center">
          <Text as="h2" size="H4" data-dialog-title>
            {t('staleThreads.title')}
          </Text>
        </Box>
        <DialogCloseButton
          ref={closeRef}
          label={t('accountSwitcher.close')}
          onClick={requestClose}
          disabled={submitting}
        />
      </Header>
      <SheetScrollArea tabIndex={0}>
        <div className={css.Content}>
          <div role="group" aria-label={t('staleThreads.cutoffLabel')} className={Segments}>
            {STALE_THREAD_CUTOFF_OPTIONS.map((count) => (
              <button
                key={count}
                type="button"
                className={Segment}
                aria-pressed={days === count}
                disabled={submitting}
                onClick={() => {
                  if (count === days) return;
                  refreshNow();
                  setDays(count);
                }}
              >
                {t('staleThreads.cutoffDays', { count })}
              </button>
            ))}
          </div>
          <Text size="T300" className={css.Info}>
            {t('staleThreads.reassurance')}
          </Text>
          {failureCount > 0 && (
            <Text size="T300" role="alert" className={css.Error}>
              {t('staleThreads.partialFailure', { count: failureCount })}
            </Text>
          )}
          <div className={css.Selection}>
            <Text size="T300" role="status">
              {t('staleThreads.selectedCount', {
                selected: selectedIds.length,
                total: eligible.length,
              })}
            </Text>
            <Button
              size="300"
              variant="Secondary"
              fill="None"
              type="button"
              disabled={submitting || !eligible.length}
              onClick={() =>
                setUncheckedIds((current) => new Set([...current].filter((id) => !eligibleIds.has(id))))
              }
            >
              {t('staleThreads.selectAll')}
            </Button>
            <Button
              size="300"
              variant="Secondary"
              fill="None"
              type="button"
              disabled={submitting || !eligible.length}
              onClick={() => setUncheckedIds((current) => new Set([...current, ...eligibleIds]))}
            >
              {t('staleThreads.none')}
            </Button>
          </div>
          {eligible.length === 0 && <Text size="T300">{t('staleThreads.empty')}</Text>}
          {eligible.map(({ record, lastActivityTs }) => {
            const id = record.threadRootId;
            const titleId = `${rowPrefix}-${id}-title`;
            const metaId = `${rowPrefix}-${id}-meta`;
            return (
              <label key={id} className={`${SheetRow} ${css.Row}`}>
                <input
                  type="checkbox"
                  aria-labelledby={titleId}
                  aria-describedby={metaId}
                  checked={!uncheckedIds.has(id)}
                  disabled={submitting}
                  onChange={(event) => {
                    const { checked } = event.currentTarget;
                    setUncheckedIds((current) => {
                      const next = new Set(current);
                      if (checked) next.delete(id);
                      else next.add(id);
                      return next;
                    });
                  }}
                />
                <span className={css.Thread}>
                  <Text as="span" size="T300" id={titleId}>
                    <bdi>{getCompactThreadTitleText(room, record.presentation, t)}</bdi>
                  </Text>
                  <Text as="span" size="T200" priority="300" id={metaId}>
                    {formatRelativeTime(lastActivityTs, language, 'short', now)} ·{' '}
                    {getCompactThreadMessageCountLabel(
                      record.presentation.messageCount,
                      t,
                      language
                    )}
                  </Text>
                </span>
              </label>
            );
          })}
          {skipped.length > 0 && (
            <details>
              <summary className={css.Summary}>
                <Text as="span" size="B300">
                  {t('staleThreads.skippedSummary', { count: skipped.length })}
                </Text>
                <Text as="span" size="T200" priority="300" className={css.Breakdown}>
                  {breakdown}
                </Text>
              </summary>
              {skipped.map(({ record, reason }) => (
                <div key={record.threadRootId} className={`${SheetRow} ${css.Row}`}>
                  <Text size="T300">
                    <bdi>{getCompactThreadTitleText(room, record.presentation, t)}</bdi>
                  </Text>
                  <Text size="T200" className={css.Badge}>
                    {reasonLabel(reason)}
                  </Text>
                </div>
              ))}
            </details>
          )}
        </div>
      </SheetScrollArea>
      <Box className={SheetFooter} gap="200" justifyContent="End" wrap="Wrap">
        <Button
          size="400"
          type="button"
          variant="Secondary"
          fill="None"
          disabled={submitting}
          onClick={requestClose}
        >
          {t('threadActions.cancel')}
        </Button>
        <Button
          size="400"
          type="button"
          variant="Primary"
          disabled={!canSubmit || selectedIds.length === 0 || submitting}
          onClick={() => {
            void submit();
          }}
        >
          {submitting
            ? t('staleThreads.resolving')
            : t('staleThreads.resolve', { count: selectedIds.length })}
        </Button>
      </Box>
    </Modal500>
  );
}
