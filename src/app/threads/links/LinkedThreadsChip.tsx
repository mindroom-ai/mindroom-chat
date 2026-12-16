import { useCallback, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { Box, Icon, Icons, Text } from 'folds';
import { useTranslation } from 'react-i18next';
import { MatrixError, type Room } from 'matrix-js-sdk';
import { SENDER_IGNORED } from '../../event-store/cache/useRoomEvent';
import { isThreadHistoryUnavailable } from '../../event-store/engine/threadRelationsFetcher';
import { endpointKey, type ThreadEndpoint } from '../../event-store/thread-links/threadLinkIndex';
import { useThreadSummaryStateMap } from '../../event-store/threads/threadSummaryState';
import { getThreadTimelineEvents } from '../../event-store/timeline/linkedTimelines';
import { abortDeadline } from '../../lib/combineAbortSignals';
import { ScreenSize, useScreenSizeContext } from '../../lib/hooks/useScreenSize';
import { useIgnoredUsers } from '../../matrix/hooks/useIgnoredUsers';
import { useMatrixClient, useOptionalMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { useActiveSession } from '../../matrix/session/useSessionStore';
import { useRoomNavigate } from '../../navigation/useRoomNavigate';
import { BottomSheet } from '../../ui/BottomSheet';
import { DialogCloseButton, SheetScrollArea } from '../../ui/DialogChrome';
import { ownDirectionLine, revealDirectionControls } from '../../ui/directional';
import { KitButton } from '../../ui/kit/Button';
import { PickerPopover, usePicker } from '../../ui/kit/PickerPopover';
import { useObservedThreadRoot } from '../useObservedThreadRoot';
import {
  canWriteThreadLink,
  findMessage,
  isThreadLinkAuthorVisible,
  unlinkThreads,
} from './threadLinkActions';
import { getThreadLinkDetail, getThreadLinkTitle } from './threadLinkTitle';
import { useThreadLinks } from './useThreadLinks';
import * as css from './ThreadLinks.css';

function ConnectionRow({
  source,
  other,
  room,
  onClose,
  lookup,
}: {
  source: ThreadEndpoint;
  other: ThreadEndpoint;
  room: Room;
  onClose: () => void;
  lookup: RefObject<{ key: string; controller: AbortController } | undefined>;
}) {
  const { t, i18n } = useTranslation();
  const mx = useMatrixClient();
  const { navigateRoomThread } = useRoomNavigate();
  const sessionId = useActiveSession()?.sessionId;
  const summaries = useThreadSummaryStateMap({ sessionId, roomId: room.roomId });
  const ignored = useIgnoredUsers();
  const { thread, root } = useObservedThreadRoot(room, other.threadId);
  const authorVisible = !root || isThreadLinkAuthorVisible(root, ignored);
  const visibleRoot =
    root && root.getSender() && !root.isRedacted() && authorVisible ? root : undefined;
  const title =
    !root || visibleRoot
      ? getThreadLinkTitle(room, visibleRoot, thread, summaries.get(other.threadId))
      : undefined;
  const untitledTs = title ? undefined : visibleRoot?.getTs();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<'failed' | 'unavailable'>();
  const key = endpointKey(other);
  useLayoutEffect(
    () => () => {
      if (lookup.current?.key === key) lookup.current.controller.abort();
    },
    [key, lookup]
  );
  const openThread = async () => {
    if (!authorVisible) return setError('unavailable');
    if (!root) {
      if (lookup.current) return;
      const controller = new AbortController();
      lookup.current = { key, controller };
      setBusy(true);
      setError(undefined);
      const deadline = abortDeadline(8_000, controller.signal);
      const hasReplies = !!thread && getThreadTimelineEvents(thread).length > 0;
      // Check without decryption. Visible replies can outlive a missing root, not override an ignore.
      const unavailable = await findMessage(mx, room, other.threadId, deadline.signal, false)
        .then(
          (event) =>
            event ? !isThreadLinkAuthorVisible(event, mx.getIgnoredUsers()) : !hasReplies,
          (error: unknown) =>
            (error instanceof MatrixError && error.errcode === SENDER_IGNORED) ||
            (!hasReplies && isThreadHistoryUnavailable(error))
        )
        .finally(deadline.stop);
      lookup.current = undefined;
      if (controller.signal.aborted) return;
      setBusy(false);
      if (unavailable) return setError('unavailable');
    }
    onClose();
    navigateRoomThread(other.roomId, other.threadId, undefined, { preserveOverviewOrigin: true });
  };
  const unlink = async () => {
    setBusy(true);
    setError(undefined);
    try {
      await unlinkThreads(mx, source, other);
    } catch {
      setError('failed');
    } finally {
      setBusy(false);
    }
  };
  return (
    <div>
      <div className={css.Row}>
        <KitButton
          size="sm"
          fill="None"
          className={css.TitleButton}
          disabled={busy}
          onClick={() => void openThread()}
        >
          <span className={css.Title}>
            <Text as="span" size="T300" truncate {...ownDirectionLine}>
              {revealDirectionControls(title ?? t('threadLinks.untitled'))}
            </Text>
            {(other.roomId !== source.roomId || untitledTs !== undefined) && (
              <Text as="span" size="T200" priority="300" truncate {...ownDirectionLine}>
                {revealDirectionControls(getThreadLinkDetail(room, i18n.language, untitledTs))}
              </Text>
            )}
          </span>
        </KitButton>
        {(canWriteThreadLink(mx, room) || canWriteThreadLink(mx, mx.getRoom(source.roomId))) && (
          <KitButton size="sm" className={css.Unlink} disabled={busy} onClick={() => void unlink()}>
            {t('threadLinks.unlink')}
          </KitButton>
        )}
      </div>
      {error && (
        <Text role="alert" size="T200">
          {error === 'unavailable' ? t('thread.notFound') : t('threadLinks.failed')}
        </Text>
      )}
    </div>
  );
}

export function LinkedThreadsChip(props: { room: Room; threadId: string }) {
  return useOptionalMatrixClient() ? <ActiveLinkedThreadsChip {...props} /> : null;
}

function ActiveLinkedThreadsChip({ room, threadId }: { room: Room; threadId: string }) {
  const { t, i18n } = useTranslation();
  const mx = useMatrixClient();
  const phone = useScreenSizeContext() === ScreenSize.Mobile;
  const source = { roomId: room.roomId, threadId };
  const links = useThreadLinks(room, threadId, true);
  const { triggerProps, popoverProps, toggle } = usePicker('dialog', !links.length);
  const lookup = useRef<{ key: string; controller: AbortController }>(undefined);
  const { close: closePicker, open } = popoverProps;
  const close = useCallback(() => {
    lookup.current?.controller.abort();
    closePicker();
  }, [closePicker]);
  if (!links.length) return null;

  const count = links.length.toLocaleString(i18n.language);
  const label = t('threadLinks.count', { count });
  const trigger = (
    <KitButton
      {...triggerProps}
      aria-controls={phone ? undefined : triggerProps['aria-controls']}
      size="sm"
      fill="None"
      aria-label={label}
      title={label}
      data-linked-threads
      onClick={open ? close : toggle}
      before={<Icon src={Icons.Link} size="100" aria-hidden />}
    >
      {count}
    </KitButton>
  );
  const rows = (
    <div className={css.Body}>
      {links.map(({ other }) => {
        const targetRoom = mx.getRoom(other.roomId);
        return (
          targetRoom && (
            <ConnectionRow
              key={endpointKey(other)}
              room={targetRoom}
              source={source}
              other={other}
              onClose={close}
              lookup={lookup}
            />
          )
        );
      })}
    </div>
  );

  return phone ? (
    <>
      {trigger}
      {open && (
        <BottomSheet
          title={t('threadLinks.title')}
          closeLabel={t('sharedUi.textViewer.close')}
          requestClose={close}
          fitContent
        >
          {rows}
        </BottomSheet>
      )}
    </>
  ) : (
    <PickerPopover
      {...popoverProps}
      close={close}
      trigger={trigger}
      label={t('threadLinks.title')}
      panelClassName={css.Panel}
    >
      <Box className={css.Heading} alignItems="Center" justifyContent="SpaceBetween">
        <Text as="h2" size="H5">
          {t('threadLinks.title')}
        </Text>
        <DialogCloseButton label={t('sharedUi.textViewer.close')} onClick={close} />
      </Box>
      <SheetScrollArea>{open && rows}</SheetScrollArea>
    </PickerPopover>
  );
}
