import { createPortal } from 'react-dom';
import { useEffect } from 'react';
import { atom, useAtom, useAtomValue } from 'jotai';
import { Box, Text } from 'folds';
import { useTranslation } from 'react-i18next';
import {
  ClientEvent,
  KnownMembership,
  RoomEvent,
  type MatrixClient,
  type RoomEventHandlerMap,
} from 'matrix-js-sdk';
import { isClientDeactivated } from '../matrix/client/closeClient';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { useForgetRoom, usePendingRoomExit } from '../navigation/useRoomExit';
import { AsyncStatus, useAsyncCallback } from '../lib/hooks/useAsyncCallback';
import { matchesEnum } from '../lib/matchesEnum';
import { revealDirectionControls } from '../ui/directional';
import { ErrorDetail } from '../ui/ErrorDetail';
import { Surface } from '../ui/glass/GlassPrimitives';
import { KitButton } from '../ui/kit/Button';
import { coverNoticeSlotAtom, pageNoticeSlotAtom } from '../ui/noticeSlots';
import { noticeCard } from '../ui/noticeSlots.css';

type ForgetIssue = { client: MatrixClient; label?: string; error?: unknown };
export const forgetRoomIssueAtom = atom<ReadonlyMap<string, ForgetIssue>>(new Map());

/** A failed optional Forget is not a failed Leave; retry only Forget, from the next page. */
export function ForgetRoomNotice() {
  const { t } = useTranslation();
  const client = useMatrixClient();
  const [issues, setIssues] = useAtom(forgetRoomIssueAtom);
  const coverSlot = useAtomValue(coverNoticeSlotAtom);
  const pageSlot = useAtomValue(pageNoticeSlotAtom);
  const slot = coverSlot ?? pageSlot;
  const pending = usePendingRoomExit();
  const [retry, forget] = useAsyncCallback(useForgetRoom());
  useEffect(() => {
    const clearIssue = (roomId: string) =>
      setIssues((current) => {
        if (current.get(roomId)?.client !== client || isClientDeactivated(client)) return current;
        const updated = new Map(current);
        updated.delete(roomId);
        return updated;
      });
    const onMembership: RoomEventHandlerMap[RoomEvent.MyMembership] = (room, membership) => {
      if (matchesEnum(membership, KnownMembership.Join)) clearIssue(room.roomId);
    };
    // The SDK emits DeleteRoom after any successful local Forget, not just a notice retry.
    client.on(ClientEvent.DeleteRoom, clearIssue);
    client.on(RoomEvent.MyMembership, onMembership);
    return () => {
      client.removeListener(ClientEvent.DeleteRoom, clearIssue);
      client.removeListener(RoomEvent.MyMembership, onMembership);
    };
  }, [client, setIssues]);
  const entry = [...issues].find(([, issue]) => issue.client === client && 'error' in issue);
  if (!slot || !entry) return null;
  const [roomId, issue] = entry;
  const busy = retry.status === AsyncStatus.Loading;
  const update = (next?: ForgetIssue) =>
    setIssues((current) => {
      if (current.get(roomId) !== issue || isClientDeactivated(client)) return current;
      const updated = new Map(current);
      if (next) updated.set(roomId, next);
      else updated.delete(roomId);
      return updated;
    });
  return createPortal(
    <Surface
      variant="Critical"
      data-cover-notice=""
      style={{ ...noticeCard, maxInlineSize: 'min(24rem, 100%)', flexShrink: 0 }}
    >
      <Box direction="Column" gap="200">
        <Text size="T300" role="alert" style={{ overflowWrap: 'anywhere' }}>
          {issue.label && (
            <Text as="bdi" size="B300" style={{ display: 'block' }}>
              {revealDirectionControls(issue.label)}
            </Text>
          )}
          {t('sharedUi.leaveRoomPrompt.partialFailure')}
          <ErrorDetail error={issue.error} />
        </Text>
        <Box gap="200" wrap="Wrap">
          <KitButton
            size="sm"
            disabled={busy || (pending?.preview && pending.roomId === roomId)}
            onClick={() =>
              void forget(roomId).catch((error: unknown) => update({ ...issue, error }))
            }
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
