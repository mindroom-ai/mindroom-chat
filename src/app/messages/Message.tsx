import { useAgentTrustVersion } from '../matrix/hooks/useAgentTrustVersion';
import {
  Fragment,
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type FocusEvent,
  type KeyboardEventHandler,
  type MouseEvent,
  type MouseEventHandler,
  type PointerEvent,
  type ReactNode,
  type Ref,
} from 'react';
import { useTranslation } from 'react-i18next';
import classNames from 'classnames';
import { useFocusWithin, useHover } from 'react-aria';
import { FocusTrap } from 'focus-trap-react';
import type { MatrixEvent, Relations, Room } from 'matrix-js-sdk';
import {
  Avatar,
  Box,
  Icon,
  IconButton,
  Icons,
  Text,
  color,
  config,
  toRem,
  type IconSrc,
  type RectCords,
} from 'folds';
import { PopOut, revealDirectionControls } from '../ui/directional';
import { DialogOpenerContext } from '../ui/ModalLayer';
import { useRowInteraction } from '../ui/rowInteraction';
import { Line, Menu } from '../ui/glass/GlassPrimitives';
import { ActionDialog } from '../ui/ActionDialog';
import { KitButton } from '../ui/kit/Button';
import { TextField } from '../ui/kit/TextField';
import { MenuEntry, MenuGroup } from '../ui/MenuEntry';
import { ForkIcon } from './ForkIcon';
import { RunStatsIcon } from './RunStatsIcon';
import { IconTooltip } from '../ui/IconTooltip';
import { EmojiBoard } from '../emoji/board/LazyEmojiBoard';
import { MEMBER_JOIN_ICON, useMemberEventParser } from './useMemberEventParser';
import type { HistoricalActivity } from '../plugins/historicalActivity';
import { describeRoomStateChange, RoomStateSentence } from './roomStateChange';
import { Time } from './Time';
import type { ReplyTiming } from './replyTiming';
import { LONG_PRESS_MS, LONG_PRESS_SLOP, useLongPress } from '../lib/hooks/useLongPress';
import { today } from '../lib/time';
import {
  AvatarBase,
  BubbleLayout,
  CompactLayout,
  MessageBase,
  ModernLayout,
  Username,
  UsernameBold,
} from './layout/layout';
import { usePhoneReadingLayout } from './layout/usePhoneReadingLayout';
import { UserAvatar } from '../avatars/UserAvatar';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { useMediaAuthentication } from '../matrix/hooks/useMediaAuthentication';
import { MessageLayout, settingsAtom, type MessageSpacing } from '../preferences/settings';
import { useSetting } from '../preferences/useSetting';
import { getMemberAvatarMxc, getMemberDisplayName } from '../matrix/room';
import { getMxIdLocalPart, mxcUrlToHttp } from '../matrix/matrix';
import { copyToClipboard, selectableTextNear } from '../lib/dom';
import { isTrustedMindroomAgent } from '../matrix/protocol/agentTrustStore';
import { getAiRunCompactModelLabel } from '../matrix/protocol/aiRunModelLabel';
import { FORWARD_SOURCE_KEY, readForwardSourceRef } from '../matrix/protocol/forwardSource';
import type { LongTextSource } from '../matrix/protocol/longText';
import { canEditMessageEvent } from './edit/canEditMessageEvent';
import { MessageEditor } from './edit/MessageEditor';
import type { MessageEditDraft } from './edit/useMessageEditDraft';
import { MessageBugReportItem, useCanReportMessageBug } from '../bug-reports/MessageBugReportItem';
import { useThreadPinning } from '../event-store/threads/useThreadPinning';
import { isConfirmedMatrixEventId } from '../event-store/threads/threadRouteUtils';
import { AvatarModelMark, ModelBadge } from './agent-run/ModelBadge';
import { MidTurnLiveChip } from './agent-run/MidTurnLiveChip';
import {
  isKeyboardFocus,
  MessageInlineCanvasContext,
  useReadingToolbarFit,
  useToolbarClearance,
} from './hoverToolbarPlacement';
import { getSenderNameTone } from './senderNameTone';
import {
  AiRunControls,
  AiRunMenuItem,
  DownloadOriginalMenuItem,
  useMessageControls,
  type AiRunControlsRenderProps,
} from './MessageControls';
import { AiRunDetailsTarget as aiRunDetailsTarget } from './MessageControls.css';
import { isCopyTextMessageContent, resolveMessageCopyTexts } from './messageCopyText';
import { MessageToolbarCopyButton } from './MessageToolbarCopyButton';
import { MessageCopyLinkItem } from './MessageCopyLinkItem';
import {
  MessageAllReactionItem,
  MessageQuickReactions,
  MessageToolbarQuickReactions,
  type ReactionHandler,
} from './reactions/MessageReactionActions';
import { MessageReadReceiptItem, MessageSourceCodeItem } from './MessageInspectionActions';
import * as css from './styles.css';
import * as copyCss from './MessageCopyActions.css';
import * as stateCss from './roomStateChange.css';
import type { MindroomTransport } from '../computer/mindroomTransport';
import { MessageRemindItem } from './reminders/MessageRemindItem';
import { RemindMeDialog } from './reminders/RemindMeDialog';
import { MessageSaveItem } from './saved/MessageSaveItem';
import { SavedIndicator } from './saved/SavedIndicator';
import { ForwardMessageDialog } from './forward/ForwardMessageDialog';
import { ForwardSourceLabel } from './forward/ForwardSourceLabel';
import { getForwardSource } from './forward/forwardContent';

type ToolbarActionProps = {
  label: string;
  icon: IconSrc;
  onClick: MouseEventHandler<HTMLButtonElement>;
  /** For buttons that open something: whether it is open. */
  pressed?: boolean;
  /** For buttons that open a dialog (e.g. Reply stats). */
  expanded?: boolean;
  hasPopup?: 'dialog';
  /** Optional accent class on the toolbar button itself. */
  buttonClassName?: string;
  /** The icon points along the reading direction, so right-to-left languages mirror it. */
  directional?: boolean;
  /** Moves a glyph that is drawn off-centre in its box back to the middle, or tints it. */
  iconClassName?: string;
};

/** An icon button of the hover toolbar, which shows its name in a tooltip above it. */
function ToolbarAction({
  label,
  icon,
  onClick,
  pressed,
  expanded,
  hasPopup,
  buttonClassName,
  directional,
  iconClassName,
}: ToolbarActionProps) {
  return (
    <IconTooltip label={label} position="Top">
      {(tooltipRef) => (
        <IconButton
          ref={tooltipRef}
          className={classNames(css.MessageToolbarButton, buttonClassName)}
          variant="SurfaceVariant"
          fill="None"
          aria-label={label}
          aria-pressed={pressed}
          aria-expanded={expanded}
          aria-haspopup={hasPopup}
          onClick={onClick}
        >
          <Icon
            src={icon}
            size="50"
            className={iconClassName}
            data-directional={directional || undefined}
          />
        </IconButton>
      )}
    </IconTooltip>
  );
}

/** A small modal for the message actions that need a confirmation or a reason. */
function MessageActionDialog({
  title,
  description,
  confirmLabel,
  busyLabel,
  reasonLabel,
  error,
  done,
  busy,
  onConfirm,
  onClose,
}: {
  title: string;
  description: string;
  confirmLabel: string;
  busyLabel: string;
  reasonLabel?: string;
  error?: string;
  done?: string;
  busy: boolean;
  onConfirm: (reason: string) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const [reason, setReason] = useState('');
  return (
    <ActionDialog label={title} onClose={onClose} busy={busy}>
      <Text size="T300">{description}</Text>
      {reasonLabel && (
        <TextField
          label={reasonLabel}
          value={reason}
          disabled={busy}
          onChange={(evt) => setReason(evt.target.value)}
        />
      )}
      {error && (
        <Text role="alert" size="T200" style={{ color: color.Critical.Main }}>
          {error}
        </Text>
      )}
      {done && (
        <Text role="status" size="T200" style={{ color: color.Success.Main }}>
          {done}
        </Text>
      )}
      <Box justifyContent="End" gap="200">
        <KitButton disabled={busy} onClick={onClose}>
          {t('threadActions.cancel')}
        </KitButton>
        {!done && (
          <KitButton
            tone="critical"
            fill="Solid"
            disabled={busy}
            onClick={() => onConfirm(reason.trim())}
          >
            {busy ? busyLabel : confirmLabel}
          </KitButton>
        )}
      </Box>
    </ActionDialog>
  );
}

const isCoarsePointer = (): boolean =>
  globalThis.matchMedia?.('(pointer: coarse)').matches ?? false;

/** Whether the primary pointer hovers. A touch screen's emulated mouse after a tap does not. */
const canHover = (): boolean => globalThis.matchMedia?.('(hover: hover)').matches ?? true;

/**
 * "Copy Text": the message body, without the tool call markers MindRoom adds. A reply with tool
 * calls also offers its text with each call written out, as an icon beside the item, or as a
 * labelled row of its own on touch screens. While a long text loads, the item waits for it.
 */
export function MessageCopyTextItem({
  content,
  originalContent,
  resolvedContent,
  toolRows,
  loading = false,
  onClose,
}: {
  content: Record<string, unknown>;
  originalContent?: Record<string, unknown>;
  resolvedContent?: Record<string, unknown>;
  /** Whether the message's tool markers draw tool rows: their lines then stay out of the copy. */
  toolRows: boolean;
  loading?: boolean;
  onClose?: () => void;
}) {
  const { t } = useTranslation();
  const [failed, setFailed] = useState(false);
  const texts = useMemo(() => {
    if (loading) return undefined;
    return resolveMessageCopyTexts(content, originalContent ?? content, resolvedContent, toolRows);
  }, [content, loading, originalContent, resolvedContent, toolRows]);
  const handleCopy = async (text: string | undefined) => {
    if (text === undefined) return;
    const copied = await copyToClipboard(text);
    setFailed(!copied);
    if (copied) onClose?.();
  };

  let label = t('mindroomUi.messages.messageCopyActions.copyText');
  if (failed) label = t('threadActions.failed');
  else if (loading) label = t('mindroomUi.messages.messageCopyActions.copyTextLoading');
  const copyText = (
    <MenuEntry
      label={label}
      icon={failed ? Icons.Warning : Icons.Text}
      critical={failed}
      disabled={loading}
      onSelect={() => void handleCopy(texts?.text)}
    />
  );
  const withToolCalls = texts?.textWithToolCalls;
  if (withToolCalls === undefined) return copyText;

  const withToolCallsLabel = t('mindroomUi.messages.messageCopyActions.copyTextWithToolCalls');
  if (isCoarsePointer()) {
    return (
      <>
        {copyText}
        <MenuEntry
          label={withToolCallsLabel}
          icon={Icons.Terminal}
          onSelect={() => void handleCopy(withToolCalls)}
        />
      </>
    );
  }
  return (
    <Box alignItems="Center" gap="100">
      <Box grow="Yes" direction="Column">
        {copyText}
      </Box>
      <Line
        className={copyCss.CopyActionDivider}
        direction="Vertical"
        variant="Surface"
        size="300"
      />
      <IconButton
        // The second action of the row, a row of the message menu of its own.
        role="menuitem"
        size="300"
        radii="300"
        variant="Surface"
        aria-label={withToolCallsLabel}
        title={withToolCallsLabel}
        onClick={() => void handleCopy(withToolCalls)}
      >
        <Icon size="100" src={Icons.Terminal} />
      </IconButton>
    </Box>
  );
}

function MessagePinItem({
  eventId,
  pinned,
  updating,
  onTogglePin,
  onClose,
}: {
  eventId: string;
  pinned: boolean;
  updating: boolean;
  onTogglePin: (eventId: string, pinned: boolean) => Promise<boolean>;
  onClose?: () => void;
}) {
  const { t } = useTranslation();
  const [failed, setFailed] = useState(false);
  const handlePin = async () => {
    const saved = await onTogglePin(eventId, !pinned);
    setFailed(!saved);
    if (saved) onClose?.();
  };
  let label = pinned
    ? t('mindroomUi.messages.messageModerationActions.unpinMessage')
    : t('mindroomUi.messages.messageModerationActions.pinMessage');
  if (failed) label = t('threadActions.failed');
  return (
    <MenuEntry
      label={label}
      icon={failed ? Icons.Warning : Icons.Pin}
      critical={failed}
      disabled={updating}
      onSelect={() => void handlePin()}
    />
  );
}

type ActionState = { busy: boolean; error?: string; done?: string };

/** A message menu entry that acts on one event and closes the menu when it is done. */
type EventActionItemProps = {
  room: Room;
  mEvent: MatrixEvent;
  onClose?: () => void;
};

/** "Delete": redacts the message after a confirmation, with an optional reason. */
function MessageDeleteItem({
  room,
  mEvent,
  onClose,
  onDeleted,
  firstAttachmentName,
}: EventActionItemProps & { onDeleted: () => void; firstAttachmentName?: string | null }) {
  const mx = useMatrixClient();
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [state, setState] = useState<ActionState>({ busy: false });
  const eventId = mEvent.getId();
  if (!eventId) return null;
  const close = () => {
    setOpen(false);
    setState({ busy: false });
    onClose?.();
  };
  const handleDelete = async (reason: string) => {
    setState({ busy: true });
    try {
      await mx.redactEvent(room.roomId, eventId, undefined, reason ? { reason } : undefined);
      onDeleted();
    } catch {
      setState({
        busy: false,
        error: t(
          'mindroomUi.messages.messageModerationActions.failedToDeleteMessagePleaseTryAgain'
        ),
      });
    }
  };
  return (
    <>
      <MenuEntry
        label={t('mindroomUi.messages.messageModerationActions.delete')}
        icon={Icons.Delete}
        critical
        onSelect={() => setOpen(true)}
      />
      {open && (
        <MessageActionDialog
          title={
            firstAttachmentName === undefined
              ? t('mindroomUi.messages.messageModerationActions.deleteMessage')
              : t('mindroomUi.messages.messageModerationActions.deleteFirstAttachment')
          }
          description={
            firstAttachmentName === undefined
              ? t(
                  'mindroomUi.messages.messageModerationActions.thisActionIsIrreversibleAreYouSureThatYouWant'
                )
              : t('mindroomUi.messages.messageModerationActions.deleteFirstAttachmentDescription', {
                  filename: firstAttachmentName?.trim()
                    ? revealDirectionControls(firstAttachmentName)
                    : t('sharedUi.msgTypeRenderers.unnamedFile'),
                })
          }
          reasonLabel={`${t('mindroomUi.messages.messageModerationActions.reason')} ${t(
            'mindroomUi.messages.messageModerationActions.optional'
          )}`}
          confirmLabel={t('mindroomUi.messages.messageModerationActions.delete')}
          busyLabel={t('mindroomUi.messages.messageModerationActions.deleting')}
          busy={state.busy}
          error={state.error}
          onConfirm={(reason) => void handleDelete(reason)}
          onClose={close}
        />
      )}
    </>
  );
}

/** "Report Message": reports the message to the homeserver with a reason. */
function MessageReportItem({ room, mEvent, onClose }: EventActionItemProps) {
  const mx = useMatrixClient();
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [state, setState] = useState<ActionState>({ busy: false });
  const eventId = mEvent.getId();
  if (!eventId) return null;
  const close = () => {
    setOpen(false);
    setState({ busy: false });
    onClose?.();
  };
  const handleReport = async (reason: string) => {
    setState({ busy: true });
    try {
      await mx.reportEvent(room.roomId, eventId, -100, reason);
      setState({
        busy: false,
        done: t('mindroomUi.messages.messageModerationActions.messageHasBeenReportedToServer'),
      });
    } catch {
      setState({
        busy: false,
        error: t(
          'mindroomUi.messages.messageModerationActions.failedToReportMessagePleaseTryAgain'
        ),
      });
    }
  };
  return (
    <>
      <MenuEntry
        label={t('mindroomUi.messages.messageModerationActions.reportMessage')}
        icon={Icons.Warning}
        critical
        onSelect={() => setOpen(true)}
      />
      {open && (
        <MessageActionDialog
          title={t('mindroomUi.messages.messageModerationActions.reportMessage')}
          description={t(
            'mindroomUi.messages.messageModerationActions.reportThisMessageToServerWhichMayThenNotifyThe'
          )}
          reasonLabel={t('mindroomUi.messages.messageModerationActions.reason')}
          confirmLabel={t('mindroomUi.messages.messageModerationActions.report')}
          busyLabel={t('mindroomUi.messages.messageModerationActions.reporting')}
          busy={state.busy}
          error={state.error}
          done={state.done}
          onConfirm={(reason) => void handleReport(reason)}
          onClose={close}
        />
      )}
    </>
  );
}

/** The message, its content after edits, and the relations that decorate it. */
type MessageSubject = {
  room: Room;
  mEvent: MatrixEvent;
  /** Content after edits and long-text hydration, used by the controls. */
  resolvedMessageContent?: Record<string, unknown>;
  /** An agent reply's start and finish, which its header's time shows with its duration. */
  replyTiming?: ReplyTiming;
  relations?: Relations;
};

/**
 * What the viewer may do with the message; every flag defaults to off. `canSendReaction` is off
 * for stickers, which take no reactions.
 */
type MessageAbilities = Partial<Record<'canDelete' | 'canPinEvent' | 'canSendReaction', boolean>>;

/** How the row is drawn in the timeline. */
type MessageAppearance = {
  /** Continues the previous sender's group: no avatar or name header. */
  collapse: boolean;
  /** Historical notice or join line without author or bubble chrome in the room timeline. */
  historicalActivity?: HistoricalActivity;
  /** The surrounding shelf supplies the timeline layout. */
  embedded?: boolean;
  /** IDs of all group members, including the anchor. A group has no single-event controls. */
  groupedEventIds?: readonly string[];
  /** Events whose live status belongs under this row without changing its action target. */
  midTurnStatusEventIds?: readonly string[];
  /** The name of the grouped send's anchor attachment, or null when it has no name. */
  firstAttachmentName?: string | null;
  highlight: boolean;
  messageLayout?: MessageLayout;
  messageSpacing?: MessageSpacing;
  hideReadReceipts?: boolean;
  hideMidTurnChips?: boolean;
  hour24Clock?: boolean;
  dateFormatString?: string;
};

export type MessageProps = MessageSubject &
  MessageAbilities &
  MessageAppearance & {
    /** Shows the inline editor in place of the body. */
    editDraft?: MessageEditDraft;
    /** The caption's event and shown content for text actions; the caller draws its editor. */
    inlineCaption?: { event: MatrixEvent; content: Record<string, unknown> };
    onEditId?: (eventId: string) => void;
    onUserClick?: MouseEventHandler<HTMLButtonElement>;
    onUsernameClick?: MouseEventHandler<HTMLButtonElement>;
    /** Reply to this message, or start (or continue) its thread. */
    onReplyClick?: (eventId: string, startThread?: boolean) => void;
    /** Whether "Reply in Thread" is offered (false when already viewing inside a thread). */
    canReplyInThread?: boolean;
    /** A message shown in a thread it does not belong to (a fork's prefix): opens it in its own. */
    onOpenInOriginalThread?: () => void;
    /** The owning row identifies this message as a thread root even without SDK metadata. */
    sourceIsThreadRoot?: boolean;
    /** Starts a fork of the message's thread that holds the thread up to this message. */
    onForkClick?: (eventId: string) => void;
    /** Opens the target-room picker to fork the message's thread up to this message into another room. */
    onForkToRoomClick?: (eventId: string) => void;
    /** Rooms whose emoji packs the reaction pickers offer. */
    imagePackRooms?: Room[];
    onReactionToggle?: ReactionHandler;
    children?: ReactNode;
    /** The quoted message this one replies to, shown above the body. */
    reply?: ReactNode;
    /** The reaction chips, shown under the body. */
    reactions?: ReactNode;
    'data-message-id'?: string;
    onKeyDown?: KeyboardEventHandler<HTMLDivElement>;
    ref?: Ref<HTMLDivElement>;
  };

type MessageMenuProps = Pick<
  MessageProps,
  | 'room'
  | 'mEvent'
  | 'canDelete'
  | 'firstAttachmentName'
  | 'canPinEvent'
  | 'canSendReaction'
  | 'canReplyInThread'
  | 'hideReadReceipts'
  | 'relations'
  | 'onReplyClick'
  | 'onOpenInOriginalThread'
  | 'onForkClick'
  | 'onForkToRoomClick'
  | 'onReactionToggle'
> & {
  anchor: RectCords;
  shown: boolean;
  hideMenu: () => () => void;
  time?: ReactNode;
  content: Record<string, unknown>;
  copyOriginalContent: Record<string, unknown>;
  resolvedLongTextContent?: Record<string, unknown>;
  longTextSource?: LongTextSource;
  longTextLoading: boolean;
  toolRows: boolean;
  canEdit: boolean;
  imagePackRooms: Room[];
  onOpenAiRun?: () => void;
  onForward: () => void;
  onRemind: (route: MindroomTransport) => void;
  onAddReaction: () => void;
  onEdit: () => void;
  keepOpenerMounted: () => void;
  onClose: () => void;
};

/**
 * Message context menu. Mount its action checks only on request and its trap only with actions.
 */
function MessageMenu(props: MessageMenuProps) {
  const { room, mEvent, content, longTextSource, onClose: dismissMenu, anchor, shown } = props;
  const client = useMatrixClient();
  const { t } = useTranslation();
  const [developerTools] = useSetting(settingsAtom, 'developerTools');
  const pinning = useThreadPinning(room);
  const canReportBug = useCanReportMessageBug();
  const eventId = mEvent.getId() ?? '';
  const senderId = mEvent.getSender() ?? '';
  const confirmed = isConfirmedMatrixEventId(eventId);
  const onClose = () => {
    // A child dialog hid the menu. Keep its original opener for the overlay's focus return.
    if (!shown) props.keepOpenerMounted();
    dismissMenu();
  };
  const runAndClose = (action: () => void) => () => {
    action();
    onClose();
  };

  const hasForkActions = Boolean(
    props.onOpenInOriginalThread || (confirmed && (props.onForkClick || props.onForkToRoomClick))
  );
  const groups: Array<{ id: string; label?: string; items: ReactNode[] }> = [
    {
      id: 'reactions',
      items: [
        props.canSendReaction && confirmed && props.onReactionToggle && (
          <MessageQuickReactions
            key="quick-reactions"
            imagePackRooms={props.imagePackRooms}
            onReaction={(key, shortcode) => {
              props.onReactionToggle?.(key, shortcode);
              onClose();
            }}
            onAddReaction={props.onAddReaction}
          />
        ),
      ],
    },
    {
      id: 'primary',
      items: [
        confirmed && props.onReplyClick && (
          <MenuEntry
            key="reply"
            label={t('mindroomUi.messages.mindroomMessage.reply')}
            icon={Icons.ReplyArrow}
            directional
            onSelect={runAndClose(() => props.onReplyClick?.(eventId))}
          />
        ),
        confirmed && props.onReplyClick && props.canReplyInThread && (
          <MenuEntry
            key="reply-in-thread"
            label={t('mindroomUi.messages.mindroomMessage.replyInThread')}
            icon={Icons.ThreadPlus}
            onSelect={runAndClose(() => props.onReplyClick?.(eventId, true))}
          />
        ),
        props.canEdit && (
          <MenuEntry
            key="edit"
            label={t('mindroomUi.messages.mindroomMessage.editMessage')}
            icon={Icons.Pencil}
            onSelect={runAndClose(props.onEdit)}
          />
        ),
        confirmed && props.canPinEvent && pinning.canPin && (
          <MessagePinItem
            key="pin"
            eventId={eventId}
            pinned={pinning.pinnedEventIds.includes(eventId)}
            updating={pinning.updating}
            onTogglePin={pinning.setPinned}
            onClose={onClose}
          />
        ),
        confirmed && !mEvent.status && !mEvent.isRedacted() && (
          <MessageSaveItem
            key="save"
            reference={{
              room_id: room.roomId,
              event_id: eventId,
              thread_root_id: mEvent.threadRootId === eventId ? undefined : mEvent.threadRootId,
            }}
            onClose={onClose}
          />
        ),
        confirmed && !mEvent.status && !mEvent.isRedacted() && (
          <MessageRemindItem key="remind" roomId={room.roomId} onOpen={props.onRemind} />
        ),
        getForwardSource(room, mEvent) && (
          <MenuEntry
            key="forward"
            label={t('featureUi.forwardMessage.action')}
            icon={Icons.ArrowRight}
            directional
            aria-haspopup="dialog"
            onSelect={props.onForward}
          />
        ),
      ],
    },
    {
      id: 'copy',
      label: hasForkActions
        ? t('mindroomUi.messages.mindroomMessage.copyAndForkSection')
        : t('mindroomUi.messages.mindroomMessage.copySection'),
      items: [
        (longTextSource || isCopyTextMessageContent(content)) && (
          <MessageCopyTextItem
            key="copy-text"
            content={content}
            originalContent={props.copyOriginalContent}
            resolvedContent={props.resolvedLongTextContent}
            toolRows={props.toolRows}
            loading={props.longTextLoading}
            onClose={onClose}
          />
        ),
        confirmed && (
          <MessageCopyLinkItem key="copy-link" room={room} eventId={eventId} onClose={onClose} />
        ),
        props.onOpenInOriginalThread && (
          <MenuEntry
            key="open-in-original-thread"
            label={t('threadFork.openInOriginalThread')}
            icon={Icons.Thread}
            onSelect={runAndClose(props.onOpenInOriginalThread)}
          />
        ),
        confirmed && props.onForkClick && (
          <MenuEntry
            key="fork"
            label={t('threadFork.forkFromHere')}
            icon={ForkIcon}
            onSelect={runAndClose(() => props.onForkClick?.(eventId))}
          />
        ),
        confirmed && props.onForkToRoomClick && (
          <MenuEntry
            key="fork-to-room"
            label={t('threadFork.forkToRoom')}
            icon={ForkIcon}
            onSelect={runAndClose(() => props.onForkToRoomClick?.(eventId))}
          />
        ),
      ],
    },
    {
      id: 'details',
      label: t('threadActions.detailsSection'),
      items: [
        props.onOpenAiRun && <AiRunMenuItem key="ai-run" onOpen={props.onOpenAiRun} />,
        confirmed && props.relations && (
          <MessageAllReactionItem
            key="reactions"
            room={room}
            relations={props.relations}
            onClose={onClose}
          />
        ),
        !props.hideReadReceipts && confirmed && (
          <MessageReadReceiptItem
            key="read-receipts"
            room={room}
            eventId={eventId}
            onClose={onClose}
          />
        ),
        developerTools && longTextSource && (
          <DownloadOriginalMenuItem
            key="download-original"
            source={longTextSource}
            onClose={onClose}
          />
        ),
        developerTools && (
          <MessageSourceCodeItem key="view-source" room={room} mEvent={mEvent} onClose={onClose} />
        ),
        canReportBug && (
          <MessageBugReportItem key="bug-report" room={room} mEvent={mEvent} onClose={onClose} />
        ),
      ],
    },
    {
      id: 'critical',
      items: [
        confirmed && props.canDelete && (
          <MessageDeleteItem
            key="delete"
            room={room}
            mEvent={mEvent}
            onClose={onClose}
            onDeleted={dismissMenu}
            firstAttachmentName={props.firstAttachmentName}
          />
        ),
        confirmed && senderId !== client.getUserId() && (
          <MessageReportItem key="report" room={room} mEvent={mEvent} onClose={onClose} />
        ),
      ],
    },
  ]
    .map((group) => ({ ...group, items: group.items.filter(Boolean) }))
    .filter((group) => group.items.length > 0);

  const hasItems = groups.length > 0;
  useLayoutEffect(() => {
    if (!hasItems) dismissMenu();
  }, [hasItems, dismissMenu]);
  if (!hasItems) return null;

  const side = popOutSide(anchor);
  return (
    <PopOut
      anchor={anchor}
      position={side}
      align="End"
      offset={POP_OUT_OFFSET}
      content={
        <DialogOpenerContext value={props.hideMenu}>
          <FocusTrap
            active={shown}
            focusTrapOptions={{
              initialFocus: false,
              returnFocusOnDeactivate: false,
              clickOutsideDeactivates: () => {
                dismissMenu();
                return true;
              },
              escapeDeactivates: (event) => {
                if (event.target instanceof Element && event.target.closest('[role="menu"]')) {
                  props.keepOpenerMounted();
                }
                dismissMenu();
                return true;
              },
            }}
          >
            {/* The entries scroll inside the menu's rim, which stays put around them. */}
            <Menu
              style={{
                minWidth: `min(${toRem(220)}, calc(100vw - 1rem))`,
                maxWidth: 'calc(100vw - 1rem)',
                maxHeight: popOutMaxHeight(anchor, side),
                display: shown ? 'flex' : 'none',
                flexDirection: 'column',
              }}
            >
              {props.time}
              <div className={css.MessageMenuRows}>
                {groups.map((group, index) => (
                  <Fragment key={group.id}>
                    {index > 0 && <Line variant="Surface" size="300" />}
                    <MenuGroup label={group.label}>{group.items}</MenuGroup>
                  </Fragment>
                ))}
              </div>
            </Menu>
          </FocusTrap>
        </DialogOpenerContext>
      }
    />
  );
}

const getAnchor = (evt: MouseEvent<HTMLElement>): RectCords => {
  const target = evt.currentTarget.parentElement?.parentElement ?? evt.currentTarget;
  const rect = target.getBoundingClientRect();
  return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
};

const hasSelectedText = (): boolean => (document.getSelection()?.toString() ?? '') !== '';

// Links, fields and selected text keep the browser's own menu, to open a link or copy a selection.
// `readerSelected` says whether the reader selected text before the click (by default: whether
// any text is selected now).
const wantsBrowserMenu = (target: EventTarget, readerSelected = hasSelectedText()): boolean =>
  !!(target as Element).closest('a, input, textarea, [contenteditable="true"]') || readerSelected;

/**
 * The side of `anchor` a pop-out opens on: above it in the lower half of the window, where the
 * newest messages are. folds puts a pop-out that does not fit below its anchor beside it instead,
 * over the member list or past the window's edge.
 */
const popOutSide = (anchor: RectCords): 'Top' | 'Bottom' =>
  typeof window !== 'undefined' && anchor.y + anchor.height / 2 > window.innerHeight / 2
    ? 'Top'
    : 'Bottom';

/** The gap between a message's pop-out and its anchor. */
const POP_OUT_OFFSET = 4;

/**
 * The tallest a pop-out on `side` of `anchor` may be: the room between the anchor and the window's
 * edge, less the status bar or the home indicator a phone draws the page under, and a margin.
 * folds puts a pop-out that does not fit on its side beside the anchor, from where one taller than
 * the window, such as a phone's menu with the keyboard out, reaches under the status bar. Kept to
 * this height it fits on its side, and scrolls.
 */
const popOutMaxHeight = (anchor: RectCords, side: 'Top' | 'Bottom'): string => {
  const margin = config.space.S200;
  if (side === 'Top') {
    return `calc(${
      anchor.y - POP_OUT_OFFSET
    }px - var(--app-inset-top, env(safe-area-inset-top, 0px)) - ${margin})`;
  }
  const below = anchor.y + anchor.height + POP_OUT_OFFSET;
  return `calc(100dvh - ${below}px - env(safe-area-inset-bottom, 0px) - ${margin})`;
};

/**
 * What takes the focus for a press inside a message row: the row itself, which is focusable, or
 * one of its controls, such as a link, a reaction, the tool-call disclosure or a code block's
 * buttons. A press whose nearest match is the row is a press on the message itself.
 */
const ROW_FOCUSABLE =
  'a, button, input, textarea, select, summary, [role="button"], [contenteditable="true"], [tabindex]';
const isDirectPointer = (pointer?: string): boolean => pointer === 'touch' || pointer === 'pen';
const isReadingBody = (target: Element): boolean =>
  target.closest('[data-reading-body]') !== null &&
  !target.closest('audio[controls], video[controls]');

/** A zero-size anchor at one viewport point, so a pop-out opens next to the pointer. */
const pointRect = (left: number, top: number): RectCords => ({
  x: left,
  y: top,
  width: 0,
  height: 0,
});

/** One message in the timeline: avatar, sender, body, hover toolbar and context menu. */
export function Message({
  ref,
  room,
  mEvent,
  collapse,
  historicalActivity,
  embedded,
  groupedEventIds,
  midTurnStatusEventIds,
  firstAttachmentName,
  highlight,
  // Editing and what the viewer may do with the message.
  editDraft: draft,
  inlineCaption,
  onEditId,
  canDelete = false,
  canSendReaction = false,
  canPinEvent = false,
  imagePackRooms = [],
  relations,
  // Presentation.
  messageLayout = MessageLayout.Modern,
  messageSpacing = '400',
  hideReadReceipts = false,
  hideMidTurnChips,
  hour24Clock = false,
  dateFormatString,
  reply,
  reactions,
  // Clicks on the avatar and the name.
  onUserClick,
  onUsernameClick,
  // Replying and reacting.
  onReplyClick,
  canReplyInThread = true,
  onOpenInOriginalThread,
  sourceIsThreadRoot,
  onForkClick,
  onForkToRoomClick,
  onReactionToggle,
  resolvedMessageContent,
  replyTiming,
  children,
  onKeyDown,
  ...props
}: MessageProps) {
  const client = useMatrixClient();
  const { t } = useTranslation();
  const grouped = Boolean(groupedEventIds?.length);
  const historicalJoin =
    typeof historicalActivity === 'object' ? historicalActivity.sentence : undefined;
  const chromeless = Boolean(embedded || historicalActivity);
  const reading = usePhoneReadingLayout(messageLayout) && !chromeless;
  // A tap starts with its fallback menu anchor, then holds the fitted identity width.
  const [phoneTap, setPhoneTap] = useState<RectCords | number>();
  const readingToolbar = reading && !draft && !grouped && !!phoneTap;
  // Anchors of the context menu and of the emoji board while they are open.
  const [menuAnchor, setMenuAnchor] = useState<RectCords>();
  const menuOpener = useRef<{
    element: HTMLElement;
    fromTap: boolean;
    retainForReaction?: boolean;
    keyboardReaction?: boolean;
  }>(undefined);
  const openMenu = useCallback((at: RectCords, element: HTMLElement, fromTap = false) => {
    menuOpener.current = { element, fromTap };
    setMenuAnchor(at);
  }, []);
  const [forwardOpen, setForwardOpen] = useState(false);
  const [remindOpen, setRemindOpen] = useState<MindroomTransport>();
  const [emojiAnchor, setEmojiAnchor] = useState<RectCords>();
  useRowInteraction(Boolean((!draft && menuAnchor) || emojiAnchor || forwardOpen || remindOpen));
  // The menu's entries keep the dialogs they open: the menu hides while one is open rather than
  // stay open behind it, and the entry closes the menu with its dialog.
  const [menuDialogs, setMenuDialogs] = useState(0);
  const hideMenu = useCallback(() => {
    setMenuDialogs((count) => count + 1);
    return () => setMenuDialogs((count) => count - 1);
  }, []);
  const menuShown = menuDialogs === 0;
  // The hover toolbar shows while the pointer or the focus is inside the row. A mouse click
  // also focuses the row, but that focus does not keep the toolbar once the pointer leaves;
  // a tap does, since touch screens have no hover, and the next tap on the message hides it
  // again: a tap on the message toggles its toolbar. Where the pointer cannot hover, the row
  // takes no hover at all: WebKit hovers the row that lands under the finger after a tap with
  // its emulated mouse, and never ends that hover, so the toolbar stayed there.
  const [pointerInside, setPointerInside] = useState(false);
  const [focusInside, setFocusInside] = useState(false);
  const [inlineCanvasCount, setInlineCanvasCount] = useState(0);
  const hasInlineCanvas = inlineCanvasCount > 0;
  const { hoverProps } = useHover({
    onHoverChange: (hovered: boolean) => setPointerInside(hovered && canHover()),
  });
  const { focusWithinProps } = useFocusWithin({
    onFocusWithinChange: (inside: boolean) => {
      if (!inside) {
        setFocusInside(false);
        setPhoneTap(undefined);
      }
    },
  });
  // The pointer and where it pressed, until the press gives focus, clicks or is cancelled.
  const pressedPointer = useRef<{ pointerType: string; onControl: boolean }>(undefined);
  const returningTapFocus = useRef(false);
  const tapReturnTarget = (element: HTMLElement) => {
    // The focus trap uses the returned target synchronously, if it restores focus at all.
    returningTapFocus.current = true;
    queueMicrotask(() => {
      returningTapFocus.current = false;
    });
    return element;
  };
  const toolbarRef = useRef<HTMLDivElement>(null);
  // Whether text was selected when a press that opens a context menu (a right click, or a
  // Control click on macOS) went down, until its contextmenu event. Safari selects the word
  // under the pointer between the two; that word is the click's, not the reader's selection.
  const selectedAtMenuPress = useRef<boolean>(undefined);
  // The existing click either toggles a focus toolbar or answers a plain reading body tap.
  const tapIntent = useRef<true | { x: number; y: number; time: number }>(undefined);
  const noteRowPointer = (evt: PointerEvent<HTMLDivElement>) => {
    // The row's portaled dialogs do not press or focus the row itself.
    if (!evt.currentTarget.contains(evt.target as Node)) return;
    const pressTarget =
      evt.target instanceof Element ? evt.target : (evt.target as Node).parentElement;
    const onControl =
      !!pressTarget &&
      !toolbarRef.current?.contains(pressTarget) &&
      pressTarget.closest(ROW_FOCUSABLE) !== evt.currentTarget;
    pressedPointer.current = { pointerType: evt.pointerType, onControl };
    if (grouped) return;
    // A press that starts on selected text ends that selection: the browser clears it before the
    // click, so the click can no longer tell.
    tapIntent.current = undefined;
    if (!draft && evt.pointerType !== 'mouse' && !hasSelectedText()) {
      if (reading && isDirectPointer(evt.pointerType)) {
        if (
          evt.isPrimary &&
          evt.button === 0 &&
          !onControl &&
          pressTarget &&
          isReadingBody(pressTarget)
        ) {
          tapIntent.current = { x: evt.clientX, y: evt.clientY, time: evt.timeStamp };
        }
      } else if (!hasInlineCanvas && focusInside) {
        tapIntent.current = true;
      }
    }
    const opensMenu = evt.button === 2 || (evt.button === 0 && evt.ctrlKey);
    selectedAtMenuPress.current = opensMenu ? hasSelectedText() : undefined;
  };
  // The kind of pointer that last pressed on the header's time: a touch there unfolds the time,
  // other pointers open Reply stats. A touchscreen laptop's primary pointer hovers too.
  const timePointer = useRef<string>(undefined);
  // Focus from the keyboard, or from a tap on the message itself, shows the toolbar. A tap on
  // a nested control, such as a streaming reply's Stop, should not open it. A tap on one of the
  // toolbar's own buttons keeps it: Chromium focuses the button on the tap's mousedown, and a
  // toolbar hidden then is gone before the click, so Reply did nothing.
  const noteRowFocus = (evt: FocusEvent<HTMLDivElement>) => {
    const row = evt.currentTarget;
    if (!row.contains(evt.target)) return;
    const { pointerType: pointer, onControl: fromControl } = pressedPointer.current ?? {};
    pressedPointer.current = undefined;
    if (returningTapFocus.current) {
      setFocusInside(false);
      return;
    }
    // A nested control tap can move focus from Reply back to the row on WebKit. Keep a toolbar
    // that focus was already showing in this row, without opening one that was closed.
    const keepOpen = focusInside && row.contains(evt.relatedTarget);
    if (reading && !grouped && isDirectPointer(pointer)) {
      // Touch focus precedes click. Do not briefly show the floating toolbar.
      setFocusInside(keepOpen);
      return;
    }
    const onToolbar = !!toolbarRef.current?.contains(evt.target);
    const tapped = onToolbar || (evt.target === row && (!fromControl || keepOpen));
    // In the phone reading layout, returning focus to a nested control should not open a toolbar,
    // and returning to the reading toolbar should not leave a floating one behind.
    // Pressing an action on an open keyboard pill must not move it before the click.
    const show =
      !readingToolbar &&
      ((reading && onToolbar && keepOpen) ||
        isKeyboardFocus(evt.target) ||
        (pointer === undefined
          ? !reading || keepOpen || onToolbar
          : pointer !== 'mouse' && tapped && !hasInlineCanvas));
    setFocusInside(show);
    if (
      pointer !== undefined &&
      pointer !== 'mouse' &&
      fromControl &&
      evt.target === row &&
      !show
    ) {
      // WebKit touch/pen presses can focus the row for a nested control. Wait a task so focus
      // has bubbled to useFocusWithin before blurring, and the next tap can focus the row again.
      window.setTimeout(() => {
        if (document.activeElement === row) row.blur();
      }, 0);
    }
  };
  const clearRowPress = () => {
    pressedPointer.current = undefined;
  };
  // A tap on the message itself hides the toolbar its focus showed: the row keeps the focus, so
  // the tap gives no focus event, and iOS WebKit does not blur the row for a tap on its text.
  // The row lets go of the focus, so the next tap focuses it and shows the toolbar again. A tap
  // on one of the row's controls, on the toolbar or inside the row's pop-outs, which React
  // passes up through their portals, keeps it, as do the tap that ends a text selection and a
  // menu or an emoji board left open.
  const handleRowTap = (evt: MouseEvent<HTMLDivElement>) => {
    const intent = tapIntent.current;
    tapIntent.current = undefined;
    const row = evt.currentTarget;
    const target = evt.target as Element;
    if (
      !intent ||
      menuAnchor ||
      emojiAnchor ||
      hasSelectedText() ||
      !row.contains(target) ||
      toolbarRef.current?.contains(target) ||
      target.closest(ROW_FOCUSABLE) !== row
    )
      return;
    if (intent !== true) {
      if (
        !reading ||
        draft ||
        evt.defaultPrevented ||
        !evt.detail ||
        !isReadingBody(target) ||
        evt.timeStamp - intent.time >= LONG_PRESS_MS ||
        Math.hypot(evt.clientX - intent.x, evt.clientY - intent.y) > LONG_PRESS_SLOP
      )
        return;
      setPointerInside(false);
      if (!phoneTap) {
        setFocusInside(false);
        setPhoneTap(pointRect(evt.clientX, evt.clientY));
        return;
      }
      setPhoneTap(undefined);
    }
    setFocusInside(false);
    const focused = document.activeElement;
    if (focused instanceof HTMLElement && row.contains(focused)) focused.blur();
  };
  const rowActive =
    !draft &&
    (pointerInside ||
      focusInside ||
      (!(reading && menuOpener.current?.fromTap) &&
        (!!menuAnchor || !!emojiAnchor || forwardOpen || !!remindOpen)));
  const useAuthentication = useMediaAuthentication();
  const baseRef = useRef<HTMLDivElement | null>(null);
  const setBaseRef = useCallback(
    (node: HTMLDivElement | null) => {
      baseRef.current = node;
      if (typeof ref === 'function') ref(node);
      else if (ref) ref.current = node;
    },
    [ref]
  );

  const floatingToolbar = !readingToolbar && !grouped && rowActive && !hasInlineCanvas;
  const identityWidth =
    readingToolbar && !hasInlineCanvas && typeof phoneTap === 'number' ? phoneTap : undefined;
  const fitReadingToolbar = useCallback(
    (width?: number) => {
      setPhoneTap(width);
      if (width === undefined && typeof phoneTap === 'object' && baseRef.current) {
        openMenu(phoneTap, baseRef.current, true);
      }
    },
    [phoneTap, openMenu]
  );
  useReadingToolbarFit(baseRef, toolbarRef, readingToolbar ? fitReadingToolbar : undefined);
  const clearance = useToolbarClearance(
    baseRef,
    toolbarRef,
    floatingToolbar,
    reading && focusInside
  );

  const eventId = mEvent.getId() ?? '';
  const senderId = mEvent.getSender() ?? '';
  const confirmed = isConfirmedMatrixEventId(eventId);
  const trustVersion = useAgentTrustVersion(room.roomId);
  const textEvent = inlineCaption?.event ?? mEvent;
  const content = useMemo(() => {
    void trustVersion;
    return (
      inlineCaption?.content ??
      resolvedMessageContent ??
      textEvent.getContent<Record<string, unknown>>()
    );
  }, [inlineCaption?.content, resolvedMessageContent, textEvent, trustVersion]);
  // An agent reply's run details, and for a long reply the file with its whole text, which
  // loads while the menu is open (never on mere hover) so that Copy Text copies all of it.
  const {
    aiRunInfo: runInfo,
    longTextSource,
    resolvedLongTextContent,
    longTextLoading,
  } = useMessageControls(content, !!menuAnchor, textEvent);
  const aiRunInfo = grouped ? undefined : runInfo;
  const canCopyText = !!longTextSource || isCopyTextMessageContent(content);
  // As the message is drawn (RenderMessageContent): only an agent's markers are rows.
  const toolRows = isTrustedMindroomAgent(senderId, client.getUserId(), room);
  const midTurnEventIds =
    !toolRows && !draft && !onOpenInOriginalThread && !hideMidTurnChips && !mEvent.isRedacted()
      ? (midTurnStatusEventIds ?? groupedEventIds ?? [eventId]).filter(isConfirmedMatrixEventId)
      : [];
  const canEdit = !!onEditId && confirmed && canEditMessageEvent(client, textEvent);
  const startEdit = () => onEditId?.(textEvent.getId() ?? eventId);
  const dismissMenu = useCallback(() => setMenuAnchor(undefined), []);
  const keepMenuOpenerMounted = () => {
    const opener = menuOpener.current;
    if (opener && !opener.fromTap && toolbarRef.current?.contains(opener.element)) {
      setFocusInside(true);
    }
  };
  const restoreMenuOpener = () => {
    const opener = menuOpener.current;
    setFocusInside(!opener?.fromTap);
    // Return focus after the dialog unmounts, before the overlay observer's fallback.
    window.setTimeout(() => {
      const target = opener?.element.isConnected ? opener.element : baseRef.current;
      if (target)
        (opener?.fromTap ? tapReturnTarget(target) : target).focus({ preventScroll: true });
    }, 0);
  };
  const selectReaction: ReactionHandler = (key, shortcode, recordUsage) => {
    onReactionToggle?.(key, shortcode, recordUsage);
    // Keep the toolbar mounted for the board's own focus return, only after a keyboard pick.
    if (menuOpener.current?.keyboardReaction) setFocusInside(true);
    setEmojiAnchor(undefined);
  };
  const emojiSide = emojiAnchor ? popOutSide(emojiAnchor) : 'Bottom';
  // A right click opens the message's menu where the pointer is. A menu key has no press before
  // it, so text selected then is the reader's. Right clicks inside the row's own pop-outs and
  // the dialogs their entries open, which React passes up through their portals, are not the
  // row's: they keep the browser's menu.
  const openMenuAtPointer = (evt: MouseEvent<HTMLDivElement>) => {
    const selectedBefore = selectedAtMenuPress.current ?? true;
    selectedAtMenuPress.current = undefined;
    if (
      draft ||
      !evt.currentTarget.contains(evt.target as Node) ||
      wantsBrowserMenu(evt.target, selectedBefore && hasSelectedText())
    )
      return;
    evt.preventDefault();
    // The word the click selected would stay highlighted under the menu.
    if (hasSelectedText()) document.getSelection()?.removeAllRanges();
    const native = evt.nativeEvent;
    const pointer =
      native && 'pointerType' in native && typeof native.pointerType === 'string'
        ? native.pointerType
        : undefined;
    openMenu(
      pointRect(evt.clientX, evt.clientY),
      evt.currentTarget,
      reading && (pointer === 'mouse' ? false : !canHover() || isDirectPointer(pointer))
    );
  };
  // Handle the menu shortcuts directly: Chromium on macOS does not emit contextmenu for Shift+F10.
  const openMenuFromKey: KeyboardEventHandler<HTMLDivElement> = (evt) => {
    if (
      evt.defaultPrevented ||
      draft ||
      evt.target !== evt.currentTarget ||
      !(evt.key === 'ContextMenu' || (evt.shiftKey && evt.key === 'F10')) ||
      wantsBrowserMenu(evt.target, hasSelectedText())
    ) {
      onKeyDown?.(evt);
      return;
    }
    evt.preventDefault();
    evt.stopPropagation();
    document.getSelection()?.removeAllRanges();
    const row = evt.currentTarget;
    const rect = row.getBoundingClientRect();
    const end = getComputedStyle(row).direction === 'rtl' ? rect.left : rect.right;
    const top = Math.min(window.innerHeight, Math.max(0, rect.top));
    const bottom = Math.min(window.innerHeight, Math.max(0, rect.bottom));
    openMenu(pointRect(Math.min(window.innerWidth, Math.max(0, end)), (top + bottom) / 2), row);
  };
  // A long press opens it where the finger rests, on touch screens whose browser fires no
  // contextmenu for one (iOS Safari). Touches inside the row's own pop-outs, which React passes
  // up through their portals, are not the row's. Reaction chips and photos handle their own holds. A long
  // press on text belongs to the platform, which selects the word and shows handles and Copy.
  // A tap shows the toolbar, whose More Options opens the menu too. Text selected before does
  // not hold a press off the text back; the menu clears it when it opens.
  const longPress = useLongPress(
    (x, y) => {
      if (baseRef.current) openMenu(pointRect(x, y), baseRef.current, reading);
    },
    (evt) =>
      !draft &&
      evt.currentTarget.contains(evt.target as Node) &&
      !(evt.target as Element).closest('[data-reaction-chip], [data-photo-preview]') &&
      !wantsBrowserMenu(evt.target, false),
    (target, x, y, element) =>
      !draft &&
      element.contains(target as Node) &&
      !selectableTextNear(target, x, y, LONG_PRESS_SLOP)
  );

  const senderDisplayName =
    getMemberDisplayName(room, senderId) ?? getMxIdLocalPart(senderId) ?? senderId;
  const nameTone = getSenderNameTone(room, senderId);
  const avatarMxc = getMemberAvatarMxc(room, senderId);
  // The spec's 96 px crop: sharp at twice the 36 px avatar, and the thumbnail other lists share.
  const avatarUrl = avatarMxc
    ? (mxcUrlToHttp(client, avatarMxc, useAuthentication, 96, 96, 'crop') ?? undefined)
    : undefined;

  const modelBadge =
    aiRunInfo && getAiRunCompactModelLabel(aiRunInfo) ? (
      <ModelBadge info={aiRunInfo} inline={reading} />
    ) : undefined;
  const avatarFallback = () => <Icon filled size="200" src={Icons.User} />;
  const renderAvatar = () => {
    const avatar = (
      <Avatar size="300" data-user-id={senderId} onClick={onUserClick}>
        <UserAvatar
          alt={senderDisplayName}
          renderFallback={avatarFallback}
          src={avatarUrl}
          userId={senderId}
        />
      </Avatar>
    );
    if (!aiRunInfo) return <AvatarBase>{avatar}</AvatarBase>;
    return (
      <AvatarBase>
        <div className={css.MessageAvatarWithModel}>
          <AvatarModelMark info={aiRunInfo}>{avatar}</AvatarModelMark>
          {!reading && modelBadge}
        </div>
      </AvatarBase>
    );
  };

  const compactLayout = messageLayout === MessageLayout.Compact;
  const renderBody = (controls?: AiRunControlsRenderProps) => {
    const openAiRun = (fromTap = false) => {
      dismissMenu();
      if (fromTap) setPhoneTap(undefined);
      controls?.openDetails(() => {
        const row = baseRef.current;
        return row && fromTap ? tapReturnTarget(row) : (row ?? false);
      });
    };
    const sender = (
      <Username
        as="button"
        data-find-searchable="sender"
        data-user-id={senderId}
        tone={nameTone}
        onClick={onUsernameClick}
      >
        <Text as="span" size="T400" truncate>
          <UsernameBold>{senderDisplayName}</UsernameBold>
        </Text>
      </Username>
    );
    const renderHeader = () => (
      <Box
        className={classNames(css.SenderLine, reading && css.ReadingSenderLine)}
        data-message-sender-line=""
        style={
          identityWidth === undefined
            ? undefined
            : ({ '--reading-identity-width': `${identityWidth}px` } as CSSProperties)
        }
        gap="200"
        justifyContent="Start"
        alignItems="Center"
      >
        {reading && modelBadge ? (
          <div className={css.ReadingIdentity}>
            {sender}
            {modelBadge}
          </div>
        ) : (
          sender
        )}
        <Box
          className={classNames(controls && aiRunDetailsTarget, reading && css.ReadingTime)}
          shrink="No"
          alignItems="Center"
        >
          <Time
            ts={mEvent.getTs()}
            className={identityWidth === undefined ? undefined : css.ReadingTimeHidden}
            compact={compactLayout}
            stacked={reading}
            timing={replyTiming}
            hour24Clock={hour24Clock}
            dateFormatString={dateFormatString}
            // With a hovering pointer the time opens Reply stats. A tap keeps unfolding it.
            onPointerDown={(evt: PointerEvent<HTMLTimeElement>) => {
              timePointer.current = evt.pointerType;
            }}
            onClick={
              controls &&
              ((evt: MouseEvent<HTMLTimeElement>) => {
                if (!canHover() || timePointer.current === 'touch') return;
                evt.preventDefault();
                openAiRun();
              })
            }
          />
          {!grouped && confirmed && <SavedIndicator eventId={eventId} />}
        </Box>
        {readingToolbar && !hasInlineCanvas && options}
      </Box>
    );
    // Provenance belongs to the original event. A replacement may change the body, not the link.
    const rawForwardSource: unknown = mEvent.getOriginalContent()[FORWARD_SOURCE_KEY];
    const forwardSource =
      rawForwardSource !== undefined &&
      mEvent.getType() === 'm.room.message' &&
      !mEvent.isRedacted()
        ? readForwardSourceRef(rawForwardSource)
        : undefined;
    // The quoted reply, then the editor or the content, then the reaction chips.
    const body = (
      <>
        {reply}
        {forwardSource && !historicalActivity && <ForwardSourceLabel source={forwardSource} />}
        {draft && !inlineCaption ? (
          <MessageEditor room={room} mEvent={mEvent} draft={draft} />
        ) : historicalJoin ? (
          <StateLine icon={MEMBER_JOIN_ICON}>
            <span
              data-find-searchable="body"
              style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}
            >
              {historicalJoin[0]}
              <b>
                <bdi>{historicalJoin[1]}</bdi>
              </b>
              {historicalJoin[2]}
            </span>
          </StateLine>
        ) : typeof historicalActivity === 'string' && historicalActivity ? (
          <Text as="div" size="T300" className={css.HistoricalActivity} data-historical-activity="">
            <span title={revealDirectionControls(senderId)}>
              {t('mindroomUi.messages.historicalActivity')} ·{' '}
            </span>
            <bdi data-find-searchable="body">{historicalActivity}</bdi>
          </Text>
        ) : (
          children
        )}
        {midTurnEventIds.length > 0 && (
          <MidTurnLiveChip mx={client} roomId={room.roomId} eventIds={midTurnEventIds} />
        )}
        {reactions}
      </>
    );
    // Follow-ups have no header unless the timing identifies a separate agent run.
    const showHeader = !historicalActivity && (!collapse || !!aiRunInfo || !!replyTiming);
    const menuPopOut = !draft && menuAnchor && (
      <MessageMenu
        anchor={menuAnchor}
        shown={menuShown}
        hideMenu={hideMenu}
        time={
          reading &&
          (!showHeader || !today(mEvent.getTs())) && (
            <Time
              ts={mEvent.getTs()}
              hour24Clock={hour24Clock}
              dateFormatString={dateFormatString}
              className={css.MessageMenuTime}
            />
          )
        }
        room={room}
        mEvent={mEvent}
        content={content}
        copyOriginalContent={textEvent.getContent()}
        resolvedLongTextContent={resolvedLongTextContent}
        longTextSource={longTextSource}
        longTextLoading={longTextLoading}
        toolRows={toolRows}
        canSendReaction={canSendReaction}
        canReplyInThread={canReplyInThread}
        canEdit={canEdit}
        canPinEvent={canPinEvent}
        canDelete={canDelete}
        firstAttachmentName={firstAttachmentName}
        hideReadReceipts={hideReadReceipts}
        imagePackRooms={imagePackRooms}
        relations={relations}
        onOpenAiRun={controls && (() => openAiRun(menuOpener.current?.fromTap))}
        onForward={() => {
          dismissMenu();
          setForwardOpen(true);
        }}
        onRemind={(route) => {
          dismissMenu();
          setRemindOpen(route);
        }}
        onReactionToggle={onReactionToggle}
        onAddReaction={() => {
          setEmojiAnchor(menuAnchor);
          dismissMenu();
        }}
        onReplyClick={onReplyClick}
        onEdit={startEdit}
        onOpenInOriginalThread={onOpenInOriginalThread}
        onForkClick={onForkClick}
        onForkToRoomClick={onForkToRoomClick}
        keepOpenerMounted={keepMenuOpenerMounted}
        onClose={dismissMenu}
      />
    );
    const emojiBoard = emojiAnchor && onReactionToggle && (
      <PopOut
        anchor={emojiAnchor}
        position={emojiSide}
        align="End"
        offset={POP_OUT_OFFSET}
        onClickCapture={(evt) => {
          const opener = menuOpener.current;
          if (!opener?.retainForReaction || !(evt.target instanceof Element)) return;
          const button = evt.target.closest(
            'button:is([data-emoji-type], [data-text-reaction], [type="submit"])'
          );
          // Enter in the shortcode field clicks Add before the upload can disable it.
          if (button && evt.currentTarget.contains(button)) {
            opener.keyboardReaction = evt.detail === 0;
          }
        }}
        content={
          <EmojiBoard
            imagePackRooms={imagePackRooms}
            maxHeight={popOutMaxHeight(emojiAnchor, emojiSide)}
            requestClose={() => setEmojiAnchor(undefined)}
            returnFocusOnDeactivate
            recordUsage={false}
            onEmojiSelect={selectReaction}
            onCustomEmojiSelect={selectReaction}
            onTextReaction={(text) => selectReaction(text, undefined, false)}
          />
        }
      />
    );
    const obstructedToolbar = !readingToolbar && clearance?.placement === 'obstructed';
    const toolbarAnchorClass =
      reading || chromeless || messageLayout !== MessageLayout.Modern
        ? css.MessageOptionsBaseAbove
        : !showHeader && css.MessageOptionsBaseCollapsed;
    const options = (
      <div
        ref={toolbarRef}
        data-find-ignore="true"
        className={classNames(
          css.MessageOptionsBase,
          readingToolbar ? css.ReadingToolbar : toolbarAnchorClass,
          obstructedToolbar && css.ObstructedMessageOptions
        )}
        style={
          readingToolbar
            ? { visibility: identityWidth === undefined ? 'hidden' : undefined }
            : {
                insetBlockStart: clearance?.offset,
                visibility: obstructedToolbar && !focusInside ? 'hidden' : undefined,
                insetInlineStart: clearance?.placement === 'start' ? config.space.S400 : undefined,
                insetInlineEnd: clearance?.placement === 'start' ? 'auto' : undefined,
              }
        }
      >
        <Menu
          role="none"
          variant="SurfaceVariant"
          className={css.MessageOptionsBar}
          data-message-toolbar=""
        >
          <Box className={css.MessageOptionsRow}>
            {chromeless && (
              <>
                <Time
                  ts={mEvent.getTs()}
                  compact
                  hour24Clock={hour24Clock}
                  dateFormatString={dateFormatString}
                  className={css.MessageToolbarTime}
                />
                <span aria-hidden="true" className={css.MessageToolbarSeparator} />
              </>
            )}
            {canSendReaction &&
              confirmed &&
              onReactionToggle &&
              floatingToolbar &&
              canHover() &&
              !isCoarsePointer() && (
                <MessageToolbarQuickReactions
                  rowRef={baseRef}
                  imagePackRooms={imagePackRooms}
                  relations={relations}
                  onReaction={onReactionToggle}
                  trailingSeparator
                />
              )}
            {canSendReaction && confirmed && onReactionToggle && (
              <ToolbarAction
                label={t('mindroomUi.messages.mindroomMessage.addReaction')}
                icon={Icons.SmilePlus}
                pressed={!!emojiAnchor}
                onClick={(evt: MouseEvent<HTMLButtonElement>) => {
                  menuOpener.current = {
                    element: evt.currentTarget,
                    fromTap: readingToolbar,
                    retainForReaction:
                      !readingToolbar && evt.currentTarget === document.activeElement,
                  };
                  setEmojiAnchor(getAnchor(evt));
                }}
              />
            )}
            {canCopyText && (
              <MessageToolbarCopyButton
                content={content}
                originalContent={textEvent.getContent<Record<string, unknown>>()}
                longTextSource={longTextSource}
                toolRows={toolRows}
              />
            )}
            {confirmed && onReplyClick && (
              <ToolbarAction
                label={t('mindroomUi.messages.mindroomMessage.reply')}
                icon={Icons.ReplyArrow}
                directional
                iconClassName={css.MessageOptionsReplyIcon}
                onClick={() => onReplyClick(eventId)}
              />
            )}
            {confirmed && onReplyClick && canReplyInThread && (
              <ToolbarAction
                label={t('mindroomUi.messages.mindroomMessage.replyInThread')}
                icon={Icons.ThreadPlus}
                onClick={() => onReplyClick(eventId, true)}
              />
            )}
            {canEdit && (
              <ToolbarAction
                label={t('mindroomUi.messages.mindroomMessage.editMessage')}
                icon={Icons.Pencil}
                onClick={startEdit}
              />
            )}
            {controls && (
              <ToolbarAction
                label={t('mindroomUi.messages.mindroomMessageControls.replyDetails')}
                icon={RunStatsIcon}
                expanded={controls.open}
                hasPopup="dialog"
                buttonClassName={css.MessageToolbarRunStatsButton}
                onClick={() => openAiRun(readingToolbar)}
              />
            )}
            <ToolbarAction
              label={t('mindroomUi.messages.mindroomMessage.moreOptions')}
              icon={Icons.VerticalDots}
              pressed={!!menuAnchor}
              onClick={(evt: MouseEvent<HTMLButtonElement>) =>
                openMenu(getAnchor(evt), evt.currentTarget, readingToolbar)
              }
            />
          </Box>
        </Menu>
      </div>
    );

    const collapsedTime =
      !showHeader && rowActive && (!reading || grouped) ? (
        <div
          className={css.CollapsedTime}
          style={reading ? { justifyContent: 'start' } : undefined}
        >
          <Time
            ts={mEvent.getTs()}
            compact
            hour24Clock={hour24Clock}
            dateFormatString={dateFormatString}
          />
        </div>
      ) : undefined;
    const layout = chromeless ? (
      body
    ) : messageLayout === MessageLayout.Compact ? (
      <CompactLayout before={renderHeader()}>{body}</CompactLayout>
    ) : messageLayout === MessageLayout.Bubble ? (
      <BubbleLayout
        before={renderAvatar()}
        header={showHeader && renderHeader()}
        own={senderId === client.getUserId()}
      >
        {body}
      </BubbleLayout>
    ) : (
      <ModernLayout
        reading={reading}
        before={showHeader ? renderAvatar() : !reading && collapsedTime}
        header={showHeader && renderHeader()}
      >
        {body}
        {reading && collapsedTime}
      </ModernLayout>
    );

    return (
      <MessageBase
        ref={setBaseRef}
        data-message-reading-row=""
        tabIndex={0}
        highlight={highlight}
        className={css.MessageBase}
        collapse={!historicalJoin && !showHeader}
        embedded={embedded}
        space={messageSpacing}
        selected={!!menuAnchor || !!draft}
        onContextMenu={grouped ? undefined : openMenuAtPointer}
        onKeyDown={grouped ? onKeyDown : openMenuFromKey}
        {...(!grouped && longPress)}
        onPointerDownCapture={noteRowPointer}
        onPointerCancelCapture={() => {
          tapIntent.current = undefined;
          clearRowPress();
        }}
        onFocusCapture={noteRowFocus}
        onClickCapture={clearRowPress}
        onClick={grouped ? undefined : handleRowTap}
        {...hoverProps}
        {...focusWithinProps}
        {...props}
      >
        {floatingToolbar && options}
        {menuPopOut}
        {emojiBoard}
        {forwardOpen && (
          <ForwardMessageDialog
            room={room}
            event={mEvent}
            sourceIsThreadRoot={sourceIsThreadRoot}
            opener={menuOpener.current?.element}
            onClose={() => {
              setForwardOpen(false);
              restoreMenuOpener();
            }}
          />
        )}
        {remindOpen && (
          <RemindMeDialog
            mode="create"
            route={remindOpen}
            reference={{
              room_id: room.roomId,
              event_id: eventId,
              thread_root_id: mEvent.threadRootId === eventId ? undefined : mEvent.threadRootId,
            }}
            opener={menuOpener.current?.element}
            onClose={() => {
              setRemindOpen(undefined);
              restoreMenuOpener();
            }}
          />
        )}
        {!grouped && confirmed && (chromeless || (!showHeader && !compactLayout)) && (
          <SavedIndicator eventId={eventId} floating />
        )}
        <MessageInlineCanvasContext value={setInlineCanvasCount}>
          {layout}
        </MessageInlineCanvasContext>
      </MessageBase>
    );
  };

  if (grouped) return renderBody();

  // An agent reply owns its Reply stats dialog, which its header and menu open. Every message
  // renders through the controls, so a streaming reply whose run details arrive with a later
  // edit keeps its row and the state inside it, such as an open tool-call list.
  return (
    <AiRunControls info={aiRunInfo} content={content} eventId={eventId}>
      {renderBody}
    </AiRunControls>
  );
}

/** A state or membership row shares its identity, highlight and slots with a message. */
export type EventProps = Pick<
  MessageProps,
  'room' | 'mEvent' | 'highlight' | 'children' | 'data-message-id' | 'ref'
> & {
  messageSpacing: MessageSpacing;
};

const ROOM_STATE_ICONS: Record<string, IconSrc> = {
  'm.room.name': Icons.Hash,
  'm.room.topic': Icons.Text,
  'm.room.avatar': Icons.Photo,
};

/**
 * A state row's icon and line, the icon in the column the membership rows keep theirs. A line
 * with a `title` (a new name or topic) stays on one line, its quoted value cut with an ellipsis,
 * and shows the whole value on hover.
 */
function StateLine({
  icon,
  title,
  children,
}: {
  icon: IconSrc;
  title?: string;
  children: ReactNode;
}) {
  return (
    <Box alignItems="Center" gap="200">
      <Icon size="100" src={icon} />
      <Text
        size="T300"
        priority="300"
        title={title}
        className={title === undefined ? undefined : stateCss.OneLine}
      >
        {children}
      </Text>
    </Box>
  );
}

/** The one-line text of a state event: membership changes, room name, topic, and avatar. */
function StateEventLine({ room, mEvent }: { room: Room; mEvent: MatrixEvent }) {
  const parseMemberEvent = useMemberEventParser();
  const type = mEvent.getType();
  if (type === 'm.room.member') {
    const parsed = parseMemberEvent(mEvent, room);
    return <StateLine icon={parsed.icon}>{parsed.body}</StateLine>;
  }
  const icon = ROOM_STATE_ICONS[type];
  const change = describeRoomStateChange(mEvent);
  if (!icon || !change) return null;
  const senderId = mEvent.getSender() ?? '';
  const sender = getMemberDisplayName(room, senderId) ?? getMxIdLocalPart(senderId) ?? senderId;
  return (
    <StateLine icon={icon} title={change.value}>
      <RoomStateSentence change={change} sender={sender} />
    </StateLine>
  );
}

/** A state or membership event: a single compact line without a sender header. */
export function Event({
  room,
  mEvent,
  highlight,
  messageSpacing,
  children,
  ref,
  ...props
}: EventProps) {
  return (
    <MessageBase
      ref={ref}
      className={css.MessageBase}
      highlight={highlight}
      autoCollapse
      space={messageSpacing}
      {...props}
    >
      {children ?? <StateEventLine room={room} mEvent={mEvent} />}
    </MessageBase>
  );
}
