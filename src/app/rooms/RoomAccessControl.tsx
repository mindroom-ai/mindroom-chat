import {
  FormEventHandler,
  ReactNode,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
} from 'react';
import { useTranslation } from 'react-i18next';
import {
  ClientEvent,
  EventType,
  type JoinRule,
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
import { describeKnownError } from '../lib/describeError';
import { ErrorDetail } from '../ui/ErrorDetail';
import { summaryRequiresInvite } from './summaryRequiresInvite';

/** The join rules access can be decided from. */
export type RoomAccessJoinRule = JoinRule;

type RoomAccessKind = 'join' | 'knock';

type RoomAccess = {
  /** Join directly, or ask to join (knock). */
  kind: RoomAccessKind;
  /** Joins, or opens the request dialog. */
  activate: () => void;
  loading: boolean;
  /** A request to join is pending with the room's moderators. */
  requested: boolean;
  /** The join went through (sync may not have caught up yet). */
  succeeded: boolean;
  routeOnSync?: boolean;
  disabled: boolean;
  /** Why the last join failed; cleared by the next attempt. */
  joinError?: unknown;
};

type Attempt = {
  id: number;
  kind: RoomAccessKind;
  status: 'loading' | 'succeeded' | 'failed';
  error?: unknown;
  routeOnSync: boolean;
  syncJoinVisit?: string;
};

type RoomAccessControlProps = {
  roomIdOrAlias: string;
  /** The room ID a server confirmed for `roomIdOrAlias`. */
  roomId?: string;
  roomName: string;
  /** The rule a room summary or directory reported. */
  joinRule?: RoomAccessJoinRule;
  /** The user's membership a room summary reported. */
  membership?: Membership;
  viaServers?: string[];
  /** Shown when there is no verified way in. */
  fallback?: ReactNode;
  disabled?: boolean;
  /** A visit that can handle a join itself if the route cannot identify the room. */
  syncJoinVisit?: string;
  after?: (busy: boolean, joinedOnVisit: boolean) => ReactNode;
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

/**
 * Decides how the user can get into a room they are not in: join, accept an invite, or ask to
 * join (knock) with an optional message. Only a server-confirmed room ID is trusted, so a cached
 * room claiming an alias cannot redirect a join. Live membership from sync overrides earlier
 * answers, and a stale request result never undoes what sync reported later.
 */
function RoomAccessSession({
  roomName,
  roomIdOrAlias,
  roomId,
  joinRule,
  membership: summaryMembership,
  viaServers,
  fallback,
  disabled,
  syncJoinVisit,
  after,
  children,
}: RoomAccessControlProps) {
  const { t } = useTranslation();
  const mx = useMatrixClient();
  const targetRoomId = roomId ?? (isRoomId(roomIdOrAlias) ? roomIdOrAlias : undefined);
  const cachedRoom: Room | null = targetRoomId ? mx.getRoom(targetRoomId) : null;

  const [liveMembership, setLiveMembership] = useState<string>();
  const [attempt, setAttemptState] = useState<Attempt>();
  const [dialogOpen, setDialogOpen] = useState(false);
  const [syncedJoin, setSyncedJoin] = useState<Attempt>();
  const attemptRef = useRef<Attempt>(undefined);
  const attemptIdRef = useRef(0);
  const targetRef = useRef(targetRoomId);
  targetRef.current = targetRoomId;

  const setAttempt = useCallback((next: Attempt | undefined) => {
    attemptRef.current = next;
    setAttemptState(next);
  }, []);

  /** A membership reported by sync or by a newer summary; it settles any attempt it answers. */
  const signal = useCallback(
    (next: string, fromSync = false) => {
      setLiveMembership(next);
      const current = attemptRef.current;
      if (matchesEnum(next, Membership.Join)) {
        if (current?.kind === 'join' && current.status !== 'failed') {
          // Keep Join busy until the SDK catches up, even if the summary knows we joined.
          if (!fromSync) return;
          if (current.syncJoinVisit !== undefined) setSyncedJoin(current);
        }
        setAttempt(undefined);
        setDialogOpen(false);
        return;
      }
      if (fromSync) setSyncedJoin(undefined);
      if (matchesEnum(next, Membership.Knock)) {
        if (current?.kind === 'knock') setAttempt({ ...current, status: 'succeeded' });
        setDialogOpen(false);
        return;
      }
      if (matchesEnum(next, Membership.Invite)) setDialogOpen(false);
      // A repeated invite leaves an accepted invite pending; anything else ends the attempt.
      if (current && !(current.kind === 'join' && matchesEnum(next, Membership.Invite))) {
        setAttempt(undefined);
      }
    },
    [setAttempt]
  );

  const summaryRef = useRef(summaryMembership);
  useEffect(() => {
    if (summaryRef.current === summaryMembership) return;
    summaryRef.current = summaryMembership;
    if (summaryMembership) signal(summaryMembership);
  }, [signal, summaryMembership]);

  useEffect(() => {
    const isTarget = (roomId: string | undefined) =>
      !!targetRef.current && roomId === targetRef.current;
    // Both our own member state event and the membership event report a change in the target.
    const onMemberState = (event: MatrixEvent) => {
      const ownMemberEvent =
        matchesEnum(event.getType(), EventType.RoomMember) &&
        event.getStateKey() === mx.getUserId();
      if (!ownMemberEvent || !isTarget(event.getRoomId())) return;
      const membership: unknown = event.getContent().membership;
      if (typeof membership === 'string') signal(membership, true);
    };
    const onMyMembership = (room: Room, membership: string) => {
      if (isTarget(room.roomId)) signal(membership, true);
    };

    // Forget can remove an invite without any corresponding membership event.
    const onDeleteRoom = (roomId: string) => {
      if (isTarget(roomId)) signal(Membership.Leave, true);
    };

    mx.on(ClientEvent.DeleteRoom, onDeleteRoom);
    mx.on(RoomStateEvent.Events, onMemberState);
    mx.on(RoomEvent.MyMembership, onMyMembership);
    return () => {
      mx.removeListener(ClientEvent.DeleteRoom, onDeleteRoom);
      mx.removeListener(RoomStateEvent.Events, onMemberState);
      mx.removeListener(RoomEvent.MyMembership, onMyMembership);
    };
  }, [mx, signal, targetRoomId, cachedRoom]);

  const membership = liveMembership ?? summaryMembership ?? cachedRoom?.getMyMembership();
  const rule = joinRule ?? cachedRoom?.getJoinRule?.();
  const joinable = !!rule && JOINABLE_RULES.has(rule);
  const knockable = !!rule && KNOCKABLE_RULES.has(rule);
  const summaryBlocksOpening = summaryRequiresInvite(rule, summaryMembership);
  const routeOnSync =
    summaryBlocksOpening || (knockable && summaryMembership !== Membership.Invite);
  const requested =
    !joinable &&
    membership !== Membership.Invite &&
    (membership === Membership.Knock ||
      (attempt?.kind === 'knock' && attempt.status === 'succeeded'));

  let kind: RoomAccessKind | undefined;
  if (membership === Membership.Invite || joinable) kind = 'join';
  else if (knockable || requested) kind = 'knock';

  const joinTarget = targetRoomId ?? roomIdOrAlias;

  const startAttempt = (attemptKind: RoomAccessKind): Attempt => {
    attemptIdRef.current += 1;
    const next: Attempt = {
      id: attemptIdRef.current,
      kind: attemptKind,
      status: 'loading',
      // A newly enabled invite-only action must not open a second preview before sync.
      routeOnSync: summaryBlocksOpening,
      syncJoinVisit,
    };
    setAttempt(next);
    return next;
  };

  const settle = (started: Attempt, status: 'succeeded' | 'failed', error?: unknown) => {
    const current = attemptRef.current;
    // Sync already answered this attempt, or a newer one replaced it.
    if (current?.id !== started.id || current.status !== 'loading') return;
    setAttempt({ ...current, status, error });
    if (status === 'succeeded' && started.kind === 'knock') setDialogOpen(false);
  };

  /** Awaits the request, so a client that answers without a promise settles the attempt too. */
  const runAttempt = async (attemptKind: RoomAccessKind, request: () => unknown) => {
    const started = startAttempt(attemptKind);
    try {
      await request();
    } catch (error) {
      settle(started, 'failed', error);
      return;
    }
    settle(started, 'succeeded');
  };

  const join = () => {
    void runAttempt('join', () => mx.joinRoom(joinTarget, { viaServers }));
  };

  const knock = (reason: string | undefined) => {
    if (disabled || kind !== 'knock' || requested || attemptRef.current?.status === 'loading')
      return;
    void runAttempt('knock', () => mx.knockRoom(joinTarget, { reason, viaServers }));
  };

  const loading = attempt?.status === 'loading';
  const knockLoading = loading && attempt?.kind === 'knock';
  const succeeded = attempt?.kind === 'join' && attempt.status === 'succeeded';
  const busy = loading || succeeded;
  const inactive = !!disabled || busy || requested;

  const activate = () => {
    if (inactive || !kind || attemptRef.current?.status === 'loading') return;
    if (kind === 'join') join();
    else setDialogOpen(true);
  };

  const closeDialog = useCallback(() => {
    if (attemptRef.current?.status === 'loading') return;
    setDialogOpen(false);
    if (attemptRef.current?.kind === 'knock' && attemptRef.current.status === 'failed') {
      setAttempt(undefined);
    }
  }, [setAttempt]);

  const visible = membership !== Membership.Join && membership !== Membership.Ban;

  return (
    <>
      {visible &&
        (kind
          ? children({
              kind,
              activate,
              loading,
              requested,
              succeeded,
              routeOnSync: attempt?.routeOnSync || routeOnSync,
              disabled: inactive,
              joinError:
                attempt?.kind === 'join' && attempt.status === 'failed' ? attempt.error : undefined,
            })
          : fallback)}
      {visible && kind === 'knock' && dialogOpen && !disabled && (
        <RoomAccessRequestDialog
          roomName={roomName}
          loading={knockLoading}
          error={
            attempt?.kind === 'knock' && attempt.status === 'failed' ? attempt.error : undefined
          }
          onSubmit={knock}
          requestClose={closeDialog}
          fallbackErrorMessage={t('sharedUi.roomAccessControl.failedToSendRequest')}
        />
      )}
      {after?.(
        busy,
        syncedJoin !== undefined &&
          syncedJoin.syncJoinVisit === syncJoinVisit &&
          (syncedJoin.routeOnSync || routeOnSync)
      )}
    </>
  );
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

/** Renders `children` with the user's way into a room, or `fallback` when there is none. */
export function RoomAccessControl(props: RoomAccessControlProps) {
  const { roomIdOrAlias, roomId } = props;
  // A different room starts a fresh session: no attempt or answer carries over.
  return <RoomAccessSession key={`${roomIdOrAlias}|${roomId ?? ''}`} {...props} />;
}
