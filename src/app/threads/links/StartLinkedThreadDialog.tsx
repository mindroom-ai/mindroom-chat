import { useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { MatrixEvent } from 'matrix-js-sdk';
import type { ThreadEndpoint } from '../../event-store/thread-links/threadLinkEvidence';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { useRoomNavigate } from '../../navigation/useRoomNavigate';
import { KitButton } from '../../ui/kit/Button';
import { FormSheet } from '../../ui/kit/FormSheet';
import { SheetActions } from '../../ui/kit/PropertyList';
import { TextAreaField } from '../../ui/kit/TextAreaField';
import { startLinkedThread } from './threadLinkActions';

export function StartLinkedThreadDialog({
  source,
  onClose,
}: {
  source: ThreadEndpoint & { event: MatrixEvent };
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const mx = useMatrixClient();
  const { navigateRoomThread } = useRoomNavigate();
  const [body, setBody] = useState('');
  const [error, setError] = useState(false);
  const [busy, setBusy] = useState(false);
  const pending = useRef<AbortController>(undefined);
  useLayoutEffect(() => () => pending.current?.abort(), [mx, source]);
  const start = async () => {
    if (pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    setError(false);
    setBusy(true);
    try {
      const { event_id: rootId } = await startLinkedThread(mx, source, body);
      if (controller.signal.aborted) return;
      onClose();
      navigateRoomThread(source.roomId, rootId, undefined, {
        preserveOverviewOrigin: true,
        returnToOrigin: true,
      });
    } catch {
      if (!controller.signal.aborted) setError(true);
    } finally {
      pending.current = undefined;
      if (!controller.signal.aborted) setBusy(false);
    }
  };
  return (
    <FormSheet
      title={t('threadLinks.start')}
      closeLabel={t('threadLinks.close')}
      onClose={onClose}
      busy={busy}
      footer={
        <SheetActions>
          <KitButton tone="primary" disabled={busy || !body.trim()} onClick={() => void start()}>
            {t('threadLinks.create')}
          </KitButton>
        </SheetActions>
      }
    >
      <TextAreaField
        label={t('threadLinks.firstMessage')}
        value={body}
        rows={4}
        disabled={busy}
        error={error ? t('threadLinks.failed') : undefined}
        onChange={(event) => setBody(event.currentTarget.value)}
      />
    </FormSheet>
  );
}
