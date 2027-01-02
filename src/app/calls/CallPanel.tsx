import { KitButton } from '../ui/kit/Button';
import { SquareButton } from '../ui/kit/Button.css';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useAtom, useAtomValue, useStore } from 'jotai';
import type { MatrixClient, Room } from 'matrix-js-sdk';
import { Box, Icon, Icons, Spinner, Text } from 'folds';
import classNames from 'classnames';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { useRoomName } from '../matrix/hooks/useRoomMeta';
import { usePowerLevelsContext } from '../matrix/hooks/usePowerLevels';
import { useRoomMembers } from '../matrix/hooks/useRoomMembers';
import { mDirectAtom } from '../matrix/state/mDirectList';
import { useCallFailureNotice } from './agent/useCallFailureNotice';
import { useCallFailureDismissal } from './agent/useCallFailureDismissal';
import type {
  CallParticipant,
  CallProblem,
  CallState,
  NativeScreenShareStatus,
  RoomCall,
} from './RoomCall';
import {
  callHomeRoomId,
  callPanelRoomAtom,
  callStartingAtom,
  callStartProblemAtom,
  isActiveCallShownIn,
  isCallStartingIn,
  noteCallStart,
  useActiveCall,
  useCallActions,
  useCallState,
  useCallViewState,
  useRoomCallMembers,
  type ActiveCall,
  type PrescreenChoices,
} from './callStore';
import { callUserIds } from './callMemberships';
import { chooseCallNotify } from './callRings';
import {
  browserSharesScreens,
  browserSupportsCalls,
  screenShareIsInAppOnly,
  useCallSupport,
} from './callSupport';
import { isNativeScreenShareAvailable } from './nativeScreenShare';
import { allowMembersToCall, readCallAccess, type CallAccess } from './callAccess';
import { liveCallRequest, type LiveShare } from '../lib/liveDesktop';
import { desktopBridge } from '../lib/nativeShell';
import { CallControl, DeviceControl, ScreenShareControl } from './CallControls';
import { AgentCameraControl, AgentCameraPreview, AgentIosScreenControl } from './AgentVisualShare';
import { useVisualShareStatus } from './useVisualShareStatus';
import { CallMemberAvatar } from './CallTile';
import { CallStage } from './CallStage';
import { hasVideo, pickScope, type StageView } from './stageLayout';
import {
  BarFaces,
  CallViewChrome,
  ConversationButton,
  TitleButton,
  type BarContent,
} from './CallViewChrome';
import { useCallWindowFrame } from './window/callWindowFrame';
import { WindowTranscript } from './window/WindowTranscript';
import { TranscriptionControls, TranscriptionStatus } from './transcription/TranscriptionControls';
import * as css from './CallPanel.css';
import { revealDirectionControls } from '../ui/directional';

/** The access of a call this device is in, where it shows no access notice (agent calls). */
const NOT_READ: CallAccess = { canJoin: true, canLetMembersIn: false };

/**
 * Members need power to publish their call membership (`org.matrix.msc3401.call.member`). Read
 * again only when the room's power levels or members change, not on every change of the call
 * (active speakers change several times a second).
 */
const useCallAccess = (mx: MatrixClient, room: Room, needed = true): CallAccess => {
  // Followed for its changes only: the checks read the levels from the room's state.
  const levels = usePowerLevelsContext();
  const knownMembers = useRoomMembers(mx, room.roomId);
  return useMemo(() => {
    void levels;
    if (!needed) return NOT_READ;
    return readCallAccess(room, mx.getSafeUserId(), knownMembers);
  }, [levels, knownMembers, mx, needed, room]);
};

function Notice({
  children,
  info,
  critical,
  action,
}: {
  children: ReactNode;
  info?: boolean;
  critical?: boolean;
  action?: ReactNode;
}) {
  return (
    <div
      className={classNames(css.Notice, info && css.NoticeInfo, critical && css.NoticeCritical)}
      role={critical ? 'alert' : 'status'}
    >
      <Icon size="200" src={info ? Icons.Info : Icons.Warning} />
      <Text className={css.NoticeText} size="T300">
        {children}
      </Text>
      {action && <span className={css.NoticeAction}>{action}</span>}
    </div>
  );
}

function NoticeDismiss({
  label,
  onClick,
  critical,
}: {
  label: string;
  onClick: () => void;
  critical?: boolean;
}) {
  return (
    <KitButton
      size="sm"
      fill="None"
      tone={critical ? 'critical' : 'warning'}
      className={classNames(SquareButton, css.NoticeDismiss)}
      aria-label={label}
      onClick={onClick}
    >
      <Icon size="100" src={Icons.Cross} aria-hidden="true" />
    </KitButton>
  );
}

// Stop notices in display order; `act` runs synchronously in the click (screen picker needs a gesture).
const STOP_NOTICES = [
  {
    flag: 'microphoneStopped',
    act: (call: RoomCall) => call.setMicrophone(true),
    dismiss: (call: RoomCall) => call.dismissStoppedInput('microphone'),
  },
  {
    flag: 'cameraStopped',
    act: (call: RoomCall) => call.setCamera(true),
    dismiss: (call: RoomCall) => call.dismissStoppedInput('camera'),
  },
  {
    flag: 'screenShareStoppedInBackground',
    act: (call: RoomCall) => call.setScreenShare(true),
    dismiss: (call: RoomCall) => call.dismissScreenShareNotice(),
  },
] as const;

const SHARE_LABEL_KEYS = {
  app: ['featureUi.call.controls.startAppShare', 'featureUi.call.controls.stopAppShare'],
  screen: ['featureUi.call.controls.startScreenshare', 'featureUi.call.controls.stopScreenshare'],
} as const;

/** Whether the primary pointer is a finger, which the bar's call controls are bigger for. */
const coarsePointer = (): boolean => globalThis.matchMedia?.('(pointer: coarse)').matches ?? false;

/**
 * For those who may change it: members of the room cannot join its calls (rooms made with the
 * `private_chat` preset keep call membership at the moderator level), and one click lets them.
 */
function MembersCannotCallNotice({ room }: { room: Room }) {
  const { t } = useTranslation();
  const mx = useMatrixClient();
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const allow = () => {
    setSaving(true);
    setFailed(false);
    allowMembersToCall(mx, room)
      .catch(() => setFailed(true))
      .finally(() => setSaving(false));
  };
  return (
    <Notice
      action={
        <KitButton tone="warning" fill="Solid" disabled={saving} onClick={allow}>
          <Text as="span" size="B300">
            {t('featureUi.calls.access.allowMembers')}
          </Text>
        </KitButton>
      }
    >
      {failed
        ? t(
            'featureUi.commonSettings.permissions.permissionGroups.failedToApplyChangesPleaseTryAgain'
          )
        : t('featureUi.calls.access.membersCannotJoin')}
    </Notice>
  );
}

const PROBLEM_KEYS = {
  browser: 'featureUi.call.callView.yourBrowserDoesNotSupportWebrtcWhich',
  homeserver: 'featureUi.call.callView.yourHomeserverDoesNotSupportCalling',
  untrustedService: 'featureUi.calls.problems.untrustedService',
  service: 'featureUi.calls.problems.service',
  connection: 'featureUi.calls.problems.connection',
  device: 'featureUi.calls.problems.device',
} as const satisfies Record<CallProblem, string>;

const NATIVE_SCREEN_SHARE_STATUS_KEYS = {
  connecting: 'featureUi.calls.panel.nativeScreenShareConnecting',
  failed: 'featureUi.calls.panel.nativeScreenShareFailed',
  picker_timeout: 'featureUi.calls.panel.nativeScreenSharePickerTimedOut',
  stopped: 'featureUi.calls.panel.nativeScreenShareStopped',
} as const satisfies Record<NativeScreenShareStatus, string>;

const SHARE_PROBLEM_KEYS = {
  'no-windows': 'featureUi.calls.panel.shareNoWindows',
  unverified: 'featureUi.calls.panel.shareUnverified',
  unavailable: 'featureUi.calls.panel.shareUnavailable',
  protected: 'featureUi.calls.panel.shareProtected',
  stopped: 'featureUi.calls.panel.nativeScreenShareStopped',
  agent: 'featureUi.calls.panel.shareAgentError',
  'live-unconfirmed': 'featureUi.calls.panel.shareLiveUnconfirmed',
  'camera-unavailable': 'featureUi.calls.visual.cameraUnavailable',
  'camera-stopped': 'featureUi.calls.panel.cameraStopped',
} as const;

/** MindRoom starts its notices with "Voice call error:"; the panel names the error itself. */
const withoutErrorPrefix = (message: string) => message.replace(/^voice call error:\s*/i, '');

/** The panel's status line: how the connection goes, then how many people are in. */
const usePhaseLabel = (state: CallState): string | undefined => {
  const { t } = useTranslation();
  if (state.phase === 'connecting') return t('featureUi.calls.panel.connecting');
  if (state.phase === 'reconnecting') return t('featureUi.calls.panel.reconnecting');
  if (state.phase === 'ended') return t('featureUi.calls.panel.ended');
  if (state.phase === 'failed') return undefined;
  const people = new Set(state.participants.map((participant) => participant.userId)).size;
  return t('featureUi.calls.panel.inCall', { count: people });
};

/** The call this device is in: notices, the stage, and the controls. */
function JoinedCall({
  active,
  roomId,
  onClose,
}: {
  active: ActiveCall;
  roomId: string;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const mx = useMatrixClient();
  const { call, agentUserId } = active;
  const state = useCallState(call);
  const phaseLabel = usePhaseLabel(state);
  const title = revealDirectionControls(useRoomName(call.room));
  const { endCall, dismissCall } = useCallActions(mx);
  const joined = state.phase === 'connected' || state.phase === 'reconnecting';
  // Agents post a notice when they joined but cannot hear or speak ("Voice call error: ...").
  const failure = useCallFailureNotice(call.room, joined, active.startedAfterTs);
  const { visibleFailure, dismissFailure } = useCallFailureDismissal(joined, failure);
  const finished = state.phase === 'failed' || state.phase === 'ended';
  const agentCall = active.kind === 'agent';
  const frame = useCallWindowFrame();
  const inWindow = !!frame;
  const access = useCallAccess(mx, call.room, !agentCall && !finished);
  // The notices to act on show in the expanded view only, so a window minimized to its bar
  // expands when one comes up: the agent cannot hear or speak, or the browser blocked the sound.
  // Minimized again while it stands, the window stays a bar.
  const expandWindow = frame?.expand;
  const failureId = visibleFailure?.eventId;
  const stopNotice = STOP_NOTICES.filter(({ flag }) => state[flag])
    .map(({ flag }) => flag)
    .join();
  const { copilotStatus } = state;
  const visualStatus = useVisualShareStatus(state);
  const cameraShare = state.visualSource === 'camera';
  const floatingCamera = agentCall && inWindow && cameraShare;
  const selectingShare = copilotStatus === 'selecting';
  const startingShare = selectingShare || copilotStatus === 'publishing';
  const shareProblem =
    startingShare || copilotStatus === 'camera-paused' ? undefined : copilotStatus;
  const liveShare =
    agentCall && state.visualSource === 'window' && state.copilotShare?.agentUserId === agentUserId
      ? state.copilotShare
      : undefined;
  const live =
    state.liveDesktop?.shareId === liveShare?.shareId ? state.liveDesktop?.state : undefined;
  // Controls belong to the current share. An unconfirmed helper close outlives its capture.
  const liveNotice =
    live === 'stopped'
      ? 'featureUi.calls.panel.liveDesktopStopped'
      : agentCall && state.liveDesktop?.state === 'unconfirmed'
        ? 'featureUi.calls.panel.liveDesktopUnconfirmed'
        : undefined;
  useEffect(() => {
    if (failureId || state.audioBlocked || stopNotice || shareProblem || liveNotice) {
      expandWindow?.();
    }
  }, [expandWindow, failureId, state.audioBlocked, stopNotice, shareProblem, liveNotice]);
  // The called agent shows from the start, waiting until it joins: a call in which nobody seems
  // to be coming gets ended before the agent arrives.
  const awaitedAgent: CallParticipant | undefined =
    agentCall && agentUserId && !state.participants.some(({ userId }) => userId === agentUserId)
      ? {
          key: `awaited:${agentUserId}`,
          userId: agentUserId,
          deviceId: '',
          local: false,
          connected: false,
          speaking: false,
          microphone: true,
        }
      : undefined;
  // Who the bar's faces show: everyone in the call and, as on the stage, the agent it waits for.
  const shownPeople = awaitedAgent ? [...state.participants, awaitedAgent] : state.participants;
  // The person's pick of speaker view or the grid, for the call and, while someone else shares a
  // screen, for the screens shared then: new shares open at the stage's default (speaker view for
  // someone else's one screen) until picked again. Kept with the call, so it stays wherever the
  // view moves. The stage says what it shows, which the switch shows, and holds it there while
  // tiles would be too small for the grid.
  const [picks, changePicks] = useCallViewState(callHomeRoomId(active));
  const scope = pickScope(state.participants);
  const screensPick = picks.screens?.scope === scope ? picks.screens.speaker : undefined;
  const screensChanged = !!picks.screens && screensPick === undefined;
  useEffect(() => {
    if (screensChanged) changePicks((last) => ({ ...last, screens: undefined }));
  }, [changePicks, screensChanged]);
  const speakerView = scope ? screensPick : picks.speaker;
  const [stageView, setStageView] = useState<StageView>({ speaker: false, held: false });
  const toggleSpeakerView = () => {
    const speaker = !stageView.speaker;
    changePicks((last) =>
      scope ? { ...last, screens: { scope, speaker } } : { ...last, speaker }
    );
  };
  const video = !finished && hasVideo(state.participants);

  const microphoneLabel = state.microphone
    ? t('featureUi.call.controls.turnOffMicrophone')
    : t('featureUi.call.controls.turnOnMicrophone');
  const microphoneIcon = state.microphone ? Icons.Mic : Icons.MicMute;
  const webScreenShareAvailable = browserSharesScreens();
  const nativeIos = isNativeScreenShareAvailable();
  const inAppOnly = screenShareIsInAppOnly();
  const iosAgentCall = agentCall && (nativeIos || inAppOnly);
  const iosStopNotice =
    iosAgentCall &&
    visualStatus &&
    (state.visualSource === 'ios_app' || state.visualSource === 'ios_screen');
  const stoppingShare = state.screenShare || (startingShare && state.visualSource !== 'camera');
  const screenShareLabel = t(SHARE_LABEL_KEYS[inAppOnly ? 'app' : 'screen'][stoppingShare ? 1 : 0]);
  const startEntireScreenLabel = t('featureUi.call.controls.startEntireScreenShare');
  const stopEntireScreenLabel = t('featureUi.call.controls.stopEntireScreenShare');
  const startNativeShare = () =>
    void call.setNativeScreenShare(true, {
      title: startEntireScreenLabel,
      body: t('featureUi.calls.panel.nativeScreenShareSheetBody'),
      caption: t('featureUi.calls.panel.nativeScreenShareSheetCaption'),
      cancel: t('threadActions.cancel'),
      retry: t('featureUi.calls.panel.shareAgain'),
    });
  const stopShare = () => {
    if (state.nativeScreenShare) void call.setNativeScreenShare(false);
    else void call.setScreenShare(false);
  };
  const toggleMicrophone = () => void call.setMicrophone(!state.microphone);
  const leaveLabel = t('featureUi.call.callControls.end');
  const barControlSize = coarsePointer() ? '400' : '300';
  const leave = () => {
    // The call is over for this device either way; a failed leave leaves nothing to do.
    endCall().catch(() => undefined);
  };

  let screenShareControl: ReactNode = null;
  if (iosAgentCall) {
    if (!iosStopNotice)
      screenShareControl = (
        <AgentIosScreenControl call={call} state={state} agent={agentUserId ?? title} />
      );
  } else if (stoppingShare) {
    screenShareControl = (
      <CallControl
        label={
          selectingShare
            ? t('featureUi.calls.panel.shareCancel')
            : state.nativeScreenShare
              ? stopEntireScreenLabel
              : screenShareLabel
        }
        icon={Icons.ScreenShare}
        pressed={state.screenShare}
        onClick={stopShare}
      />
    );
  } else if (agentCall) {
    screenShareControl = (
      <CallControl
        label={t('featureUi.calls.panel.shareWithAgent', { agent: agentUserId ?? title })}
        description={
          state.copilotWaiting ? t('featureUi.calls.panel.shareWaitingForMedia') : undefined
        }
        icon={Icons.ScreenShare}
        disabled={state.phase !== 'connected'}
        held={state.copilotWaiting || state.visualSource === 'camera'}
        onClick={() => void call.setScreenShare(true)}
      />
    );
  } else if (nativeIos && webScreenShareAvailable) {
    screenShareControl = (
      <ScreenShareControl
        label={t('featureUi.call.controls.startScreenshare')}
        entireScreenLabel={startEntireScreenLabel}
        appShareLabel={screenShareLabel}
        onShareEntireScreen={startNativeShare}
        onShareApp={() => void call.setScreenShare(true)}
      />
    );
  } else if (nativeIos) {
    screenShareControl = (
      <CallControl
        label={startEntireScreenLabel}
        icon={Icons.ScreenShare}
        onClick={startNativeShare}
      />
    );
  } else if (webScreenShareAvailable) {
    screenShareControl = (
      <CallControl
        label={screenShareLabel}
        icon={Icons.ScreenShare}
        onClick={() => void call.setScreenShare(true)}
      />
    );
  }

  const liveLabel = t(
    live === 'connecting'
      ? 'featureUi.calls.panel.liveDesktopCancel'
      : live === 'on'
        ? 'featureUi.calls.panel.liveDesktopStop'
        : 'featureUi.calls.panel.liveDesktopStart'
  );
  const shareControl = useRef<HTMLDivElement>(null);
  // On cancellation or share loss, hand back only the focus the disappearing button still has.
  const liveControl = useCallback((button: HTMLButtonElement | null) => {
    return () => {
      if (button && button === document.activeElement) {
        shareControl.current?.querySelector('button')?.focus();
      }
    };
  }, []);
  const [eligibleShare, setEligibleShare] = useState<LiveShare>();
  const showLive = live ? live === 'connecting' || live === 'on' : eligibleShare === liveShare;
  useEffect(() => {
    const shell = desktopBridge();
    const bridge = shell?.liveDesktop;
    if (!shell || !bridge || !liveShare || live) return undefined;
    const query = liveCallRequest('eligible', call.mx, call.room.roomId, liveShare);
    if (!query) return undefined;
    let version = 0;
    const refresh = async () => {
      const id = ++version;
      const result = await bridge.request(query).catch(() => undefined);
      if (id === version) setEligibleShare(result?.ok ? liveShare : undefined);
    };
    const unsubscribe = shell.onShellEvent(({ type }) => {
      if (type === 'desktop-access-status') void refresh();
    });
    void refresh();
    return () => {
      version += 1;
      unsubscribe();
      setEligibleShare(undefined);
    };
  }, [call, liveShare, live]);
  const dismissLabel = t('featureUi.calls.panel.dismiss');
  const controls = finished ? (
    <div className={css.ControlBar}>
      <div className={css.Controls}>
        <KitButton size="lg" pill onClick={dismissCall}>
          <Text as="span" size="B400">
            {dismissLabel}
          </Text>
        </KitButton>
      </div>
    </div>
  ) : (
    <div className={floatingCamera ? css.FloatingCameraControlBar : css.ControlBar}>
      {/* Who paused the transcript, or that transcripts are unavailable (the call goes on). */}
      <TranscriptionStatus room={call.room} />
      <div className={css.Controls} role="toolbar" aria-label={title}>
        <CallControl
          label={microphoneLabel}
          icon={microphoneIcon}
          off={!state.microphone}
          onClick={toggleMicrophone}
        />
        {agentCall ? (
          <AgentCameraControl call={call} state={state} nativeIos={nativeIos} />
        ) : (
          <CallControl
            label={
              state.camera
                ? t('featureUi.call.controls.stopCamera')
                : t('featureUi.call.controls.startCamera')
            }
            icon={state.camera ? Icons.VideoCamera : Icons.VideoCameraMute}
            onClick={() => void call.setCamera(!state.camera)}
          />
        )}
        {agentCall && screenShareControl ? (
          <Box ref={shareControl}>{screenShareControl}</Box>
        ) : (
          screenShareControl
        )}
        {liveShare && showLive && (
          <KitButton
            ref={liveControl}
            className={css.LiveButton}
            tone={live === 'on' ? 'warning' : 'neutral'}
            aria-label={liveLabel}
            aria-pressed={live === 'on'}
            aria-live="polite"
            before={
              <Icon
                size="100"
                src={live === 'connecting' ? Icons.Clock : Icons.ShieldUser}
                aria-hidden
              />
            }
            onClick={() => call.setLiveDesktop(!live)}
          >
            <Text as="span" size="T200">
              {liveLabel}
            </Text>
          </KitButton>
        )}
        <CallControl
          label={
            state.sound
              ? t('featureUi.call.controls.turnOffSound')
              : t('featureUi.call.controls.turnOnSound')
          }
          icon={state.sound ? Icons.Headphone : Icons.HeadphoneMute}
          off={!state.sound}
          onClick={() => call.setSound(!state.sound)}
        />
        <TranscriptionControls room={call.room} />
        <DeviceControl
          cameraDisabled={
            (agentCall && nativeIos) || (state.visualSource === 'camera' && !state.copilotShare)
          }
          chosen={state.devices}
          onChoose={(kind, id) => void call.setDevice(kind, id)}
        />
        <CallControl label={leaveLabel} icon={Icons.PhoneDown} critical onClick={leave} />
      </div>
    </div>
  );

  const actions = (
    <>
      {video && (
        <TitleButton
          className={css.SpeakerSwitch}
          label={t('featureUi.calls.window.speakerView')}
          icon={Icons.User}
          pressed={stageView.speaker}
          held={stageView.held}
          onClick={toggleSpeakerView}
        />
      )}
      {active.origin && <ConversationButton origin={active.origin} onClose={onClose} />}
    </>
  );
  const stage = !finished && (
    <CallStage
      room={call.room}
      participants={state.participants}
      awaited={awaitedAgent}
      speakerView={speakerView}
      microphone={state.microphone}
      onViewChange={setStageView}
    />
  );
  // In the floating window the live transcript can show with the stage.
  const stageArea =
    stage && inWindow ? <WindowTranscript room={call.room}>{stage}</WindowTranscript> : stage;
  const visualNotice = visualStatus && (
    <Notice
      info
      action={
        iosStopNotice && (
          <KitButton className={css.WrapButton} onClick={call.stopAgentVisualShare}>
            {visualStatus.stopLabel}
          </KitButton>
        )
      }
    >
      {visualStatus.text}
    </Notice>
  );
  const cameraPreview = cameraShare && <AgentCameraPreview call={call} state={state} />;
  const problem = state.problem && t(PROBLEM_KEYS[state.problem]);
  const bar: BarContent = {
    faces: <BarFaces room={call.room} people={shownPeople} />,
    // A finished call stays until it is closed: a failed one answers every new start busy till
    // then. The bar says what went wrong as the expanded view's notice does: why the call stopped,
    // or why the microphone it just turned on stays off.
    status: problem,
    visual: visualStatus && {
      ...visualStatus,
      camera: cameraShare,
      stop: () => void call.setScreenShare(false),
    },
    closes: finished,
    controls: finished ? (
      <KitButton onClick={dismissCall}>
        <Text as="span" size="B300">
          {dismissLabel}
        </Text>
      </KitButton>
    ) : (
      <>
        <TitleButton
          label={microphoneLabel}
          icon={microphoneIcon}
          variant={state.microphone ? 'Surface' : 'Critical'}
          onClick={toggleMicrophone}
          size={barControlSize}
          above
        />
        <TitleButton
          label={leaveLabel}
          icon={Icons.PhoneDown}
          variant="Critical"
          size={barControlSize}
          onClick={leave}
          above
        />
      </>
    ),
  };

  return (
    <CallViewChrome
      roomId={roomId}
      title={title}
      subtitle={phaseLabel}
      onClose={onClose}
      footer={controls}
      scrollStage={!!stage && inWindow}
      home={{ roomId: callHomeRoomId(active), threadId: active.origin?.threadId }}
      actions={actions}
      bar={bar}
    >
      {problem && <Notice critical={state.phase === 'failed'}>{problem}</Notice>}
      {visibleFailure && (
        <Notice
          critical
          action={
            <NoticeDismiss
              critical
              label={t('featureUi.call.callView.dismissVoiceCallError')}
              onClick={dismissFailure}
            />
          }
        >
          {`${t('featureUi.call.callView.voiceCallError')}: ${withoutErrorPrefix(
            visibleFailure.message
          )}`}
        </Notice>
      )}
      {liveNotice && <Notice>{t(liveNotice)}</Notice>}
      {floatingCamera && (visualNotice || state.cameraPreview) ? (
        <div className={css.FloatingCameraShare}>
          {visualNotice}
          {cameraPreview}
        </div>
      ) : (
        <>
          {visualNotice}
          {cameraPreview}
        </>
      )}
      {shareProblem && (
        <Notice
          action={
            <Box gap="100" alignItems="Center" justifyContent="End" wrap="Wrap">
              {shareProblem === 'permission' && (
                <KitButton
                  tone="warning"
                  fill="Solid"
                  className={css.WrapButton}
                  onClick={() =>
                    void desktopBridge()
                      ?.copilotCapture?.openSettings()
                      .catch(() => undefined)
                  }
                >
                  <Text as="span" size="B300">
                    {t('featureUi.quickCapture.screenshot.openSettings')}
                  </Text>
                </KitButton>
              )}
              <NoticeDismiss
                label={t('mindroomUi.notices.dismiss')}
                onClick={() => call.dismissCopilotNotice()}
              />
            </Box>
          }
        >
          {shareProblem === 'permission'
            ? `${t('featureUi.desktopAccess.permissions.allowScreenRecording')}. ${t('featureUi.desktopAccess.permissions.screenRecordingRelaunchHint')}`
            : t(SHARE_PROBLEM_KEYS[shareProblem])}
        </Notice>
      )}
      {state.audioBlocked && (
        <Notice
          action={
            <KitButton tone="warning" fill="Solid" onClick={() => void call.resumeAudio()}>
              <Text as="span" size="B300">
                {t('featureUi.calls.panel.playSound')}
              </Text>
            </KitButton>
          }
        >
          {t('featureUi.calls.panel.audioBlocked')}
        </Notice>
      )}
      {STOP_NOTICES.filter(({ flag }) => state[flag]).map(({ flag, act, dismiss }) => {
        const share = flag === 'screenShareStoppedInBackground';
        return (
          <Notice
            key={flag}
            action={
              <Box gap="100" alignItems="Center">
                <KitButton
                  tone="warning"
                  fill="Solid"
                  disabled={share && state.phase !== 'connected'}
                  onClick={() => void act(call)}
                >
                  <Text as="span" size="B300">
                    {t(`featureUi.calls.panel.${share ? 'shareAgain' : 'turnBackOn'}`)}
                  </Text>
                </KitButton>
                <NoticeDismiss
                  label={t('mindroomUi.notices.dismiss')}
                  onClick={() => dismiss(call)}
                />
              </Box>
            }
          >
            {t(`featureUi.calls.panel.${flag}`)}
          </Notice>
        );
      })}
      {state.nativeScreenShareStatus && (
        <Notice
          action={
            state.nativeScreenShareStatus === 'connecting' ? undefined : (
              <NoticeDismiss
                label={t('mindroomUi.notices.dismiss')}
                onClick={() => call.dismissNativeScreenShareStatus()}
              />
            )
          }
        >
          {t(NATIVE_SCREEN_SHARE_STATUS_KEYS[state.nativeScreenShareStatus])}
        </Notice>
      )}
      {access.canLetMembersIn && <MembersCannotCallNotice room={call.room} />}
      {stageArea}
    </CallViewChrome>
  );
}

/** The prescreen's microphone, camera and devices until they are picked: the microphone on. */
const FIRST_CHOICES: PrescreenChoices = { microphone: true, camera: false, devices: {} };

/** A room's call before this device joins it: who is in it, and Join. */
function CallPrescreen({ room, onClose }: { room: Room; onClose: () => void }) {
  const { t } = useTranslation();
  const mx = useMatrixClient();
  const active = useActiveCall();
  const title = revealDirectionControls(useRoomName(room));
  const members = useRoomCallMembers(mx, room);
  const people = callUserIds(members);
  const support = useCallSupport(mx);
  const access = useCallAccess(mx, room);
  const direct = useAtomValue(mDirectAtom).has(room.roomId);
  const store = useStore();
  const { startCall } = useCallActions(mx);
  // Kept with the room's call view, so they stay as picked wherever the prescreen mounts anew.
  const [view, changeView] = useCallViewState(room.roomId);
  const { microphone, camera, devices } = view.prescreen ?? FIRST_CHOICES;
  const choose = (change: (last: PrescreenChoices) => Partial<PrescreenChoices>) =>
    changeView((last) => {
      const from = last.prescreen ?? FIRST_CHOICES;
      return { ...last, prescreen: { ...from, ...change(from) } };
    });
  const starting = useAtomValue(callStartingAtom);
  const startingHere = isCallStartingIn(starting, room.roomId);
  const [joining, setJoining] = useState(false);
  const isJoining = joining || startingHere;
  // Why the last Join (or Answer on a ring) did not start the call: this session's other tab is
  // in a call (it shares this device), or the call could not start at all.
  const [lastStart, setLastStart] = useAtom(callStartProblemAtom);
  const startProblem =
    !isJoining && lastStart?.roomId === room.roomId ? lastStart.result : undefined;
  // It belongs to this opening of the call view: closed and opened again, the view starts
  // afresh. A prescreen that only moves (Dock, Float) unmounts with the view still open.
  useEffect(
    () => () => {
      if (store.get(callPanelRoomAtom) === room.roomId) return;
      setLastStart((last) => (last?.roomId === room.roomId ? undefined : last));
    },
    [room.roomId, setLastStart, store]
  );

  let blocker: string | undefined;
  if (!browserSupportsCalls())
    blocker = t('featureUi.call.callView.yourBrowserDoesNotSupportWebrtcWhich');
  // Calls run only on this deployment's own backend, also one someone else started there
  // (RoomCall.join refuses a backend a room member named).
  else if (support === 'unsupported') {
    blocker = t('featureUi.call.callView.yourHomeserverDoesNotSupportCalling');
  } else if (active) blocker = t('featureUi.call.callView.alreadyInAnotherCallEndTheCurrent');
  else if (starting && !startingHere) blocker = t('featureUi.calls.panel.connectingAnotherCall');
  else if (!access.canJoin) blocker = t('featureUi.call.callView.youDonTHavePermissionToJoin');

  const join = () => {
    setJoining(true);
    setLastStart(undefined);
    const notifyInputs = {
      peopleInCall: people.length,
      direct,
      joinedMembers: room.getJoinedMemberCount(),
    };
    void startCall({
      room,
      kind: 'room',
      microphone,
      video: camera,
      devices,
      // Starting a call rings a direct chat or small room and notifies larger groups.
      notify: chooseCallNotify(notifyInputs),
      notifyInputs,
    })
      .then((result) => {
        noteCallStart(store, mx, room.roomId, result);
      })
      .finally(() => setJoining(false));
  };

  let subtitle: string | undefined;
  if (isJoining) subtitle = t('featureUi.calls.panel.connecting');
  else if (people.length > 0)
    subtitle = t('featureUi.calls.panel.inCall', { count: people.length });

  return (
    <CallViewChrome
      roomId={room.roomId}
      title={title}
      subtitle={subtitle}
      onClose={onClose}
      home={{ roomId: room.roomId }}
    >
      <div className={css.Prescreen}>
        {people.length > 0 ? (
          <div
            className={css.Faces}
            aria-label={t('featureUi.calls.panel.participants')}
            role="list"
          >
            {people.map((userId) => (
              <div key={userId} role="listitem">
                <CallMemberAvatar room={room} userId={userId} size="400" />
              </div>
            ))}
          </div>
        ) : (
          <Icon size="600" src={Icons.Phone} />
        )}
        <Text size="T400" priority="400">
          {people.length > 0
            ? t('featureUi.calls.panel.inCall', { count: people.length })
            : t('featureUi.call.callView.voiceChatSEmptyBeTheFirst')}
        </Text>
        {!blocker && access.canLetMembersIn && <MembersCannotCallNotice room={room} />}
        {blocker ? (
          <Notice>{blocker}</Notice>
        ) : (
          <>
            {startProblem && (
              <Notice>
                {startProblem === 'busy'
                  ? t('featureUi.call.callView.alreadyInAnotherCallEndTheCurrent')
                  : t(PROBLEM_KEYS.service)}
              </Notice>
            )}
            <Box gap="200" alignItems="Center" justifyContent="Center" wrap="Wrap">
              <CallControl
                label={
                  microphone
                    ? t('featureUi.call.controls.turnOffMicrophone')
                    : t('featureUi.call.controls.turnOnMicrophone')
                }
                icon={microphone ? Icons.Mic : Icons.MicMute}
                off={!microphone}
                pressed={microphone}
                onClick={() => choose((last) => ({ microphone: !last.microphone }))}
              />
              <CallControl
                label={
                  camera
                    ? t('featureUi.call.controls.stopCamera')
                    : t('featureUi.call.controls.startCamera')
                }
                icon={camera ? Icons.VideoCamera : Icons.VideoCameraMute}
                pressed={camera}
                onClick={() => choose((last) => ({ camera: !last.camera }))}
              />
              <DeviceControl
                chosen={devices}
                onChoose={(kind, id) =>
                  choose((last) => ({ devices: { ...last.devices, [kind]: id } }))
                }
              />
            </Box>
            <KitButton
              size="lg"
              pill
              tone="success"
              fill="Solid"
              disabled={isJoining || support === 'checking'}
              before={
                isJoining ? (
                  <Spinner size="100" variant="Success" fill="Solid" />
                ) : (
                  <Icon size="100" src={Icons.Phone} />
                )
              }
              onClick={join}
            >
              <Text as="span" size="B400">
                {isJoining
                  ? t('featureUi.calls.panel.connecting')
                  : t('featureUi.call.prescreenControls.join')}
              </Text>
            </KitButton>
          </>
        )}
      </div>
    </CallViewChrome>
  );
}

/**
 * The room's call panel. It shows the call this device is in when that call belongs here (the
 * room's own call, or an agent call started from this room), and otherwise the room's call to join.
 */
export function CallPanel({ room, onClose }: { room: Room; onClose: () => void }) {
  const active = useActiveCall();
  if (active && isActiveCallShownIn(active, room.roomId)) {
    return <JoinedCall active={active} roomId={room.roomId} onClose={onClose} />;
  }
  return <CallPrescreen room={room} onClose={onClose} />;
}
