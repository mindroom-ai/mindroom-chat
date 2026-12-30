import {
  FormEventHandler,
  ReactNode,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useReducer,
  useRef,
  useState,
} from 'react';
import { useTranslation } from 'react-i18next';
import {
  ClientEvent,
  EventType,
  JoinRule,
  MatrixEvent,
  Room,
  RoomEvent,
  RoomStateEvent,
} from 'matrix-js-sdk';
import { Box, Spinner, Text, color, config } from 'folds';
import { DialogCloseButton } from '../ui/DialogChrome';
import { SheetTitleBar } from '../ui/DialogChrome.css';
import { Dialog, Header } from '../ui/glass/GlassPrimitives';
import { ModalLayer } from '../ui/ModalLayer';
import { KitButton } from '../ui/kit/Button';
import { SheetActions } from '../ui/kit/PropertyList';
import { TextAreaField } from '../ui/kit/TextAreaField';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { JoinRule as RoomJoinRule, Membership } from '../matrix/types/room';
import { isRoomId } from '../matrix/matrix';
import { matchesEnum } from '../lib/matchesEnum';
import { useAlive } from '../lib/hooks/useAlive';
import { useLatestRef } from '../lib/hooks/useLatestRef';
import { describeKnownError } from '../lib/describeError';
import { ErrorDetail } from '../ui/ErrorDetail';

/** The join rules access can be decided from. */
export type RoomAccessJoinRule = JoinRule;

type RoomAccessKind = 'join' | 'knock';

export type RoomAccess = {
  /** Join directly, or ask to join (knock). */
  kind: RoomAccessKind;
  /** Joins, or opens the request dialog. */
  activate: () => void;
  canActivate: boolean;
  loading: boolean;
  /** A request to join is pending with the room's moderators. */
  requested: boolean;
  /** The join went through (sync may not have caught up yet). */
  succeeded: boolean;
  /** Why the last join failed; cleared by the next attempt. */
  joinError?: unknown;
};

type Attempt = {
  kind: RoomAccessKind;
  status: 'loading' | 'succeeded' | 'failed';
  error?: unknown;
};

type RoomAccessOptions = {
  roomIdOrAlias: string;
  /** The room ID a server confirmed for `roomIdOrAlias`. */
  roomId?: string;
  /** The rule a room summary or directory reported. */
  joinRule?: RoomAccessJoinRule;
  /** The user's membership a room summary reported. */
  membership?: string;
  /** The summary was fetched during this preview, not read from query cache. */
  freshMembership?: boolean;
  viaServers?: string[];
  /** A room exit is in progress; do not allow access actions to race it. */
  disabled?: boolean;
  /** Routed previews lift a successful HTTP Join to their route visit. */
  onJoin?: () => void;
  onJoinInterrupted?: () => void;
};

type RoomAccessControlProps = RoomAccessOptions & {
  roomName: string;
  /** Shown when there is no verified way in. */
  fallback?: ReactNode;
  children: (access: RoomAccess) => ReactNode;
};

const JOINABLE_RULES: ReadonlySet<string> = new Set([RoomJoinRule.Public, RoomJoinRule.Restricted]);
const KNOCKABLE_RULES: ReadonlySet<string> = new Set([
  RoomJoinRule.Knock,
  RoomJoinRule.KnockRestricted,
]);

// An error this client cannot translate keeps its own text here, as the tests expect.
const errorMessage = (error: unknown): string | undefined =>
  error instanceof Error && error.message ? error.message : undefined;

/** A server-confirmed or literal ID is safe; a cached room's own alias claim is not. */
export const verifiedRoomTarget = (address: string, roomId?: string): string | undefined =>
  roomId ?? (isRoomId(address) ? address : undefined);

/**
 * Decides how the user can get into a room they are not in: join, accept an invite, or ask to
 * join (knock) with an optional message. Only a server-confirmed room ID is trusted, so a cached
 * room claiming an alias cannot redirect a join. Live membership from sync overrides earlier
 * answers, and a stale request result never undoes what sync reported later.
 */
export function useRoomAccess({
  roomIdOrAlias,
  roomId,
  joinRule,
  membership: summaryMembership,
  freshMembership,
  viaServers,
  disabled,
  onJoin,
  onJoinInterrupted,
}: RoomAccessOptions) {
  const { t } = useTranslation();
  const mx = useMatrixClient();
  const targetRoomId = verifiedRoomTarget(roomIdOrAlias, roomId);
  const room = targetRoomId ? mx.getRoom(targetRoomId) : null;
  const [observed, setObserved] = useState<string>();
  const [, roomStored] = useReducer((n: number) => n + 1, 0);
  const [attempt, setAttemptState] = useState<Attempt>();
  const [dialogOpen, setDialogOpen] = useState(false);
  useEffect(() => {
    if (disabled) setDialogOpen(false);
  }, [disabled]);
  const attemptRef = useRef<Attempt>(undefined);
  const alive = useAlive();
  const interrupted = useLatestRef(onJoinInterrupted);

  const setAttempt = useCallback((next: Attempt | undefined) => {
    attemptRef.current = next;
    setAttemptState(next);
  }, []);

  const synced = observed ?? room?.getMyMembership();
  // A verified cached invite overrides an older leave/knock answer, never a ban or join.
  // Conversely a summary alone cannot show an invite as pending after sync reports departure.
  const useSynced =
    synced === Membership.Ban ||
    (synced === Membership.Invite &&
      (!summaryMembership ||
        matchesEnum(summaryMembership, Membership.Leave) ||
        matchesEnum(summaryMembership, Membership.Knock))) ||
    (!freshMembership &&
      matchesEnum(summaryMembership, Membership.Invite) &&
      synced === Membership.Leave);
  const membership = observed ?? (useSynced ? synced : (summaryMembership ?? synced));
  const confirmedMembership = membership === synced ? synced : undefined;

  const settleMembership = useCallback(
    (next: string, fromSync = false) => {
      const current = attemptRef.current;
      if (matchesEnum(next, Membership.Knock) && current?.kind === 'knock') {
        setAttempt({ ...current, status: 'succeeded' });
      } else if (current && !(matchesEnum(next, Membership.Invite) && current.kind === 'join')) {
        setAttempt(undefined);
      }
      if (!matchesEnum(next, Membership.Leave)) setDialogOpen(false);
      if (
        matchesEnum(next, Membership.Ban) ||
        (fromSync && (matchesEnum(next, Membership.Leave) || matchesEnum(next, Membership.Knock)))
      )
        interrupted.current?.();
    },
    [interrupted, setAttempt]
  );

  // A destination can mount with a cached ban after the Join receipt has moved.
  const lastMembership = useRef(membership === Membership.Ban ? undefined : membership);
  useLayoutEffect(() => {
    if (lastMembership.current === membership) return;
    lastMembership.current = membership;
    if (!observed && membership) settleMembership(membership);
  }, [membership, observed, settleMembership]);

  useEffect(() => {
    if (!targetRoomId) return undefined;
    const isTarget = (roomId: string | undefined) => roomId === targetRoomId;
    const signal = (membership: string) => {
      setObserved(membership);
      settleMembership(membership, true);
    };
    // Both our own member state event and the membership event report a change in the target.
    const onMemberState = (event: MatrixEvent) => {
      const ownMemberEvent =
        matchesEnum(event.getType(), EventType.RoomMember) &&
        event.getStateKey() === mx.getUserId();
      if (!ownMemberEvent || !isTarget(event.getRoomId())) return;
      const membership: unknown = event.getContent().membership;
      if (typeof membership === 'string') signal(membership);
    };
    const onMyMembership = (changed: Room, membership: string) => {
      if (isTarget(changed.roomId)) signal(membership);
    };
    const onRoom = (stored: Room) => {
      if (isTarget(stored.roomId)) roomStored();
    };
    const onDelete = (deletedId: string) => {
      if (isTarget(deletedId)) signal(Membership.Leave);
    };

    mx.on(ClientEvent.Room, onRoom);
    mx.on(ClientEvent.DeleteRoom, onDelete);
    mx.on(RoomStateEvent.Events, onMemberState);
    mx.on(RoomEvent.MyMembership, onMyMembership);
    return () => {
      mx.removeListener(ClientEvent.Room, onRoom);
      mx.removeListener(ClientEvent.DeleteRoom, onDelete);
      mx.removeListener(RoomStateEvent.Events, onMemberState);
      mx.removeListener(RoomEvent.MyMembership, onMyMembership);
    };
  }, [mx, settleMembership, targetRoomId]);

  const rule = joinRule ?? room?.getJoinRule?.();
  const joinable = !!rule && JOINABLE_RULES.has(rule);
  const knockable = !!rule && KNOCKABLE_RULES.has(rule);
  const requested =
    !joinable &&
    !matchesEnum(membership, Membership.Invite) &&
    (matchesEnum(membership, Membership.Knock) ||
      (attempt?.kind === 'knock' && attempt.status === 'succeeded'));

  let kind: RoomAccessKind | undefined;
  if (matchesEnum(membership, Membership.Invite) || joinable) kind = 'join';
  else if (knockable || requested) kind = 'knock';

  const joinTarget = targetRoomId ?? roomIdOrAlias;

  const runAttempt = async (kind: RoomAccessKind, request: () => unknown) => {
    const started: Attempt = { kind, status: 'loading' };
    setAttempt(started);
    try {
      await request();
    } catch (error) {
      if (alive() && attemptRef.current === started) setAttempt({ kind, status: 'failed', error });
      return;
    }
    // Sync already answered this attempt, or the preview was replaced before HTTP came back.
    if (!alive() || attemptRef.current !== started) return;
    if (kind === 'join' && onJoin) {
      onJoin();
      setAttempt(undefined);
    } else {
      setAttempt({ kind, status: 'succeeded' });
      if (kind === 'knock') setDialogOpen(false);
    }
  };

  const join = () => {
    void runAttempt('join', () => mx.joinRoom(joinTarget, { viaServers }));
  };

  const knock = (reason: string | undefined) => {
    if (disabled || attemptRef.current?.status === 'loading' || kind !== 'knock' || requested)
      return;
    void runAttempt('knock', () => mx.knockRoom(joinTarget, { reason, viaServers }));
  };

  const loading = attempt?.status === 'loading';
  const knockLoading = loading && attempt?.kind === 'knock';

  const blocked =
    matchesEnum(membership, Membership.Join) || matchesEnum(membership, Membership.Ban);
  const enabled = useLatestRef(!disabled && !blocked && !requested && kind);
  const canActivate = (current: Attempt | undefined) =>
    !!enabled.current &&
    current?.status !== 'loading' &&
    !(current?.kind === 'join' && current.status === 'succeeded');
  const activate = () => {
    if (!alive() || !canActivate(attemptRef.current)) return;
    if (enabled.current === 'join') join();
    else setDialogOpen(true);
  };

  const closeDialog = useCallback(() => {
    if (attemptRef.current?.status === 'loading') return;
    setDialogOpen(false);
    if (attemptRef.current?.kind === 'knock' && attemptRef.current.status === 'failed') {
      setAttempt(undefined);
    }
  }, [setAttempt]);

  const access: RoomAccess | undefined =
    !blocked && kind
      ? {
          kind,
          activate,
          canActivate: canActivate(attempt),
          loading,
          requested,
          succeeded: attempt?.kind === 'join' && attempt.status === 'succeeded',
          joinError:
            attempt?.kind === 'join' && attempt.status === 'failed' ? attempt.error : undefined,
        }
      : undefined;
  const requestDialog = (roomName: string) =>
    !disabled &&
    dialogOpen &&
    access?.kind === 'knock' &&
    !requested && (
      <RoomAccessRequestDialog
        roomName={roomName}
        loading={knockLoading}
        error={attempt?.kind === 'knock' && attempt.status === 'failed' ? attempt.error : undefined}
        onSubmit={knock}
        requestClose={closeDialog}
        fallbackErrorMessage={t('sharedUi.roomAccessControl.failedToSendRequest')}
      />
    );
  return {
    room,
    membership,
    blocked,
    access,
    requestDialog,
    confirmedMembership,
  };
}

type RoomAccessRequestDialogProps = {
  roomName: string;
  loading: boolean;
  error: unknown;
  fallbackErrorMessage: string;
  onSubmit: (reason: string | undefined) => void;
  requestClose: () => void;
};

function RoomAccessRequestDialog({
  roomName,
  loading,
  error,
  fallbackErrorMessage,
  onSubmit,
  requestClose,
}: RoomAccessRequestDialogProps) {
  const { t } = useTranslation();
  const titleId = useId();
  const messageRef = useRef<HTMLTextAreaElement>(null);

  const handleSubmit: FormEventHandler<HTMLFormElement> = (event) => {
    event.preventDefault();
    if (loading) return;
    const form = event.target as HTMLFormElement & { reasonInput?: HTMLTextAreaElement };
    const reason = form.reasonInput?.value.trim();
    onSubmit(reason || undefined);
  };

  const knownError = describeKnownError(t, error);
  const shownError =
    error === undefined ? undefined : (knownError ?? errorMessage(error) ?? fallbackErrorMessage);

  return (
    <ModalLayer
      aria-labelledby={titleId}
      busy={loading}
      onClose={requestClose}
      focus={{ initialFocus: () => messageRef.current ?? false }}
    >
      <Dialog
        style={{
          inlineSize: 'min(26rem, calc(100vi - 2rem))',
          maxInlineSize: 'none',
          maxBlockSize: 'calc(100dvb - 2rem)',
          overflow: 'auto',
        }}
      >
        <Header size="500" className={SheetTitleBar}>
          <Text id={titleId} as="h2" size="H4" truncate style={{ flexGrow: 1 }}>
            {t('sharedUi.roomAccessControl.requestToJoinValue1', { value1: roomName })}
          </Text>
          <DialogCloseButton
            label={t('sharedUi.textViewer.close')}
            disabled={loading}
            onClick={requestClose}
          />
        </Header>
        <Box
          as="form"
          direction="Column"
          gap="400"
          style={{ padding: config.space.S400 }}
          onSubmit={handleSubmit}
        >
          <Text size="T300" priority="400">
            {t('sharedUi.roomAccessControl.anAdminWillReviewYourRequest')}
          </Text>
          <TextAreaField
            ref={messageRef}
            name="reasonInput"
            label={t('sharedUi.roomAccessControl.messageOptional')}
            rows={3}
            maxLength={500}
            readOnly={loading}
          />
          {shownError && (
            <Text role="alert" size="T200" style={{ color: color.Critical.Main }}>
              {shownError}
              {knownError !== undefined && <ErrorDetail error={error} />}
            </Text>
          )}
          <SheetActions>
            <KitButton tone="neutral" disabled={loading} onClick={requestClose}>
              {t('sharedUi.roomAccessControl.cancel')}
            </KitButton>
            <KitButton
              type="submit"
              tone="primary"
              fill="Solid"
              disabled={loading}
              before={loading ? <Spinner size="100" variant="Primary" fill="Solid" /> : undefined}
            >
              {loading
                ? t('sharedUi.roomAccessControl.sendingRequest')
                : t('sharedUi.roomAccessControl.sendRequest')}
            </KitButton>
          </SheetActions>
        </Box>
      </Dialog>
    </ModalLayer>
  );
}

function RoomAccessSession({ roomName, fallback, children, ...options }: RoomAccessControlProps) {
  const { blocked, access, requestDialog } = useRoomAccess(options);
  if (blocked) return null;
  return access ? (
    <>
      {children(access)}
      {requestDialog(roomName)}
    </>
  ) : (
    <>{fallback}</>
  );
}

/** Renders `children` with the user's way into a room, or `fallback` when there is none. */
export function RoomAccessControl(props: RoomAccessControlProps) {
  const { roomIdOrAlias, roomId } = props;
  // A different room starts a fresh session: no attempt or answer carries over.
  return <RoomAccessSession key={roomId ?? roomIdOrAlias} {...props} />;
}
