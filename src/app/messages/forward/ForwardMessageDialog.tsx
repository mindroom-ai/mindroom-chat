import { useTranslation } from 'react-i18next';
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useAtomValue } from 'jotai';
import { Avatar, Box, Checkbox, Icon, Icons, Switch, Text } from 'folds';
import { MatrixEventEvent, type MatrixEvent, type Room } from 'matrix-js-sdk';
import { RoomAvatar, RoomIcon } from '../../avatars/RoomAvatar';
import { UserAvatar } from '../../avatars/UserAvatar';
import { useOptionalClientConfig } from '../../config/useClientConfig';
import { loadRoomThreads } from '../../event-store/threads/roomThreadList';
import { useLatestRef } from '../../lib/hooks/useLatestRef';
import { ScreenSize, useScreenSizeContext } from '../../lib/hooks/useScreenSize';
import { setOverlayOpener } from '../../lib/overlayFocus';
import { useAgentTrustVersion } from '../../matrix/hooks/useAgentTrustVersion';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { useMediaAuthentication } from '../../matrix/hooks/useMediaAuthentication';
import { useMediaConfig } from '../../matrix/hooks/useMediaConfig';
import { useRoomMembers } from '../../matrix/hooks/useRoomMembers';
import { getDirectPartnerId, getDirectRoomAvatarUrl, getRoomAvatarUrl } from '../../matrix/room';
import { isTrustedMindroomAgent } from '../../matrix/protocol/agentTrustStore';
import { getCachedLongTextContent, getLongTextSource } from '../../matrix/protocol/longText';
import { navigationRoomsAtom } from '../../matrix/state/archivedRooms';
import { mDirectAtom } from '../../matrix/state/mDirectList';
import { SheetScrollArea } from '../../ui/DialogChrome';
import { ownDirectionLine, revealDirectionControls } from '../../ui/directional';
import { KitButton } from '../../ui/kit/Button';
import { FormSheet } from '../../ui/kit/FormSheet';
import { SectionLabel, SheetActions } from '../../ui/kit/PropertyList';
import { Select } from '../../ui/kit/Select';
import { TextField } from '../../ui/kit/TextField';
import { useLongTextResolvedContent } from '../content/useResolvedMessageContent';
import {
  ForwardError,
  type ForwardErrorCode,
  getForwardSource,
  getForwardSourceRef,
  isEncryptedForwardSource,
  prepareForwardContent,
} from './forwardContent';
import {
  getForwardTargets,
  getForwardThreads,
  hasActiveRoomAgentForForward,
  type ForwardTarget,
} from './forwardTargets';
import { sendForward } from './sendForward';
import * as css from './ForwardMessageDialog.css';

const errorKeys = {
  agentConfirmationRequired: 'featureUi.forwardMessage.agentConfirmationRequired',
  encrypted_to_plaintext: 'featureUi.forwardMessage.encrypted_to_plaintext',
  encryptedText: 'featureUi.forwardMessage.encryptedText',
  longTextLoading: 'featureUi.forwardMessage.longTextLoading',
  longTextUnavailable: 'featureUi.forwardMessage.longTextUnavailable',
  tooLarge: 'featureUi.forwardMessage.tooLarge',
  mediaTooLarge: 'featureUi.forwardMessage.mediaTooLarge',
  invalidMedia: 'featureUi.forwardMessage.invalidMedia',
  noShareableText: 'featureUi.forwardMessage.noShareableText',
  unresolvedToolRows: 'featureUi.forwardMessage.unresolvedToolRows',
  invalidSource: 'featureUi.forwardMessage.invalidSource',
  invalidTarget: 'featureUi.forwardMessage.invalidTarget',
  inactive: 'featureUi.forwardMessage.inactive',
  busy: 'featureUi.forwardMessage.busy',
  failed: 'featureUi.forwardMessage.failed',
} as const satisfies Record<ForwardErrorCode, string>;

function TargetAvatar({ target, useAuth }: { target: ForwardTarget; useAuth: boolean }) {
  const mx = useMatrixClient();
  const { room, dm } = target;
  const fallback = () => <RoomIcon joinRule={room.getJoinRule()} />;
  return (
    <Avatar size="300" radii={dm ? 'Pill' : '300'}>
      {dm ? (
        <UserAvatar
          userId={getDirectPartnerId(room) ?? room.roomId}
          src={getDirectRoomAvatarUrl(mx, room, 64, useAuth)}
          alt=""
          renderFallback={fallback}
        />
      ) : (
        <RoomAvatar
          roomId={room.roomId}
          src={getRoomAvatarUrl(mx, room, 64, useAuth)}
          alt=""
          renderFallback={fallback}
        />
      )}
    </Avatar>
  );
}

export function ForwardMessageDialog({
  room,
  event,
  sourceIsThreadRoot,
  opener,
  onClose,
}: {
  room: Room;
  event: MatrixEvent;
  sourceIsThreadRoot?: boolean;
  opener?: HTMLElement;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const screenSize = useScreenSizeContext();
  const [focusSearch] = useState(screenSize !== ScreenSize.Mobile);
  const groupId = useId();
  const mx = useMatrixClient();
  const active = useLatestRef(mx);
  const roomIds = useAtomValue(navigationRoomsAtom);
  const dmIds = useAtomValue(mDirectAtom);
  const mediaConfig = useMediaConfig();
  const useAuth = useMediaAuthentication();
  const linkSchemes = useOptionalClientConfig()?.messageRendering?.additionalAllowedUriSchemes;
  const [query, setQuery] = useState('');
  const [roomId, setRoomId] = useState<string>();
  const [threadId, setThreadId] = useState('');
  const [note, setNote] = useState('');
  const [sourceLinkChoice, setSourceLinkChoice] = useState<boolean>();
  const sourceDisclosureId = useId();
  const [agentConsent, setAgentConsent] = useState<{ room: Room; threadId: string }>();
  const agentDisclosureId = useId();
  const [sending, setSending] = useState(false);
  const [dispatched, setDispatched] = useState(false);
  const [error, setError] = useState<ForwardErrorCode>();
  const attempt = useRef<{ controller: AbortController; dispatched: boolean }>(undefined);
  const searchRef = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => {
    const search = searchRef.current;
    if (search && opener) setOverlayOpener(search, opener);
    if (focusSearch) search?.focus({ preventScroll: true });
  }, [focusSearch, opener]);
  useLayoutEffect(() => () => attempt.current?.controller.abort(), [mx]);

  const currentEvent = room.findEventById(event.getId() ?? '') ?? event;
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    let mounted = true;
    const refresh = () => setRevision((value) => value + 1);
    const refreshAfterRedaction = () =>
      queueMicrotask(() => {
        if (mounted) refresh();
      });
    currentEvent.on(MatrixEventEvent.Replaced, refresh);
    currentEvent.on(MatrixEventEvent.BeforeRedaction, refreshAfterRedaction);
    currentEvent.on(MatrixEventEvent.Decrypted, refresh);
    return () => {
      mounted = false;
      currentEvent.removeListener(MatrixEventEvent.Replaced, refresh);
      currentEvent.removeListener(MatrixEventEvent.BeforeRedaction, refreshAfterRedaction);
      currentEvent.removeListener(MatrixEventEvent.Decrypted, refresh);
    };
  }, [currentEvent]);
  const source = useMemo(() => {
    void revision;
    return getForwardSource(room, currentEvent);
  }, [room, currentEvent, revision]);
  const sourceEncrypted = isEncryptedForwardSource(room, currentEvent, source);
  const longEnvelope = source?.kind === 'text' && source.longText ? source.content : undefined;
  const longText = useMemo(() => longEnvelope && getLongTextSource(longEnvelope), [longEnvelope]);
  const resolved = useLongTextResolvedContent(longText, !sourceEncrypted);
  const hydrated = longText && getCachedLongTextContent(longText, mx);
  const toolRows = isTrustedMindroomAgent(currentEvent.getSender(), mx.getUserId(), room);
  const filtered = useMemo(
    () => getForwardTargets(mx, roomIds, dmIds, sourceEncrypted, query),
    [mx, roomIds, dmIds, sourceEncrypted, query]
  );
  const selected = filtered.find((target) => target.room.roomId === roomId);
  const targetRoom = selected?.room;
  const sameRoom = targetRoom?.roomId === room.roomId;
  const includeSourceLink = !!targetRoom && (sourceLinkChoice ?? sameRoom);
  const members = useRoomMembers(mx, targetRoom?.roomId);
  useAgentTrustVersion(targetRoom?.roomId, mx);
  const agentRoom = hasActiveRoomAgentForForward(targetRoom, members) ? targetRoom : undefined;
  const allowAgentTrigger =
    !!agentConsent && agentConsent.room === agentRoom && agentConsent.threadId === threadId;
  if (agentConsent && !allowAgentTrigger) setAgentConsent(undefined);
  const selectRoom = (id?: string) => {
    if (roomId !== id || threadId) setSourceLinkChoice(undefined);
    setRoomId(id);
    setThreadId('');
    setError(undefined);
  };
  if (roomId && !selected) selectRoom();
  let warning: ForwardErrorCode | undefined;
  let preview: string | undefined;
  try {
    if (!source) throw new ForwardError('invalidSource');
    if (!sourceEncrypted && longText && !resolved && !hydrated)
      throw new ForwardError('longTextLoading');
    const options = {
      sourceEncrypted,
      hydrated,
      toolRows,
      targetThreadRootId: threadId || undefined,
      linkSchemes,
    };
    preview = prepareForwardContent(source, options).previewBody;
    const sourceRef = includeSourceLink
      ? getForwardSourceRef(room, currentEvent, sourceIsThreadRoot)
      : undefined;
    // Keep the preview even when the note or source reference makes the outgoing event too large.
    if (sourceRef || note.trim()) prepareForwardContent(source, { ...options, note, sourceRef });
  } catch (problem) {
    warning = problem instanceof ForwardError ? problem.code : 'failed';
  }

  const [threadRevision, setThreadRevision] = useState(0);
  useEffect(() => {
    if (!targetRoom || selected?.blockedReason) return undefined;
    const controller = new AbortController();
    const refresh = () => {
      if (!controller.signal.aborted) setThreadRevision((value) => value + 1);
    };
    let decryptedBump: ReturnType<typeof setTimeout> | undefined;
    const onDecrypted = (decryptedEvent: MatrixEvent) => {
      if (decryptedEvent.getRoomId() !== targetRoom.roomId) return;
      decryptedBump ??= setTimeout(() => {
        decryptedBump = undefined;
        refresh();
      }, 0);
    };
    mx.on?.(MatrixEventEvent.Decrypted, onDecrypted);
    void loadRoomThreads(targetRoom, refresh, controller.signal)
      .then(refresh)
      .catch(() => undefined);
    return () => {
      controller.abort();
      clearTimeout(decryptedBump);
      mx.removeListener?.(MatrixEventEvent.Decrypted, onDecrypted);
    };
  }, [mx, targetRoom, selected?.blockedReason]);
  const threads = useMemo(() => {
    void threadRevision;
    return selected ? getForwardThreads(selected.room) : undefined;
  }, [selected, threadRevision]);
  const unavailableThread = !!threadId && !threads?.some(({ id }) => id === threadId);
  const sendTarget =
    !warning && !unavailableThread && !selected?.blockedReason && (!agentRoom || allowAgentTrigger)
      ? selected
      : undefined;
  const feedback = warning ?? error;
  const close = () => {
    const current = attempt.current;
    if (current?.dispatched) return;
    if (current) {
      attempt.current = undefined;
      current.controller.abort();
      setSending(false);
    }
    onClose();
  };
  const send = async () => {
    if (attempt.current || !sendTarget) return;
    const controller = new AbortController();
    const current = { controller, dispatched: false };
    attempt.current = current;
    setSending(true);
    setDispatched(false);
    setError(undefined);
    try {
      await sendForward(mx, {
        sourceEvent: currentEvent,
        sourceIsThreadRoot,
        targetRoomId: sendTarget.room.roomId,
        targetThreadRootId: threadId || undefined,
        note,
        linkSchemes,
        allowAgentTrigger,
        includeSourceLink,
        uploadLimit: mediaConfig['m.upload.size'],
        getActiveClient: () => active.current,
        signal: controller.signal,
        onDispatch: () => {
          current.dispatched = true;
          setDispatched(true);
        },
      });
      if (!controller.signal.aborted) onClose();
    } catch (problem) {
      if (!controller.signal.aborted)
        setError(problem instanceof ForwardError ? problem.code : 'failed');
    } finally {
      if (attempt.current === current) {
        attempt.current = undefined;
        setDispatched(false);
        if (!controller.signal.aborted) setSending(false);
      }
    }
  };

  return (
    <FormSheet
      title={t('featureUi.forwardMessage.title')}
      onClose={close}
      busy={dispatched}
      closeLabel={
        sending && !dispatched
          ? t('featureUi.forwardMessage.cancel')
          : t('sharedUi.textViewer.close')
      }
      footer={
        <div className={css.Fields}>
          <SheetScrollArea className={css.Options}>
            <div className={css.OptionFields}>
              {selected && (
                <Select
                  ariaLabel={t('featureUi.forwardMessage.thread')}
                  value={threadId}
                  disabled={sending}
                  onChange={(id) => {
                    if (id === threadId) return;
                    setThreadId(id);
                    setSourceLinkChoice(undefined);
                  }}
                  searchable={(threads?.length ?? 0) > 5}
                  options={[
                    { value: '', label: t('featureUi.forwardMessage.timeline') },
                    ...(unavailableThread
                      ? [{ value: threadId, label: t(errorKeys.invalidTarget), disabled: true }]
                      : []),
                    ...(threads ?? []).map(({ id, title }) => ({
                      value: id,
                      label: title
                        ? revealDirectionControls(title)
                        : t('featureUi.forwardMessage.untitledThread'),
                    })),
                  ]}
                />
              )}
              <TextField
                dir="auto"
                ariaLabel={t('featureUi.forwardMessage.note')}
                placeholder={t('featureUi.forwardMessage.note')}
                value={note}
                disabled={sending}
                onChange={(e) => setNote(e.currentTarget.value)}
              />
              {selected && (
                <Box alignItems="Center" justifyContent="SpaceBetween" gap="200">
                  <Text size="T200">{t('featureUi.forwardMessage.includeSourceLink')}</Text>
                  <Switch
                    variant="Primary"
                    aria-label={t('featureUi.forwardMessage.includeSourceLink')}
                    aria-describedby={sameRoom ? undefined : sourceDisclosureId}
                    value={includeSourceLink}
                    onChange={setSourceLinkChoice}
                    disabled={sending}
                  />
                </Box>
              )}
              {agentRoom && (
                <Box direction="Column" gap="100">
                  <Text id={agentDisclosureId} size="T200">
                    {t('featureUi.forwardMessage.agentDisclosure')}
                  </Text>
                  <Box as="label" alignItems="Center" gap="200">
                    <Checkbox
                      variant="Primary"
                      size="200"
                      checked={allowAgentTrigger}
                      disabled={sending}
                      aria-describedby={agentDisclosureId}
                      readOnly
                      onClick={() =>
                        setAgentConsent(
                          allowAgentTrigger ? undefined : { room: agentRoom, threadId }
                        )
                      }
                    />
                    <Text as="span" size="T200">
                      {t('featureUi.forwardMessage.allowAgentTrigger')}
                    </Text>
                  </Box>
                </Box>
              )}
            </div>
          </SheetScrollArea>
          {selected && !sameRoom && (
            <Text size="T200" priority="300" id={sourceDisclosureId}>
              {t('featureUi.forwardMessage.sourceLinkDisclosure')}
            </Text>
          )}
          {feedback && (
            <Text size="T200" role={warning ? 'status' : 'alert'} className={css.Warning}>
              {t(errorKeys[feedback])}
            </Text>
          )}
          <SheetActions>
            <KitButton onClick={close} disabled={dispatched}>
              {t('threadActions.cancel')}
            </KitButton>
            <KitButton tone="primary" disabled={sending || !sendTarget} onClick={() => void send()}>
              {sending ? t('featureUi.forwardMessage.sending') : t('featureUi.forwardMessage.send')}
            </KitButton>
          </SheetActions>
        </div>
      }
    >
      <div className={css.Fields}>
        {preview !== undefined && (
          <Text
            size="T200"
            aria-label={t('featureUi.forwardMessage.preview')}
            className={css.Preview}
            {...ownDirectionLine}
          >
            {revealDirectionControls(preview)}
          </Text>
        )}
        <TextField
          ref={searchRef}
          type="search"
          dir="auto"
          ariaLabel={t('featureUi.forwardMessage.search')}
          placeholder={t('featureUi.forwardMessage.search')}
          before={<Icon size="100" src={Icons.Search} aria-hidden />}
          clear={
            query ? { label: t('sharedUi.kit.clear'), onClear: () => setQuery('') } : undefined
          }
          value={query}
          disabled={sending}
          onChange={(e) => setQuery(e.currentTarget.value)}
        />
        {filtered.length === 0 && <Text size="T200">{t('featureUi.forwardMessage.empty')}</Text>}
        {[false, true].map((dm) => {
          const group = filtered.filter((target) => target.dm === dm);
          if (!group.length) return null;
          const labelId = `${groupId}-${dm ? 'directs' : 'rooms'}`;
          return (
            <section key={labelId} aria-labelledby={labelId} className={css.Group}>
              <div id={labelId}>
                <SectionLabel>
                  {dm ? t('featureUi.forwardMessage.directs') : t('featureUi.forwardMessage.rooms')}
                </SectionLabel>
              </div>
              {group.map((target) => {
                const id = target.room.roomId;
                const chosen = id === roomId;
                const name = revealDirectionControls(target.name);
                return (
                  <div key={id} className={css.Row} data-selected={chosen ? '' : undefined}>
                    <TargetAvatar target={target} useAuth={useAuth} />
                    <Box direction="Column" className={css.TargetText}>
                      <Text as="span" size="T300" truncate {...ownDirectionLine}>
                        {name}
                      </Text>
                      {target.blockedReason && (
                        <Text as="span" size="T200" className={css.Warning}>
                          {t(errorKeys[target.blockedReason])}
                        </Text>
                      )}
                    </Box>
                    {target.encrypted && (
                      <Icon
                        size="100"
                        src={Icons.Lock}
                        role="img"
                        aria-label={t('featureUi.forwardMessage.encrypted')}
                      />
                    )}
                    <KitButton
                      size="sm"
                      tone={chosen ? 'primary' : 'neutral'}
                      fill="Soft"
                      aria-label={name}
                      aria-pressed={chosen}
                      disabled={sending || !!target.blockedReason}
                      onClick={() => selectRoom(id)}
                    >
                      {dm ? t('featureUi.forwardMessage.dm') : t('featureUi.forwardMessage.room')}
                    </KitButton>
                  </div>
                );
              })}
            </section>
          );
        })}
      </div>
    </FormSheet>
  );
}
