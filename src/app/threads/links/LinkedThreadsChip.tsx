import { useState } from 'react';
import { Box, Icon, Icons, Text } from 'folds';
import { useTranslation } from 'react-i18next';
import type { Room } from 'matrix-js-sdk';
import { endpointKey, type ThreadEndpoint } from '../../event-store/thread-links/threadLinkIndex';
import { useThreadSummaryStateMap } from '../../event-store/threads/threadSummaryState';
import { ScreenSize, useScreenSizeContext } from '../../lib/hooks/useScreenSize';
import { useIgnoredUsers } from '../../matrix/hooks/useIgnoredUsers';
import { useMatrixClient, useOptionalMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { useActiveSession } from '../../matrix/session/useSessionStore';
import { useRoomNavigate } from '../../navigation/useRoomNavigate';
import { BottomSheet } from '../../ui/BottomSheet';
import { DialogCloseButton, SheetScrollArea } from '../../ui/DialogChrome';
import { SheetRow, SheetRowActionIdle } from '../../ui/DialogChrome.css';
import { ownDirectionLine, revealDirectionControls } from '../../ui/directional';
import { IconButton } from '../../ui/glass/GlassPrimitives';
import { KitButton } from '../../ui/kit/Button';
import { PickerPopover, usePicker } from '../../ui/kit/PickerPopover';
import { useObservedThreadRoot } from '../useObservedThreadRoot';
import { canWriteThreadLink, unlinkThreads } from './threadLinkActions';
import { getThreadLinkTitle } from './threadLinkTitle';
import { useThreadLinks } from './useThreadLinks';
import * as css from './ThreadLinks.css';

function ConnectionRow({
  source,
  other,
  room,
  onClose,
}: {
  source: ThreadEndpoint;
  other: ThreadEndpoint;
  room: Room;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const mx = useMatrixClient();
  const { navigateRoomThread } = useRoomNavigate();
  const sessionId = useActiveSession()?.sessionId;
  const summaries = useThreadSummaryStateMap({ sessionId, roomId: room.roomId });
  const ignored = useIgnoredUsers();
  const { thread, root } = useObservedThreadRoot(room, other.threadId);
  const sender = root?.getSender();
  const title =
    root && sender && !ignored.includes(sender)
      ? getThreadLinkTitle(room, root, thread, summaries.get(other.threadId))
      : undefined;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const unlink = async () => {
    setBusy(true);
    setError(false);
    try {
      await unlinkThreads(mx, source, other);
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div>
      <div className={SheetRow}>
        <KitButton
          size="sm"
          fill="None"
          className={css.TitleButton}
          onClick={() => {
            onClose();
            navigateRoomThread(other.roomId, other.threadId, undefined, {
              preserveOverviewOrigin: true,
            });
          }}
        >
          <span className={css.Title}>
            <Text as="span" size="T300" truncate {...ownDirectionLine}>
              {revealDirectionControls(title ?? t('threadLinks.untitled'))}
            </Text>
            {other.roomId !== source.roomId && (
              <Text as="span" size="T200" priority="300" truncate {...ownDirectionLine}>
                {revealDirectionControls(room.name)}
              </Text>
            )}
          </span>
        </KitButton>
        {(canWriteThreadLink(mx, room) || canWriteThreadLink(mx, mx.getRoom(source.roomId))) && (
          <IconButton
            aria-label={t('threadLinks.unlink')}
            title={t('threadLinks.unlink')}
            size="300"
            variant="SurfaceVariant"
            className={SheetRowActionIdle}
            disabled={busy}
            onClick={() => void unlink()}
          >
            <Icon src={Icons.Cross} size="100" aria-hidden />
          </IconButton>
        )}
      </div>
      {error && (
        <Text role="alert" size="T200">
          {t('threadLinks.failed')}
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
  if (!links.length) return null;

  const { close, open } = popoverProps;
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
      onClick={toggle}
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
      <SheetScrollArea>{rows}</SheetScrollArea>
    </PickerPopover>
  );
}
