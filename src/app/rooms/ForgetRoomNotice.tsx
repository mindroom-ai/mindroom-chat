import { createPortal } from 'react-dom';
import { atom, useAtom, useAtomValue } from 'jotai';
import { Box, Text } from 'folds';
import { useTranslation } from 'react-i18next';
import type { MatrixClient } from 'matrix-js-sdk';
import { isClientDeactivated } from '../matrix/client/closeClient';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { AsyncStatus, useAsyncCallback } from '../lib/hooks/useAsyncCallback';
import { ErrorDetail } from '../ui/ErrorDetail';
import { Surface } from '../ui/glass/GlassPrimitives';
import { KitButton } from '../ui/kit/Button';
import { coverNoticeSlotAtom, pageNoticeSlotAtom } from '../ui/noticeSlots';
import { noticeCard } from '../ui/noticeSlots.css';

type ForgetIssue = { client: MatrixClient; roomId: string; error: unknown };
export const forgetRoomIssueAtom = atom<ForgetIssue>();

/** A failed optional Forget is not a failed Leave; retry only Forget, from the next page. */
export function ForgetRoomNotice() {
  const { t } = useTranslation();
  const client = useMatrixClient();
  const [issue, setIssue] = useAtom(forgetRoomIssueAtom);
  const coverSlot = useAtomValue(coverNoticeSlotAtom);
  const pageSlot = useAtomValue(pageNoticeSlotAtom);
  const slot = coverSlot ?? pageSlot;
  const [retry, forget] = useAsyncCallback((roomId: string) => client.forget(roomId));
  if (!slot || issue?.client !== client) return null;
  const busy = retry.status === AsyncStatus.Loading;
  const update = (next?: ForgetIssue) =>
    setIssue((current) => (current === issue ? next : current));
  return createPortal(
    <Surface
      variant="Critical"
      data-cover-notice=""
      style={{ ...noticeCard, maxInlineSize: 'min(24rem, 100%)', flexShrink: 0 }}
    >
      <Box direction="Column" gap="200">
        <Text size="T300" role="alert" style={{ overflowWrap: 'anywhere' }}>
          {t('sharedUi.leaveRoomPrompt.partialFailure')}
          <ErrorDetail error={issue.error} />
        </Text>
        <Box gap="200" wrap="Wrap">
          <KitButton
            size="sm"
            disabled={busy}
            onClick={() => {
              if (isClientDeactivated(client)) return;
              void forget(issue.roomId).then(
                () => update(),
                (error: unknown) => update({ ...issue, error })
              );
            }}
          >
            {t('sharedUi.leaveRoomPrompt.retryForget')}
          </KitButton>
          <KitButton size="sm" disabled={busy} onClick={() => update()}>
            {t('sharedUi.leaveRoomPrompt.close')}
          </KitButton>
        </Box>
      </Box>
    </Surface>,
    slot
  );
}
