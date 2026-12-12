import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useAtomValue } from 'jotai';
import { Avatar, Box, Button, Checkbox, Icon, Icons, Input, Text } from 'folds';
import { MatrixEventEvent, type MatrixEvent, type Room } from 'matrix-js-sdk';
import classNames from 'classnames';
import { RoomAvatar, RoomIcon } from '../../avatars/RoomAvatar';
import { UserAvatar } from '../../avatars/UserAvatar';
import { loadRoomThreads } from '../../event-store/threads/roomThreadList';
import { useLatestRef } from '../../lib/hooks/useLatestRef';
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
import { DialogCloseButton, SheetScrollArea } from '../../ui/DialogChrome';
import * as chrome from '../../ui/DialogChrome.css';
import { ownDirectionLine, revealDirectionControls } from '../../ui/directional';
import { Header } from '../../ui/glass/GlassPrimitives';
import { Modal500 } from '../../ui/Modal500';
import { useLongTextResolvedContent } from '../content/useResolvedMessageContent';
import {
  ForwardError,
  getForwardSource,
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
import { forwardStrings as strings } from './strings';
import * as css from './ForwardMessageDialog.css';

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
  opener,
  onClose,
}: {
  room: Room;
  event: MatrixEvent;
  opener?: HTMLElement;
  onClose: () => void;
}) {
  const mx = useMatrixClient();
  const active = useLatestRef(mx);
  const roomIds = useAtomValue(navigationRoomsAtom);
  const dmIds = useAtomValue(mDirectAtom);
  const mediaConfig = useMediaConfig();
  const useAuth = useMediaAuthentication();
  const [query, setQuery] = useState('');
  const [roomId, setRoomId] = useState<string>();
  const [threadId, setThreadId] = useState('');
  const [note, setNote] = useState('');
  const [agentConsent, setAgentConsent] = useState<{ room: Room; threadId: string }>();
  const agentDisclosureId = useId();
  const [sending, setSending] = useState(false);
  const [dispatched, setDispatched] = useState(false);
  const [error, setError] = useState<string>();
  const attempt = useRef<{ controller: AbortController; dispatched: boolean }>(undefined);
  const searchRef = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => {
    searchRef.current?.focus({ preventScroll: true });
    return () => attempt.current?.controller.abort();
  }, [mx]);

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
  let warning: string | undefined;
  let preview: string | undefined;
  try {
    if (!source) throw new ForwardError('invalidSource');
    if (!sourceEncrypted && longText && !resolved && !hydrated)
      throw new ForwardError('longTextLoading');
    const options = { sourceEncrypted, hydrated, toolRows };
    preview = prepareForwardContent(source, options).previewBody;
    if (note.trim()) prepareForwardContent(source, { ...options, note });
  } catch (problem) {
    warning = problem instanceof ForwardError ? strings[problem.code] : strings.failed;
  }

  const filtered = useMemo(
    () => getForwardTargets(mx, roomIds, dmIds, sourceEncrypted, query),
    [mx, roomIds, dmIds, sourceEncrypted, query]
  );
  const selected = filtered.find((target) => target.room.roomId === roomId);
  const targetRoom = selected?.room;
  const members = useRoomMembers(mx, targetRoom?.roomId);
  useAgentTrustVersion(targetRoom?.roomId, mx);
  const agentRoom = hasActiveRoomAgentForForward(targetRoom, members) ? targetRoom : undefined;
  const allowAgentTrigger =
    !!agentConsent && agentConsent.room === agentRoom && agentConsent.threadId === threadId;
  if (agentConsent && !allowAgentTrigger) setAgentConsent(undefined);
  const selectRoom = (id?: string) => {
    setRoomId(id);
    setThreadId('');
    setError(undefined);
  };
  if (roomId && !selected) selectRoom();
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
        targetRoomId: sendTarget.room.roomId,
        targetThreadRootId: threadId || undefined,
        note,
        allowAgentTrigger,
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
        setError(problem instanceof ForwardError ? strings[problem.code] : strings.failed);
    } finally {
      if (attempt.current === current) {
        attempt.current = undefined;
        setDispatched(false);
        if (!controller.signal.aborted) setSending(false);
      }
    }
  };

  return (
    <Modal500 requestClose={close} opener={opener} closeDisabled={dispatched} narrow>
      <Header size="500" className={chrome.SheetTitleBar}>
        <Box grow="Yes">
          <Text as="h2" size="H4" data-dialog-title="">
            {strings.title}
          </Text>
        </Box>
        <DialogCloseButton
          label={sending && !dispatched ? strings.cancel : strings.close}
          disabled={dispatched}
          onClick={close}
        />
      </Header>
      <div className={css.Fields}>
        {preview !== undefined && (
          <Text
            size="T200"
            priority="300"
            aria-label={strings.preview}
            className={css.Preview}
            {...ownDirectionLine}
          >
            {revealDirectionControls(preview)}
          </Text>
        )}
        {warning && (
          <Text size="T200" role="status" className={css.Warning}>
            {warning}
          </Text>
        )}
        <Input
          ref={searchRef}
          type="search"
          className={chrome.InsetField}
          size="400"
          aria-label={strings.search}
          placeholder={strings.search}
          value={query}
          disabled={sending}
          onChange={(e) => setQuery(e.target.value)}
        />
      </div>
      <SheetScrollArea className={css.Scroll}>
        {filtered.length === 0 && <Text size="T200">{strings.empty}</Text>}
        {[false, true].map((dm) => {
          const group = filtered.filter((target) => target.dm === dm);
          if (!group.length) return null;
          return (
            <section key={String(dm)} aria-label={dm ? strings.directs : strings.rooms}>
              <Text as="h3" size="L400" className={chrome.SheetSectionLabel}>
                {dm ? strings.directs : strings.rooms}
              </Text>
              {group.map((target) => {
                const id = target.room.roomId;
                const chosen = id === roomId;
                return (
                  <div
                    key={id}
                    className={classNames(chrome.SheetRow, css.Row, chosen && css.Selected)}
                  >
                    <TargetAvatar target={target} useAuth={useAuth} />
                    <Box direction="Column" className={css.TargetText}>
                      <Text as="span" size="T300" truncate {...ownDirectionLine}>
                        {revealDirectionControls(target.name)}
                      </Text>
                      {target.blockedReason && (
                        <Text as="span" size="T200" className={css.Warning}>
                          {strings[target.blockedReason]}
                        </Text>
                      )}
                    </Box>
                    {target.encrypted && (
                      <Icon size="100" src={Icons.Lock} role="img" aria-label={strings.encrypted} />
                    )}
                    <Button
                      size="300"
                      variant={chosen ? 'Primary' : 'Secondary'}
                      fill="Soft"
                      className={classNames(
                        chrome.SheetRowAction,
                        !chosen && chrome.SheetRowActionIdle
                      )}
                      aria-label={revealDirectionControls(target.name)}
                      aria-pressed={chosen}
                      disabled={sending || !!target.blockedReason}
                      onClick={() => selectRoom(id)}
                    >
                      <Text size="B300">{dm ? strings.dm : strings.room}</Text>
                    </Button>
                  </div>
                );
              })}
            </section>
          );
        })}
      </SheetScrollArea>
      <div className={chrome.SheetFooter}>
        <Box direction="Column" gap="200">
          {selected && (
            <select
              className={css.Thread}
              aria-label={strings.thread}
              value={threadId}
              disabled={sending}
              onChange={(e) => setThreadId(e.target.value)}
            >
              <option value="">{strings.timeline}</option>
              {unavailableThread && (
                <option value={threadId} disabled>
                  {strings.invalidTarget}
                </option>
              )}
              {threads?.map(({ id, title }) => (
                <option value={id} key={id}>
                  {title ? revealDirectionControls(title) : strings.untitledThread}
                </option>
              ))}
            </select>
          )}
          <Input
            size="400"
            className={chrome.InsetField}
            dir="auto"
            aria-label={strings.note}
            placeholder={strings.note}
            value={note}
            disabled={sending}
            onChange={(e) => setNote(e.target.value)}
          />
          {agentRoom && (
            <Box direction="Column" gap="100">
              <Text id={agentDisclosureId} size="T200">
                {strings.agentDisclosure}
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
                    setAgentConsent(allowAgentTrigger ? undefined : { room: agentRoom, threadId })
                  }
                />
                <Text as="span" size="T200">
                  {strings.allowAgentTrigger}
                </Text>
              </Box>
            </Box>
          )}
          {error && (
            <Text size="T200" role="alert" className={css.Warning}>
              {error}
            </Text>
          )}
          <Button
            type="button"
            variant="Primary"
            disabled={sending || !sendTarget}
            onClick={() => void send()}
          >
            <Text size="B300">{sending ? strings.sending : strings.send}</Text>
          </Button>
        </Box>
      </div>
    </Modal500>
  );
}
