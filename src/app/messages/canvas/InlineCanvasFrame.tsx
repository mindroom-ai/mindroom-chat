import {
  type ReactNode,
  type Ref,
  use,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { createPortal } from 'react-dom';
import { MatrixEventEvent, type MatrixClient, type MatrixEvent, type Room } from 'matrix-js-sdk';
import { Box, Icon, Icons, Text } from 'folds';
import { useTranslation } from 'react-i18next';
import { CanvasIcon } from '../../ui/CanvasIcon';
import { KitButton } from '../../ui/kit/Button';
import { canvasesEnabled } from '../../config/canvases';
import { getClientConfig, useClientConfig } from '../../config/useClientConfig';
import { isClientDeactivated } from '../../matrix/client/closeClient';
import { isKnownRedactedEventId } from '../../matrix/eventRevision';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { getMxIdLocalPart } from '../../matrix/matrix';
import { getMemberDisplayName, splitUserIdSuffix } from '../../matrix/room';
import type { ChatUiAction } from '../../matrix/protocol/chatUiProtocol';
import { ExternalLinkDialog } from '../../rich-text/ExternalLinkDialog';
import { IsolatedText, isolateInSentence, ownDirectionLine } from '../../ui/directional';
import { TipButton } from '../../ui/TipButton';
import { ChatUiActionButton } from '../../ui-actions/ChatUiActionButton';
import { ChatUiActionContext } from '../../ui-actions/ChatUiActionProvider';
import { INLINE_CANVAS_ATTRIBUTE, MessageInlineCanvasContext } from '../hoverToolbarPlacement';
import { useCanvasPage } from './useCanvasPage';
import { useCanvasSavedState } from './useCanvasSavedState';
import { useCanvasStateShare } from './useCanvasStateShare';
import {
  useCanvasHost,
  type CanvasUploadRecovery,
  type RefusedCanvasUpload,
} from './useCanvasHost';
import type { CanvasSubmission } from './canvasMessages';
import { CanvasAnswerBar } from './CanvasAnswerBar';
import { CanvasPageErrors } from './CanvasPageErrors';
import { CanvasUpdateNotice } from './CanvasUpdateNotice';
import { useCanvasTheme } from './useCanvasTheme';
import * as css from './canvasHost.css';
import { buildCanvasDocument, canvasDocumentKey } from './canvasDocument';
import { SizedInlineCanvasFrame } from './SizedInlineCanvasFrame';
import { SecretRequestRowScopeContext } from '../inlineSecretRequests';
import { inlineCanvasHeightKey } from './inlineCanvasHeightCache';
import { InlineCanvasPlacementContext } from './inlineCanvasPlacement';
import {
  canvasFindCaption,
  type CanvasSlot,
  type createCanvasPlacementSlots,
} from './canvasPlacementSlots';
import { isFramedInlineCanvas, readInlineCanvasAction } from './inlineCanvasPresentation';
import { HeldInlineCanvasFramingContext } from './useHeldInlineCanvasFraming';

type CanvasAction = Extract<ChatUiAction, { action: 'show_canvas' }>;
type CanvasSlots = ReturnType<typeof createCanvasPlacementSlots>;
type CanvasPortal = {
  slots: CanvasSlots;
  slot?: CanvasSlot;
  onUploadPendingChange: (host: symbol, pending: boolean) => void;
  uploadRecovery: CanvasUploadRecovery;
};

/** Refusals can outlive this page, but never the original inline owner. */
function useCanvasUploadRecovery(): CanvasUploadRecovery {
  const [refusals, setRefusals] = useState<Map<CanvasSubmission, RefusedCanvasUpload>>();
  const record: CanvasUploadRecovery['record'] = useCallback((submission, refused) => {
    setRefusals((current) => {
      if (!refused && !current?.has(submission)) return current;
      const next = new Map(current);
      if (refused) next.set(submission, refused);
      else next.delete(submission);
      return next;
    });
  }, []);
  return { next: refusals?.values().next().value, record };
}

const inSlot = (portal: CanvasPortal | undefined, body: ReactNode) => {
  if (!portal) return body;
  const { slot } = portal;
  return slot
    ? createPortal(
        <MessageInlineCanvasContext value={slot.setInlineCanvasCount}>
          {body}
        </MessageInlineCanvasContext>,
        slot.node
      )
    : null;
};

function PageStatus({ failed, onRetry }: { failed: boolean; onRetry: () => void }) {
  const { t } = useTranslation();
  return (
    <Box direction="Column" alignItems="Start" gap="100">
      <Text size="T300" role={failed ? 'alert' : 'status'}>
        {t(failed ? 'mindroomUi.canvas.loadFailed' : 'mindroomUi.canvas.loading')}
      </Text>
      {failed && (
        <KitButton onClick={onRetry}>
          <Text as="span" size="B300">
            {t('mindroomUi.canvas.retry')}
          </Text>
        </KitButton>
      )}
    </Box>
  );
}

type InlineCanvasProps = {
  mx: MatrixClient;
  room: Room;
  action: CanvasAction;
  libraries: boolean;
  remote: boolean;
};

/** A page that only shows: no answers, saved state or error reports. */
function PassiveInlineCanvas({ mx, action, libraries, remote }: InlineCanvasProps) {
  const { colorScheme, theme } = useCanvasTheme();
  const [attempt, setAttempt] = useState(0);
  const page = useCanvasPage(mx, action.event, action.revisionEventId, action.canvas, attempt);
  const html = page.status === 'ready' ? page.html : undefined;
  const doc = useMemo(
    () =>
      html === undefined
        ? undefined
        : buildCanvasDocument(
            html,
            // A raw page uses none of Chat's theme, so switching the theme leaves it as it is.
            action.canvas.raw === true ? 'light' : colorScheme,
            action.canvas.raw === true ? undefined : theme,
            action.canvas.title,
            libraries,
            {},
            {
              inline: true,
              readOnly: true,
              raw: action.canvas.raw === true,
              width: action.canvas.width,
              remote,
              pinned: action.canvas.libraries,
            }
          ),
    [
      html,
      colorScheme,
      theme,
      action.canvas.title,
      action.canvas.raw,
      action.canvas.width,
      action.canvas.libraries,
      libraries,
      remote,
    ]
  );
  if (doc === undefined)
    return (
      <PageStatus
        failed={page.status === 'failed'}
        onRetry={() => setAttempt((count) => count + 1)}
      />
    );
  const documentKey = canvasDocumentKey(doc);
  return (
    <SizedInlineCanvasFrame
      key={`${action.revisionEventId}:${documentKey}`}
      heightKey={inlineCanvasHeightKey(documentKey, action.canvas.width, action.canvas.raw)}
      doc={doc}
      title={action.canvas.title}
      width={action.canvas.width}
      raw={action.canvas.raw === true}
    />
  );
}

/**
 * The page as the panel hosts it: its answers wait for the user's Send, its inputs and saved
 * state come back whenever it starts again (every time its row scrolls back into view), its errors
 * can go to the agent, and an update waits while the user works in it.
 */
function InteractiveInlineCanvas({
  mx,
  room,
  action,
  agentName,
  libraries,
  remote,
  controlsRef,
  portal,
  uploadRecovery,
}: InlineCanvasProps & {
  agentName: string;
  controlsRef: Ref<HTMLDivElement>;
  portal?: CanvasPortal;
  uploadRecovery: CanvasUploadRecovery;
}) {
  const { colorScheme, theme } = useCanvasTheme();
  const { t } = useTranslation();
  const [attempt, setAttempt] = useState(0);
  const [restarts, setRestarts] = useState(0);
  const page = useCanvasPage(mx, action.event, action.revisionEventId, action.canvas, attempt);
  // The panel's key, so the panel opens where the page in the thread left off.
  const saved = useCanvasSavedState(mx, action.eventId);
  // Only the requester runs the page here, and only their copy may reach the agent.
  const shared = !!action.shareState;
  const share = useCanvasStateShare(mx, room, action.eventId, shared);
  // The page waits until its saved state is read, so it starts from it.
  const loaded = page.status === 'ready' && saved.ready ? page : undefined;
  const [uploadOwner] = useState(() => Symbol());
  const onUploadPendingChange = portal?.onUploadPendingChange;
  useLayoutEffect(
    () => () => onUploadPendingChange?.(uploadOwner, false),
    [onUploadPendingChange, uploadOwner]
  );
  const authorized = () => {
    const config = getClientConfig();
    return (
      !!config &&
      canvasesEnabled(config) &&
      !isClientDeactivated(mx) &&
      mx.getRoom(room.roomId) === room &&
      room.getMyMembership() === 'join' &&
      !mx.isUserIgnored(action.agentUserId) &&
      !isKnownRedactedEventId(room, action.eventId) &&
      !!readInlineCanvasAction(action.event, mx.getSafeUserId(), room)
    );
  };
  const host = useCanvasHost({
    mx,
    room,
    canvas: {
      eventId: action.eventId,
      revisionEventId: action.revisionEventId,
      agentUserId: action.agentUserId,
      threadId: action.threadId,
      title: action.canvas.title,
      html: loaded ? loaded.html : '',
      ...(action.canvas.raw ? { raw: true as const } : {}),
      ...(action.canvas.width === undefined ? {} : { width: action.canvas.width }),
      ...(action.canvas.libraries ? { libraries: action.canvas.libraries } : {}),
      ...(loaded ? {} : { status: page.status === 'ready' ? 'loading' : page.status }),
    },
    agentName,
    colorScheme,
    theme,
    build: (shown) =>
      buildCanvasDocument(
        shown.html,
        // A raw page uses none of Chat's theme.
        shown.raw ? 'light' : shown.colorScheme,
        shown.raw ? undefined : shown.theme,
        shown.title,
        libraries,
        saved.read(),
        {
          inline: true,
          raw: shown.raw === true,
          width: shown.width,
          remote,
          pinned: shown.libraries,
          externalLinks: true,
        }
      ),
    buildKey: `${libraries}:${remote}:${restarts}`,
    placement: portal && {
      destination: portal.slot?.node,
      canSend: () => {
        const { slot, slots } = portal;
        return (
          !!slot?.node.isConnected &&
          slots.locationOf(action.eventId) === slot &&
          !slot.node.closest('[inert]') &&
          slot.node.getClientRects().length > 0 &&
          getComputedStyle(slot.node).visibility === 'visible' &&
          authorized()
        );
      },
      onUploadPendingChange: (pending) => portal.onUploadPendingChange(uploadOwner, pending),
    },
    uploadRecovery,
    // Initial standalone uploads keep their existing detached send behavior.
    canFinishUpload: (retry) => (!portal && !retry) || authorized(),
    onSaveState: (change, byUser) => {
      saved.save(change);
      // What the page saves before the user works in it is not theirs to share.
      if (byUser) share(saved.read());
    },
  });
  const { displayed, canYield, pause } = host;
  const slots = portal?.slots;
  const slot = portal?.slot;
  useLayoutEffect(
    () => slots?.protect(action.eventId, canYield),
    [slots, action.eventId, canYield]
  );
  // Keep the host and its snapshot across a portal change, but never carry automatic sending
  // across it. Cleanup also covers removal before the standalone slot has mounted.
  useLayoutEffect(() => (slot ? () => pause() : undefined), [slot, pause]);
  const reportHeldFraming = use(HeldInlineCanvasFramingContext);
  const { event } = action;
  const framed = isFramedInlineCanvas(displayed);
  const standalone = !portal || slot?.kind === 'notice';
  const heldFraming =
    standalone && framed !== isFramedInlineCanvas(action.canvas) ? framed : undefined;
  useLayoutEffect(() => {
    if (!reportHeldFraming || heldFraming === undefined) return undefined;
    reportHeldFraming(event, heldFraming);
    return () => reportHeldFraming(event, undefined);
  }, [event, heldFraming, reportHeldFraming]);
  const body = (
    <Box direction="Column" gap="100">
      <CanvasPageErrors host={host} room={room} agentName={agentName} />
      <CanvasUpdateNotice host={host} agentName={agentName} inline />
      {/* Above the page, so the user reads it before they type anything the room can read. */}
      {shared && (
        <Text size="T200" priority="300" data-canvas-shared>
          {t('mindroomUi.canvas.sharedNotice', { agent: agentName })}
        </Text>
      )}
      {displayed.status === 'failed' ? (
        <PageStatus failed onRetry={() => setAttempt((count) => count + 1)} />
      ) : (
        <SizedInlineCanvasFrame
          // A restart builds a new document but keeps the frame's count of escapes.
          key={displayed.revisionEventId}
          // Restoring saved state can change the iframe HTML, not the revision being restored.
          heightKey={inlineCanvasHeightKey(
            `interactive:${displayed.revisionEventId}`,
            displayed.width,
            displayed.raw
          )}
          frameRef={host.frameRef}
          onRestart={() => setRestarts((count) => count + 1)}
          doc={displayed.status ? undefined : host.doc}
          title={displayed.title}
          width={displayed.width}
          raw={displayed.raw === true}
        >
          {displayed.status && (
            <PageStatus failed={false} onRetry={() => setAttempt((count) => count + 1)} />
          )}
        </SizedInlineCanvasFrame>
      )}
      <CanvasAnswerBar host={host} room={room} agentName={agentName} shared={false} inline />
      {host.linkDialog && <ExternalLinkDialog {...host.linkDialog} />}
    </Box>
  );
  return inSlot(
    portal,
    <InlineCanvasPresentation
      action={action}
      canvas={displayed}
      agentName={agentName}
      controlsRef={controlsRef}
      portal={portal}
    >
      {body}
    </InlineCanvasPresentation>
  );
}

/** The panel handoff and a change between header and footer both replace the trusted controls. */
function InlineCanvasControlsFocus({
  children,
}: {
  children: (controlsRef: Ref<HTMLDivElement>) => ReactNode;
}) {
  // Undefined while the whole canvas is unmounted or hidden, null while there is no handoff.
  const focused = useRef<HTMLButtonElement | null>(undefined);
  useLayoutEffect(() => {
    focused.current = null;
    return () => {
      focused.current = undefined;
    };
  }, []);
  const ref = useCallback((controls: HTMLDivElement | null) => {
    if (!controls) return undefined;
    const doc = controls.ownerDocument;
    const buttons = () => [
      ...controls.querySelectorAll<HTMLButtonElement>('button[data-inline-canvas-control]'),
    ];
    const previous = focused.current;
    if (previous) {
      focused.current = null;
      if (!previous.isConnected && doc.activeElement === doc.body) {
        const next = buttons().find(
          (button) => button.dataset.inlineCanvasControl === previous.dataset.inlineCanvasControl
        );
        if (next && !next.disabled && !next.closest('[inert]')) next.focus({ preventScroll: true });
      }
    }
    // React detaches this ref before it removes the old controls from the DOM.
    return () => {
      if (focused.current !== undefined) {
        focused.current = buttons().find((button) => button === doc.activeElement) ?? null;
      }
    };
  }, []);
  return children(ref);
}

function InlineCanvasPresentation({
  action,
  canvas,
  agentName,
  readOnly = false,
  controlsRef,
  portal,
  children,
}: {
  action: CanvasAction;
  canvas: Pick<CanvasAction['canvas'], 'title' | 'raw' | 'width'>;
  agentName: string;
  readOnly?: boolean;
  controlsRef?: Ref<HTMLDivElement>;
  portal?: CanvasPortal;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  const setInlineCanvasCount = use(MessageInlineCanvasContext);
  useLayoutEffect(() => {
    if (!setInlineCanvasCount) return undefined;
    setInlineCanvasCount((count) => count + 1);
    return () => setInlineCanvasCount((count) => count - 1);
  }, [setInlineCanvasCount]);
  const framed = readOnly || isFramedInlineCanvas(canvas);
  const { slot, slots } = portal ?? {};
  const { title } = canvas;
  useLayoutEffect(() => {
    if (slot?.kind === 'answer') slots?.reportTitle(action.eventId, slot, title, framed);
  }, [action.eventId, slot, slots, title, framed]);
  const { event, agentUserId } = action;
  const actions = readOnly ? undefined : use(ChatUiActionContext);
  const openAction = actions && !actions.textRequest ? actions.read(event) : undefined;
  const unavailableReason = openAction ? actions?.unavailable(openAction) : undefined;
  const [name, idSuffix] = splitUserIdSuffix(agentName, agentUserId);
  const agent = `${isolateInSentence(name)}${idSuffix}`;
  const attribution = t('mindroomUi.canvas.fromAgent', { agent });
  const controls = !readOnly && (
    <div
      ref={controlsRef}
      className={framed ? css.InlineCardControls : css.InlineFooter}
      data-find-ignore
    >
      <TipButton
        data-inline-canvas-control="info"
        align={framed ? 'End' : 'Start'}
        dismissOnFrameFocusWithin={framed ? undefined : `[${INLINE_CANVAS_ATTRIBUTE}]`}
        className={framed ? css.InlineCardInfo : css.InlineFooterInfo}
        tip={<IsolatedText text={t('mindroomUi.canvas.inlineDisclosure', { agent })} />}
        aria-label={attribution}
      >
        <Icon size="50" src={Icons.Info} style={{ flexShrink: 0 }} />
        {!framed && (
          <Text
            as="span"
            size="T200"
            truncate={!idSuffix}
            style={idSuffix ? { overflowWrap: 'anywhere' } : undefined}
          >
            <IsolatedText text={attribution} />
          </Text>
        )}
      </TipButton>
      {openAction && <ChatUiActionButton event={event} placement={framed ? 'header' : 'footer'} />}
    </div>
  );
  const note = unavailableReason && (
    <div className={framed ? css.InlineCardNote : undefined} data-find-ignore>
      <Text size="T200" priority="300" role="note">
        {unavailableReason}
      </Text>
    </div>
  );
  return (
    <div
      role="group"
      aria-label={canvas.title}
      className={framed ? css.InlineCard : css.InlineFlow}
      {...{ [INLINE_CANVAS_ATTRIBUTE]: '' }}
    >
      {/* Separate slots let the ref cleanup see the focused button before React removes it. */}
      {framed && (
        <div className={css.InlineCardHeader}>
          <div className={css.InlineCardTitle} data-canvas-notice-title>
            <Icon size="100" src={CanvasIcon} style={{ flexShrink: 0 }} />
            <Text as="span" size="T300" truncate {...ownDirectionLine}>
              {canvas.title}
            </Text>
          </div>
          {controls}
        </div>
      )}
      {!framed && controls}
      {framed && note}
      <div className={framed ? css.InlineCardBody : css.InlineFlowBody} data-find-ignore>
        {children}
      </div>
      {!framed && note}
    </div>
  );
}

function CanvasDestination({
  eventId,
  slots,
  answer,
}: {
  eventId: string;
  slots: CanvasSlots;
  answer?: { label: string; fallback: ReactNode };
}) {
  const kind = answer ? 'answer' : 'notice';
  const rowScope = use(SecretRequestRowScopeContext);
  const registerCount = use(MessageInlineCanvasContext);
  const ref = useRef<HTMLDivElement>(null);
  const caption = useSyncExternalStore(slots.subscribe, () => {
    const location = slots.locationOf(eventId);
    if (typeof location !== 'object' || location.node !== ref.current) return undefined;
    const title = slots.getPlacedCanvases().get(eventId);
    return answer && title && !title[1] ? canvasFindCaption(title, answer.label) : '';
  });
  useLayoutEffect(() => {
    const node = ref.current;
    if (!node || (kind === 'answer' && node.closest('details'))) return undefined;
    return slots.register(
      eventId,
      { kind, node, setInlineCanvasCount: kind === 'notice' ? registerCount : undefined },
      () => rowScope?.mounted === false
    );
  }, [eventId, kind, registerCount, rowScope, slots]);
  if (!answer) return <div ref={ref} />;
  return (
    <div>
      {caption === undefined
        ? answer.fallback
        : caption && (
            <div data-find-active-only hidden>
              {caption}
            </div>
          )}
      <div ref={ref} />
    </div>
  );
}

export function InlineCanvasAnswerSlot({
  eventId,
  label,
  fallback,
}: {
  eventId: string;
  label: string;
  fallback: ReactNode;
}) {
  const placement = use(InlineCanvasPlacementContext);
  return placement ? (
    <CanvasDestination eventId={eventId} slots={placement.slots} answer={{ label, fallback }} />
  ) : (
    fallback
  );
}

function InlineCanvas({
  props,
  readOnly,
  portal,
  uploadRecovery,
}: {
  props: InlineCanvasProps;
  readOnly?: boolean;
  portal?: CanvasPortal;
  uploadRecovery: CanvasUploadRecovery;
}) {
  const { t } = useTranslation();
  const { room, action } = props;
  const actions = readOnly ? undefined : use(ChatUiActionContext);
  const inPanel = actions?.openCanvasId === action.eventId;
  const agentName =
    getMemberDisplayName(room, action.agentUserId) ??
    getMxIdLocalPart(action.agentUserId) ??
    action.agentUserId;
  if (readOnly)
    return (
      <InlineCanvasPresentation
        action={action}
        canvas={action.canvas}
        agentName={agentName}
        readOnly
      >
        <PassiveInlineCanvas {...props} />
      </InlineCanvasPresentation>
    );
  return (
    <InlineCanvasControlsFocus>
      {(controlsRef) =>
        inPanel ? (
          inSlot(
            portal,
            <InlineCanvasPresentation
              action={action}
              canvas={action.canvas}
              agentName={agentName}
              controlsRef={controlsRef}
              portal={portal}
            >
              <Text size="T300" priority="300" role="status" data-canvas-in-panel>
                {t('mindroomUi.canvas.shownInPanel')}
              </Text>
            </InlineCanvasPresentation>
          )
        ) : (
          <InteractiveInlineCanvas
            {...props}
            agentName={agentName}
            controlsRef={controlsRef}
            portal={portal}
            uploadRecovery={uploadRecovery}
          />
        )
      }
    </InlineCanvasControlsFocus>
  );
}

function StandaloneInlineCanvas({
  props,
  readOnly,
}: {
  props: InlineCanvasProps;
  readOnly?: boolean;
}) {
  const uploadRecovery = useCanvasUploadRecovery();
  return <InlineCanvas props={props} readOnly={readOnly} uploadRecovery={uploadRecovery} />;
}

function useInlineCanvasProps(event: MatrixEvent): InlineCanvasProps | undefined {
  const config = useClientConfig();
  const mx = useMatrixClient();
  const [, refresh] = useReducer((count: number) => count + 1, 0);
  useEffect(() => {
    const redacted = () => queueMicrotask(refresh);
    event.on(MatrixEventEvent.Replaced, refresh);
    event.on(MatrixEventEvent.BeforeRedaction, redacted);
    return () => {
      event.off(MatrixEventEvent.Replaced, refresh);
      event.off(MatrixEventEvent.BeforeRedaction, redacted);
    };
  }, [event]);
  if (!canvasesEnabled(config)) return undefined;
  const room = mx.getRoom(event.getRoomId());
  if (!room) return undefined;
  const action = readInlineCanvasAction(event, mx.getSafeUserId(), room);
  return (
    action && {
      mx,
      room,
      action,
      libraries: config.mindroom?.canvas?.libraries === true,
      remote: config.mindroom?.canvas?.remoteAssets === true,
    }
  );
}

function OwnedInlineCanvas({
  eventId,
  event,
  slots,
}: {
  eventId: string;
  event: MatrixEvent;
  slots: CanvasSlots;
}) {
  const location = useSyncExternalStore(slots.subscribe, () => slots.locationOf(eventId));
  // The answer or notice row may scroll away without removing its keyed owner.
  const uploadRecovery = useCanvasUploadRecovery();
  const uploading = useRef<symbol>(undefined);
  const [, refresh] = useReducer((count: number) => count + 1, 0);
  const onUploadPendingChange = useCallback((host: symbol, pending: boolean) => {
    // A detached host's upload can finish after a new host has started its own.
    if (!pending && uploading.current !== host) return;
    // Record this synchronously in case the row leaves before the host can render again.
    uploading.current = pending ? host : undefined;
    refresh();
  }, []);
  // Eviction drops the portal and iframe, but keeps the host until a confirmed upload settles.
  if ((!location || location === 'offscreen') && !uploading.current) return null;
  return (
    <InlineCanvasForEvent
      event={event}
      portal={{
        slots,
        slot: typeof location === 'object' ? location : undefined,
        onUploadPendingChange,
        uploadRecovery,
      }}
    />
  );
}

function InlineCanvasForEvent({
  event,
  readOnly,
  portal,
  fallback = null,
}: {
  event: MatrixEvent;
  readOnly?: boolean;
  portal?: CanvasPortal;
  fallback?: ReactNode;
}) {
  const props = useInlineCanvasProps(event);
  if (!props) return fallback;
  const { eventId } = props.action;
  return portal ? (
    <InlineCanvas
      key={eventId}
      props={props}
      portal={portal}
      uploadRecovery={portal.uploadRecovery}
    />
  ) : (
    <StandaloneInlineCanvas key={eventId} props={props} readOnly={readOnly} />
  );
}

/** One host keyed by the original event, outside both destinations and outside the portal. */
export function InlineCanvasOwners() {
  const placement = use(InlineCanvasPlacementContext);
  return (
    placement &&
    [...placement.notices].map(([eventId, event]) => (
      <OwnedInlineCanvas key={eventId} eventId={eventId} event={event} slots={placement.slots} />
    ))
  );
}

/** The original notice keeps its existing standalone or passive presentation outside placement. */
export function InlineCanvasFrame({
  event,
  readOnly = false,
  fallback = null,
}: {
  event: MatrixEvent;
  readOnly?: boolean;
  fallback?: ReactNode;
}) {
  const placement = use(InlineCanvasPlacementContext);
  const eventId = event.getId();
  if (placement && !readOnly && eventId && placement.notices.has(eventId)) {
    return <CanvasDestination eventId={eventId} slots={placement.slots} />;
  }
  return <InlineCanvasForEvent event={event} readOnly={readOnly} fallback={fallback} />;
}
