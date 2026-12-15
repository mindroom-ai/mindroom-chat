import { useState } from 'react';
import { Box, Icon, Icons, Text } from 'folds';
import { useTranslation } from 'react-i18next';
import type { Room } from 'matrix-js-sdk';
import {
  endpointKey,
  type LinkEvidence,
  type ThreadConnection,
  type ThreadEndpoint,
} from '../../event-store/thread-links/threadLinkEvidence';
import { threadLinkIndex } from '../../event-store/thread-links/threadLinkIndex';
import { getLocalizedThreadMessagePreviewText } from '../../event-store/threads/threadMessagePreview';
import { ScreenSize, useScreenSizeContext } from '../../lib/hooks/useScreenSize';
import { useMatrixClient, useOptionalMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { useRoomNavigate } from '../../navigation/useRoomNavigate';
import { BottomSheet } from '../../ui/BottomSheet';
import { DialogCloseButton, SheetScrollArea } from '../../ui/DialogChrome';
import { ownDirectionLine, revealDirectionControls } from '../../ui/directional';
import { IconButton } from '../../ui/glass/GlassPrimitives';
import { KitButton } from '../../ui/kit/Button';
import { PickerPopover, usePicker } from '../../ui/kit/PickerPopover';
import { SectionLabel } from '../../ui/kit/PropertyList';
import { useThreadTitle } from '../fork/ThreadForkDivider';
import { useThreadTags } from '../tags/useThreadTags';
import { canWriteThreadLink, unlinkThreads } from './threadLinkActions';
import { ThreadLinkPicker } from './ThreadLinkPicker';
import { useThreadLinks } from './useThreadLinks';
import * as css from './ThreadLinks.css';

const reason = ({ kind, outgoing }: LinkEvidence) => {
  switch (kind) {
    case 'started':
      return outgoing ? 'threadLinks.started' : 'threadLinks.startedFrom';
    case 'sent':
      return outgoing ? 'threadLinks.sent' : 'threadLinks.sentFrom';
    case 'fork':
      return outgoing ? 'threadLinks.forked' : 'threadLinks.forkedFrom';
    case 'manual':
      return 'threadLinks.manual';
    case 'reference':
      return outgoing ? 'threadLinks.reference' : 'threadLinks.referencedBy';
  }
};

function ConnectionRow({
  source,
  room,
  connection,
  onJump,
}: {
  source: ThreadEndpoint;
  room: Room;
  connection: ThreadConnection;
  onJump: (target: ThreadEndpoint, eventId: string) => void;
}) {
  const { t, i18n } = useTranslation();
  const mx = useMatrixClient();
  const index = threadLinkIndex(mx);
  const { other, evidence } = connection;
  const root = index.root(other);
  const title = useThreadTitle(room, other.threadId, root, undefined);
  const status = useThreadTags(room, other.threadId);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const strongest = evidence[0];
  if (!strongest || !root) return null;
  const anchor = index.event(room.roomId, strongest.there);
  const preview =
    anchor && getLocalizedThreadMessagePreviewText(index.currentContent(room.roomId, anchor), t);
  const canUnlink =
    evidence.some(({ manualId }) => manualId) &&
    [room, mx.getRoom(source.roomId)].some((candidate) => canWriteThreadLink(mx, candidate));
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
  const seen = new Set<string>();
  const jumps = evidence.filter((item) => {
    const key = JSON.stringify([item.kind === 'reference' ? item.kind : reason(item), item.there]);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  const multipleReferences = jumps.filter(({ kind }) => kind === 'reference').length > 1;
  let referenceNumber = 0;
  return (
    <div className={css.Entry}>
      <Box alignItems="Center" gap="100">
        <KitButton
          size="sm"
          fill="None"
          className={css.TitleButton}
          onClick={() => onJump(other, strongest.there)}
        >
          <Text as="span" size="T300" truncate {...ownDirectionLine}>
            {revealDirectionControls(title)}
          </Text>
        </KitButton>
        {canUnlink && (
          <IconButton
            aria-label={t('threadLinks.unlink')}
            title={t('threadLinks.unlink')}
            size="300"
            variant="SurfaceVariant"
            disabled={busy}
            onClick={() => void unlink()}
          >
            <Icon src={Icons.Cross} size="100" aria-hidden />
          </IconButton>
        )}
      </Box>
      <Box gap="200" wrap="Wrap">
        {other.roomId !== source.roomId && (
          <Text size="T200" priority="300" {...ownDirectionLine}>
            {revealDirectionControls(room.name)}
          </Text>
        )}
        {status.isResolved && (
          <Text size="T200" priority="300">
            {t('threadLinks.resolved')}
          </Text>
        )}
        {!status.isResolved && (status.snoozedUntilTs ?? 0) > Date.now() && (
          <Text size="T200" priority="300">
            {t('threadLinks.snoozed')}
          </Text>
        )}
      </Box>
      {strongest.kind !== 'reference' && preview && preview !== title && (
        <Text size="T200" priority="300" truncate {...ownDirectionLine}>
          {preview}
        </Text>
      )}
      <div className={css.Reasons}>
        {jumps.map((item) => {
          const label = reason(item);
          const reference = item.kind === 'reference';
          const message = index.event(room.roomId, item.there);
          const description =
            message &&
            getLocalizedThreadMessagePreviewText(index.currentContent(room.roomId, message), t);
          const time = message && new Date(message.getTs()).toLocaleString(i18n.language);
          return (
            <KitButton
              key={JSON.stringify([label, item.there])}
              size="sm"
              fill="Soft"
              className={reference ? css.Reference : undefined}
              title={description || time}
              onClick={() => onJump(other, item.there)}
            >
              <span>
                {t(label)}
                {reference && multipleReferences && (
                  <>
                    {' '}
                    <bdi>{(++referenceNumber).toLocaleString(i18n.language)}</bdi>
                  </>
                )}
              </span>
              {reference && (description || time) && (
                <Text as="span" size="T200" priority="300" truncate {...ownDirectionLine}>
                  {description || time}
                </Text>
              )}
            </KitButton>
          );
        })}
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
  const mx = useOptionalMatrixClient();
  return mx ? <ActiveLinkedThreadsChip {...props} /> : null;
}

function ActiveLinkedThreadsChip({ room, threadId }: { room: Room; threadId: string }) {
  const { t, i18n } = useTranslation();
  const mx = useMatrixClient();
  const phone = useScreenSizeContext() === ScreenSize.Mobile;
  const source = { roomId: room.roomId, threadId };
  const links = useThreadLinks(room, threadId, true);
  const index = threadLinkIndex(mx);
  const visible = links.filter(({ other }) => index.root(other));
  const { triggerProps, popoverProps, toggle } = usePicker('dialog', !visible.length);
  const [adding, setAdding] = useState(false);
  const { navigateRoomThread } = useRoomNavigate();
  const close = popoverProps.close;
  const label = t('threadLinks.count', { count: visible.length.toLocaleString(i18n.language) });
  const onJump = (other: ThreadEndpoint, eventId: string) => {
    if (!index.locate(other.roomId, eventId, other.threadId)) return;
    close();
    navigateRoomThread(other.roomId, other.threadId, eventId, {
      preserveOverviewOrigin: true,
    });
  };
  const rows = (items: readonly ThreadConnection[]) =>
    items.map((connection) => {
      const targetRoom = mx.getRoom(connection.other.roomId);
      return (
        targetRoom && (
          <ConnectionRow
            key={endpointKey(connection.other)}
            room={targetRoom}
            source={source}
            connection={connection}
            onJump={onJump}
          />
        )
      );
    });
  const connected = visible.filter(({ evidence }) => evidence[0]?.kind !== 'reference');
  const referenceOnly = visible.filter(({ evidence }) => evidence[0]?.kind === 'reference');
  const references = referenceOnly.filter(({ evidence }) =>
    evidence.some(({ outgoing }) => outgoing)
  );
  const backlinks = referenceOnly.filter(
    ({ evidence }) => !evidence.some(({ outgoing }) => outgoing)
  );
  const body = (
    <div className={css.Body}>
      {connected.length > 0 && (
        <section className={css.Group}>
          <SectionLabel>{t('threadLinks.connected')}</SectionLabel>
          {rows(connected)}
        </section>
      )}
      {(
        [
          [references, 'references'],
          [backlinks, 'backlinks'],
        ] as const
      ).map(
        ([items, kind]) =>
          items.length > 0 && (
            <details key={kind} open>
              <summary className={css.Disclosure}>
                {t(`threadLinks.${kind}`, { count: items.length.toLocaleString(i18n.language) })}
                <Icon className={css.Chevron} src={Icons.ChevronBottom} size="100" aria-hidden />
              </summary>
              <div className={css.Group}>{rows(items)}</div>
            </details>
          )
      )}
      {canWriteThreadLink(mx, room) && (
        <KitButton
          fill="None"
          onClick={() => {
            close();
            setAdding(true);
          }}
        >
          {t('threadLinks.choose')}
        </KitButton>
      )}
    </div>
  );
  const trigger = visible.length ? (
    <KitButton
      {...triggerProps}
      size="sm"
      fill="None"
      aria-label={label}
      title={label}
      data-linked-threads
      onClick={toggle}
      before={<Icon src={Icons.Link} size="100" aria-hidden />}
    >
      {visible.length.toLocaleString(i18n.language)}
    </KitButton>
  ) : null;
  return (
    <>
      {phone ? (
        <>
          {trigger}
          {popoverProps.open && (
            <BottomSheet
              title={t('threadLinks.title')}
              closeLabel={t('threadLinks.close')}
              requestClose={close}
              fitContent
            >
              {body}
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
            <DialogCloseButton label={t('threadLinks.close')} onClick={close} />
          </Box>
          <SheetScrollArea>{body}</SheetScrollArea>
        </PickerPopover>
      )}
      {adding && (
        <ThreadLinkPicker room={room} threadId={threadId} onClose={() => setAdding(false)} />
      )}
    </>
  );
}
