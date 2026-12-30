import {
  use,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type FormEvent,
} from 'react';
import { useStore } from 'jotai';
import { useTranslation } from 'react-i18next';
import { FocusTrap } from 'focus-trap-react';
import type { Room } from 'matrix-js-sdk';
import { Box, Icon, Icons, Text, config, toRem, type RectCords } from 'folds';
import { Line } from '../ui/glass/GlassPrimitives';
import { PopOut } from '../ui/directional';
import {
  getThreadSummaryActionError,
  requestThreadSummary,
  saveThreadSummary,
  SUMMARY_MAX_LENGTH,
} from './summary/threadSummaryActions';
import { resolveThreadSummaryInfo } from '../event-store/threads/threadPresentation';
import { getThreadSummaryStateSnapshot } from '../event-store/threads/threadSummaryState';
import { isThreadCurrentlyIgnored } from '../event-store/threads/threadIgnoreWake';
import type { ThreadRecord } from '../event-store/threads/types';
import { useRoomIgnoredThreads } from '../preferences/roamingIgnoredThreads';
import { useToggleThreadIgnore } from './ignore/useThreadIgnoreActions';
import { getResolvableThreadRootEvent } from '../event-store/threads/threadResolvableRoot';
import { getThreadRootCandidate } from '../event-store/threads/threadUtils';
import { ThreadTagOptions } from './tags/ThreadTagPicker';
import { AddTag } from './tags/ThreadTagPicker.css';
import { ThreadTagPill } from './tags/ThreadTagPill';
import { useThreadPinning } from '../event-store/threads/useThreadPinning';
import { useMutateThreadTags } from './tags/useMutateThreadTags';
import { useThreadTags } from './tags/useThreadTags';
import {
  hasActiveRoomMindroomAgent,
  isTrustedMindroomResponder,
} from '../matrix/protocol/agentTrustStore';
import { useAgentTrustVersion } from '../matrix/hooks/useAgentTrustVersion';
import { getViaServers } from '../matrix/via-servers';
import { getMatrixToRoomEvent } from '../matrix/matrix-to';
import { copyToClipboard } from '../lib/dom';
import { stopPropagation } from '../lib/keyboard';
import { setOverlayOpener } from '../lib/overlayFocus';
import { useRoomMembers } from '../matrix/hooks/useRoomMembers';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { canSendMessageInRoom } from '../matrix/room';
import { isJoinedRoom } from '../navigation/routeVisibility';
import { getActiveSession } from '../matrix/session/sessions';
import { useRoomThreadMode } from '../matrix/hooks/useRoomThreadMode';
import {
  buildThreadActionMenuGroups,
  ThreadActionsMenuContent,
  type ThreadActionMenuItem,
} from './ThreadActionsMenuContent';
import { KitButton } from '../ui/kit/Button';
import { SheetActions } from '../ui/kit/PropertyList';
import { Select } from '../ui/kit/Select';
import { TextAreaField } from '../ui/kit/TextAreaField';
import { ActionDialog } from '../ui/ActionDialog';
import { describeError } from '../lib/describeError';
import { ErrorDetail } from '../ui/ErrorDetail';
import { ExpandIcon, ShrinkIcon } from '../ui/panels/panelIcons';
import { useToolCallsShown } from '../messages/toolCallVisibility';
import { isSnoozedAt } from '../event-store/threads/threadSnooze';
import { useSnoozeNow } from './tags/useSnoozeNow';
import { SnoozePicker } from './tags/SnoozePicker';
import { usePluginClientConfig } from '../plugins/pluginConfig';
import { registeredPlugins, type RegisteredPlugin } from '../plugins/registry';
import { shownThreadDetails } from '../plugins/threadDetails';
import { isConfirmedMatrixEventId } from '../event-store/threads/threadRouteUtils';
import { ThreadDetailsList } from './ThreadDetailsList';
import { SecondThreadContext } from '../navigation/secondThread';
import * as css from './ThreadActionsMenu.css';
import { latestForkPoint, type ThreadForkRef } from '../event-store/threads/threadFork';
import { ForkIcon } from '../messages/ForkIcon';
import { useStartThreadFork } from './fork/useStartThreadFork';
import { canWriteThreadLink } from './links/threadLinkActions';
import { ThreadLinkPicker } from './links/ThreadLinkPicker';
import { ForkToRoomDialog } from './fork/ForkToRoomDialog';
import { threadMoveActions, type ThreadMoveActions } from './ThreadBannerChrome';
import {
  crossRoomThreadIndexAtom,
  getCrossRoomThreadIndexKey,
} from './cross-room/crossRoomThreadIndex';
import { useThreadSidebarPinAction } from './useThreadSidebarPinAction';
import { useLatestRef } from '../lib/hooks/useLatestRef';

export type ThreadActionsMenuProps = ThreadMoveActions & {
  room: Room;
  rootId: string;
  threadRecord?: ThreadRecord | undefined;
  plugins?: readonly RegisteredPlugin[];
  /** Fallback title when Edit summary has no current summary evidence. */
  summaryText?: string;
  anchor: RectCords;
  opener?: HTMLElement;
  /** An ignore action reports its next state before the list updates, so it can transfer focus. */
  onClose: (nextIgnored?: boolean) => void;
  /** Omitted for the thread that is already open. */
  onOpenThread?: () => void;
  /** Offered from a thread banner whose user can compose. */
  onAskOnTheSide?: ((target: ThreadForkRef) => void) | undefined;
  /** Offered from the thread banner only. */
  onHideDetails?: () => void;
  /** Offered from the banner of a thread filling the page where it may show beside the messages. */
  onShowBeside?: () => void;
  /** Offered from the banner of a thread beside the messages, to fill the page with it. */
  onShowFull?: () => void;
  /** The menu of a view the keys do not act on (a second thread's banner): it advertises none. */
  shortcutless?: boolean;
  /**
   * The banner shows no tags (a phone's): the menu starts with them, removable and with the tag
   * picker for an editor, in place of Edit tags.
   */
  tagsAtTop?: boolean;
  /** Opens directly on this dialog instead of the actions menu. */
  initialDialog?: 'snooze';
};

type OpenDialog = 'tags' | 'editSummary' | 'regenerate' | 'snooze' | 'forkToRoom' | 'threadLink';

/**
 * Thread options, grouped as open (card menu), triage (resolve, snooze, pin, ignore), details (tags,
 * edit or regenerate the summary), fork & share (fork, fork to room, copy a link), and view
 * (tool calls, layout, hide details).
 */
export function ThreadActionsMenu({
  room,
  rootId,
  threadRecord,
  summaryText,
  anchor,
  opener,
  onClose,
  onOpenThread,
  onAskOnTheSide,
  onHideDetails,
  onShowBeside,
  onShowFull,
  onKeepOnSide,
  onSwap,
  onExpand,
  shortcutless = false,
  tagsAtTop = false,
  initialDialog,
  plugins = registeredPlugins,
}: ThreadActionsMenuProps) {
  const { t } = useTranslation();
  const mx = useMatrixClient();
  const store = useStore();
  const tags = useThreadTags(room, rootId);
  const mutations = useMutateThreadTags(room);
  const pinning = useThreadPinning(room);
  const members = useRoomMembers(mx, room.roomId);
  const [toolCallsShown, setToolCallsShown] = useToolCallsShown(room.roomId, rootId);
  const startFork = useStartThreadFork(room);
  // Where agents answer in the room, they answer a fork there too, and it stays empty.
  const forksAnswered = useRoomThreadMode(room.roomId, true) !== 'room';

  const ignoredEntry = useRoomIgnoredThreads(room.roomId)[rootId];
  const ignored = isThreadCurrentlyIgnored({
    room,
    threadRootId: rootId,
    userId: room.myUserId,
    entry: ignoredEntry,
    record: threadRecord,
  });
  const toggleIgnore = useToggleThreadIgnore(room, rootId, threadRecord);
  const sidebarPin = useThreadSidebarPinAction(room, rootId, {
    isResolved: tags.isResolved,
    snoozedUntilTs: tags.snoozedUntilTs,
    ignored,
  });

  const onCloseRef = useLatestRef(onClose);
  // Deactivate the focus trap before calling the parent's onClose so it can return focus to the trigger.
  const [closing, setClosing] = useState<'close' | 'toggle-ignore' | { afterClose: () => void }>();
  useEffect(() => {
    if (closing === 'toggle-ignore') toggleIgnore(onCloseRef.current);
    else if (closing) {
      onCloseRef.current();
      if (closing !== 'close') closing.afterClose();
    }
  }, [closing, onCloseRef, toggleIgnore]);
  const closeFromDetail = useCallback(() => setClosing('close'), []);
  const [dialog, setDialog] = useState<OpenDialog | undefined>(initialDialog);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [requestError, setRequestError] = useState<{ error: unknown }>();
  // A regeneration request was sent: the dialog says so until Done.
  const [requested, setRequested] = useState(false);

  useAgentTrustVersion(room.roomId);
  const agents = members.filter(
    ({ membership, userId }) =>
      membership === 'join' && isTrustedMindroomResponder(userId, room.myUserId, room)
  );
  const [agentId, setAgentId] = useState<string>();
  const selectedAgentId = agentId ?? agents[0]?.userId;

  const rootLoaded = !!getResolvableThreadRootEvent(room, rootId);
  const pinned = pinning.pinnedEventIds.includes(rootId);
  const snoozeNow = useSnoozeNow([tags.snoozedUntilTs]);
  const snoozed = isSnoozedAt(tags.snoozedUntilTs, snoozeNow);
  const canSummarize = getThreadSummaryActionError(mx, room, rootId) === undefined;
  const tagsEditable = tags.canEdit && rootLoaded;
  const showTags = tagsEditable || tags.displayTags.length > 0;
  const tagsUpdating = !!mutations.updating;
  const [menuTagEditingRequested, setEditingMenuTags] = useState(false);
  const editingMenuTags = menuTagEditingRequested && tagsEditable;
  if (menuTagEditingRequested && !tagsEditable) setEditingMenuTags(false);
  const tagsInMenu = editingMenuTags || (tagsAtTop && showTags);
  const editingMenuTagsRef = useLatestRef(editingMenuTags);
  const restoreTagFocus = useRef(false);
  const addTagRef = useRef<HTMLButtonElement>(null);
  const tagInputRef = useRef<HTMLInputElement>(null);
  const tagSectionRef = useRef<HTMLDivElement>(null);
  const leaveTags = () => {
    restoreTagFocus.current = true;
    setEditingMenuTags(false);
  };
  useLayoutEffect(() => {
    if (editingMenuTags) tagInputRef.current?.focus({ preventScroll: true });
    else if (restoreTagFocus.current) {
      restoreTagFocus.current = false;
      const button = addTagRef.current;
      (button && !button.disabled ? button : tagSectionRef.current)?.focus({ preventScroll: true });
    }
  }, [editingMenuTags]);
  // A tag added or removed at the menu's top is saved whether the menu stays or not.
  const [tagWrite, setTagWrite] = useState(false);
  // Triage stays in place with its new label; do not dismiss during the write.
  const saving = tagsUpdating || !!pinning.updating;
  const savingRef = useLatestRef((tagsUpdating && !tagWrite) || !!pinning.updating);

  const getIndexedRecord = () =>
    store.get(crossRoomThreadIndexAtom).entries.get(getCrossRoomThreadIndexKey(room.roomId, rootId))
      ?.threadRecord;

  const openDialog = (next: OpenDialog) => {
    setRequestError(undefined);
    setRequested(false);
    if (next === 'editSummary') {
      const sessionId = getActiveSession()?.sessionId;
      const current = resolveThreadSummaryInfo({
        room,
        thread: room.getThread(rootId),
        preferredSummaryInfo: getThreadSummaryStateSnapshot(sessionId, room.roomId).get(rootId),
        fallbackSummaryInfo:
          getIndexedRecord()?.presentation.summaryInfo ?? threadRecord?.presentation.summaryInfo,
      });
      setDraft(current?.summaryText ?? summaryText ?? '');
    }
    setDialog(next);
  };

  const closeDialog = () => {
    if (busy) return;
    setDialog(undefined);
    onClose();
  };

  /** Runs a dialog's request; `onDone` follows a success, an error stays in the dialog. */
  const runRequest = async (request: () => Promise<void>, onDone: () => void) => {
    setBusy(true);
    setRequestError(undefined);
    try {
      await request();
      setBusy(false);
      onDone();
    } catch (error) {
      setBusy(false);
      setRequestError({ error });
    }
  };

  const handleSaveSummary = (evt: FormEvent<HTMLFormElement>) => {
    evt.preventDefault();
    return runRequest(
      () => saveThreadSummary(mx, room, rootId, draft),
      () => {
        setDialog(undefined);
        onClose();
      }
    );
  };

  // The agent answers in the thread later, so the dialog stays to say the request went out.
  const handleRegenerate = (evt: FormEvent<HTMLFormElement>) => {
    evt.preventDefault();
    if (!selectedAgentId) return undefined;
    return runRequest(
      () => requestThreadSummary(mx, room, rootId, selectedAgentId),
      () => setRequested(true)
    );
  };

  const handleCopyLink = () => {
    void copyToClipboard(getMatrixToRoomEvent(room.roomId, rootId, getViaServers(room)));
    onClose();
  };

  const clientConfig = usePluginClientConfig();
  const confirmed = isConfirmedMatrixEventId(rootId);
  // Keep the contributions selected when this opening mounted.
  const [details] = useState(() =>
    confirmed ? shownThreadDetails(plugins, clientConfig, room, rootId) : []
  );
  const detailsId = useId();
  const surfaceRef = useRef<HTMLDivElement>(null);
  const setSurface = useCallback(
    (surface: HTMLDivElement | null) => {
      surfaceRef.current = surface;
      if (surface && opener) setOverlayOpener(surface, opener);
    },
    [opener]
  );
  const [described, setDescribed] = useState(false);

  useEffect(() => {
    const surface = surfaceRef.current;
    // Without details, the menu has no description. (The pop-out places itself again when lazy
    // details resize it.)
    if (!surface || details.length === 0) return undefined;
    // Details that render nothing (empty, loading or failed) describe nothing.
    const measure = () =>
      setDescribed(surface.querySelector('[data-thread-detail]:not(:empty)') !== null);
    measure();
    // A height-capped menu need not resize when its details become empty or appear.
    const mutations = new MutationObserver(measure);
    const detailsSurface = surface.querySelector('[data-thread-details]');
    if (detailsSurface) {
      mutations.observe(detailsSurface, { childList: true, subtree: true, characterData: true });
    }
    return () => mutations.disconnect();
  }, [dialog, details, editingMenuTags]);

  const forkPoint = () => {
    if (!room.getMyMembership || !isJoinedRoom(room)) return undefined;
    if (!onOpenThread) return latestForkPoint(room, rootId);
    const indexed = getIndexedRecord();
    return latestForkPoint(room, rootId, {
      knownReplies: [threadRecord?.presentation.replySource, indexed?.presentation.replySource],
      replyCount: Math.max(threadRecord?.status.replyCount ?? 0, indexed?.status.replyCount ?? 0),
    });
  };

  const latestPoint = !dialog || dialog === 'forkToRoom' ? forkPoint() : undefined;
  const forkSourceLost = dialog === 'forkToRoom' && !latestPoint;
  useEffect(() => {
    if (forkSourceLost) setDialog(undefined);
  }, [forkSourceLost]);

  const writeTag = (write: () => Promise<void>) => {
    setTagWrite(true);
    void write().finally(() => setTagWrite(false));
  };
  // A ✕ pressed with the focus goes as its tag does (at once, before the save is done): the focus
  // waits on the tags section, from where Tab reaches the first ✕.
  const removeTag = (tagName: string) => {
    const section = tagSectionRef.current;
    if (section?.contains(section.ownerDocument.activeElement)) section.focus();
    writeTag(() => mutations.removeTag(rootId, tagName));
  };

  // The thread's tags, removable and with the tag picker for an editor; a save shows its failure
  // here. At the menu's top, the tags wrap onto rows set apart for their ✕es' touch areas, and a
  // ✕ waiting for a save stays where it is.
  const tagEditor = (inMenu: boolean, showOptions: boolean) => (
    <>
      <Box
        wrap="Wrap"
        gap="200"
        alignItems="Center"
        style={inMenu ? { columnGap: '0.5rem', rowGap: '0.75rem' } : undefined}
      >
        {tags.displayTags.map((tagName) => {
          let onRemove: (() => void) | undefined;
          if (inMenu && tagsEditable) onRemove = () => removeTag(tagName);
          else if (tagsEditable && !tagsUpdating) {
            onRemove = () => void mutations.removeTag(rootId, tagName);
          }
          return (
            <ThreadTagPill
              key={tagName}
              name={tagName}
              onRemove={onRemove}
              removeBusy={inMenu && tagsUpdating}
            />
          );
        })}
        {tagsEditable && !showOptions && (
          // eslint-disable-next-line mindroom/no-raw-button -- Add Tag opens the inline editor without closing the menu or stealing a pill target.
          <button
            ref={addTagRef}
            className={AddTag}
            type="button"
            aria-label={t('mindroomUi.threads.threadTagPicker.addTag')}
            data-add-thread-tag=""
            disabled={tagsUpdating}
            onClick={() => setEditingMenuTags(true)}
          >
            {t('mindroomUi.threads.threadTagPicker.tag')}
          </button>
        )}
      </Box>
      {tagsEditable && showOptions && (
        <ThreadTagOptions
          availableTags={tags.availableTags}
          inputRef={tagInputRef}
          onAddTag={(tagName) => {
            if (inMenu) {
              writeTag(() => mutations.addTag(rootId, tagName));
              leaveTags();
            } else {
              // The input and suggestions are disabled during the write; the dialog holds focus.
              tagInputRef.current
                ?.closest<HTMLElement>('[role="dialog"]')
                ?.focus({ preventScroll: true });
              void mutations.addTag(rootId, tagName);
            }
          }}
          disabled={tagsUpdating}
        />
      )}
      {mutations.error && (
        <Text role="alert" size="T200">
          {t('threadActions.failed')}
        </Text>
      )}
    </>
  );

  if (dialog === 'snooze') {
    return (
      <SnoozePicker
        anchor={anchor}
        // The picker stays until the snooze is saved, so a failure shows in it instead of the
        // thread coming back without a word.
        onPick={async (until) => {
          const written = await mutations.snooze(rootId, until);
          if (written) {
            setDialog(undefined);
            onClose();
          }
          return written;
        }}
        onClose={closeDialog}
      />
    );
  }

  if (dialog === 'tags') {
    const label = tagsEditable ? t('threadActions.tags') : t('thread.stats.tags');
    return (
      <ActionDialog
        label={label}
        onClose={closeDialog}
        busy={false}
        initialFocus={
          tagsEditable && !tagsUpdating ? () => tagInputRef.current ?? undefined : undefined
        }
      >
        {tagEditor(false, true)}
        <Box justifyContent="End">
          <KitButton fill="Solid" disabled={tagsUpdating} onClick={closeDialog}>
            <Text as="span" size="B300">
              {t('threadActions.done')}
            </Text>
          </KitButton>
        </Box>
      </ActionDialog>
    );
  }

  const renderRequestError = (error: unknown) => (
    <>
      {describeError(t, error)}
      <ErrorDetail error={error} />
    </>
  );

  if (dialog === 'editSummary') {
    const length = Array.from(draft.trim()).length;
    return (
      <ActionDialog label={t('threadActions.editSummary')} onClose={closeDialog} busy={busy}>
        <form onSubmit={(evt) => void handleSaveSummary(evt)}>
          <Box direction="Column" gap="300">
            <TextAreaField
              ariaLabel={t('threadActions.summary')}
              value={draft}
              disabled={busy}
              onChange={(evt) => setDraft(evt.target.value)}
              hint={t('threadActions.summaryHint')}
              count={{
                text: t('threadActions.length', { count: length, max: SUMMARY_MAX_LENGTH }),
                overLimit: length > SUMMARY_MAX_LENGTH,
              }}
              error={requestError && renderRequestError(requestError.error)}
            />
            <SheetActions>
              <KitButton size="sm" disabled={busy} onClick={closeDialog}>
                {t('threadActions.cancel')}
              </KitButton>
              <KitButton
                type="submit"
                size="sm"
                tone="primary"
                disabled={busy || length === 0 || length > SUMMARY_MAX_LENGTH}
              >
                {busy ? t('threadActions.saving') : t('threadActions.save')}
              </KitButton>
            </SheetActions>
          </Box>
        </form>
      </ActionDialog>
    );
  }

  if (dialog === 'threadLink') {
    // The open thread's header already owns discovery; an overview card has no header.
    return (
      <ThreadLinkPicker room={room} threadId={rootId} discover={!!onOpenThread} onClose={onClose} />
    );
  }

  if (dialog === 'forkToRoom' && latestPoint) {
    return (
      <ForkToRoomDialog
        sourceRoom={room}
        onSelect={(targetRoomId) => {
          const point = forkPoint();
          if (point) startFork(point, targetRoomId);
          onClose();
        }}
        onClose={closeDialog}
      />
    );
  }

  if (dialog === 'regenerate' && requested) {
    return (
      <ActionDialog
        key="requested"
        label={t('threadActions.regenerate')}
        onClose={closeDialog}
        busy={false}
      >
        <Text role="status" size="T300">
          {t('threadActions.requested')}
        </Text>
        <SheetActions layout="stacked">
          <KitButton tone="primary" onClick={closeDialog}>
            {t('threadActions.done')}
          </KitButton>
        </SheetActions>
      </ActionDialog>
    );
  }

  if (dialog === 'regenerate') {
    return (
      <ActionDialog label={t('threadActions.regenerate')} onClose={closeDialog} busy={busy}>
        <form onSubmit={(evt) => void handleRegenerate(evt)}>
          <Box direction="Column" gap="300">
            <Text size="T200" priority="300">
              {t('threadActions.regenerateHint')}
            </Text>
            {agents.length > 0 ? (
              <Select
                ariaLabel={t('threadActions.agent')}
                value={selectedAgentId}
                disabled={busy}
                onChange={setAgentId}
                options={agents.map((agent) => ({
                  value: agent.userId,
                  label: agent.name || agent.userId,
                }))}
              />
            ) : (
              <Text size="T300">{t('threadActions.noAgents')}</Text>
            )}
            {requestError && (
              <Text role="alert" size="T200">
                {renderRequestError(requestError.error)}
              </Text>
            )}
            <SheetActions>
              <KitButton size="sm" disabled={busy} onClick={closeDialog}>
                {t('threadActions.cancel')}
              </KitButton>
              <KitButton type="submit" size="sm" tone="primary" disabled={busy || !selectedAgentId}>
                {busy ? t('threadActions.saving') : t('threadActions.sendRequest')}
              </KitButton>
            </SheetActions>
          </Box>
        </form>
      </ActionDialog>
    );
  }

  // Escape and outside clicks wait for a resolve or pin save, so its result shows in the menu.
  // The menu closes once the trap has let go of focus, which the caller may then hand back to
  // the trigger; while the trap still holds, it would pull that focus back into the menu.
  const closeMenu = () => {
    if (savingRef.current) return false;
    const dismiss = onCloseRef.current;
    queueMicrotask(dismiss);
    return true;
  };

  // Open (card menu) and triage are unlabelled, followed by Details, Fork & Share / Share, and
  // View. Each action starts with its icon.
  const openItems: ThreadActionMenuItem[] = [];
  if (onOpenThread) {
    openItems.push({
      action: 'open',
      label: t('threadActions.open'),
      icon: Icons.Thread,
      onSelect: onOpenThread,
    });
  }
  const secondThread = use(SecondThreadContext);
  if (secondThread?.offers(room.roomId, rootId)) {
    openItems.push({
      action: 'openBeside',
      label: t('threadActions.openBeside'),
      icon: Icons.ThreadPlus,
      shortcut: shortcutless ? undefined : 'openThreadBeside',
      onSelect: () => {
        secondThread.open(room.roomId, rootId);
        onClose();
      },
    });
  }

  const canForkHere = () => forksAnswered && canSendMessageInRoom(room, room.myUserId);
  const forkItems: ThreadActionMenuItem[] = [];
  if (latestPoint) {
    if (canForkHere()) {
      if (!onOpenThread && onAskOnTheSide)
        forkItems.push({
          action: 'askOnTheSide',
          label: t('thread.askOnTheSide'),
          icon: ForkIcon,
          onSelect: () => {
            const point = forkPoint();
            setClosing(
              point && canForkHere() ? { afterClose: () => onAskOnTheSide(point) } : 'close'
            );
          },
        });
      forkItems.push({
        action: 'fork',
        label: t('threadFork.forkThread'),
        icon: ForkIcon,
        onSelect: () => {
          const point = forkPoint();
          if (point && canForkHere()) startFork(point);
          onClose();
        },
      });
    }
    forkItems.push({
      action: 'forkToRoom',
      label: t('threadFork.forkToRoom'),
      icon: ForkIcon,
      onSelect: () => {
        if (forkPoint()) openDialog('forkToRoom');
      },
    });
  }

  if (
    confirmed &&
    canWriteThreadLink(mx, room) &&
    !getThreadRootCandidate(room, rootId)?.isRedacted()
  ) {
    forkItems.push({
      action: 'threadLink',
      label: t('threadLinks.choose'),
      icon: Icons.Link,
      onSelect: () => openDialog('threadLink'),
    });
  }

  const viewItems: ThreadActionMenuItem[] = [];
  for (const { action, label, icon, run } of [
    ...threadMoveActions(t, { onKeepOnSide, onSwap, onExpand }),
    { action: 'showBeside', label: t('thread.showBeside'), icon: ShrinkIcon, run: onShowBeside },
    { action: 'showFull', label: t('thread.showFull'), icon: ExpandIcon, run: onShowFull },
    {
      action: 'hideDetails',
      label: t('thread.hideDetails'),
      icon: Icons.ChevronTop,
      run: onHideDetails,
    },
  ]) {
    if (run)
      viewItems.push({
        action,
        label,
        icon,
        onSelect: () => {
          run();
          onClose();
        },
      });
  }

  const groups = buildThreadActionMenuGroups({
    t,
    openItems,
    showTags: showTags && !tagsAtTop,
    canSummarize,
    canEditState: tagsEditable,
    canPin: pinning.canPin && rootLoaded,
    pinned,
    sidebarPin,
    ignored,
    isResolved: tags.isResolved,
    snoozed,
    // The shortcut resolves the open thread, whose menu has no Open.
    resolveShortcut: onOpenThread || shortcutless ? undefined : 'resolveThread',
    forkItems,
    // Agents' replies list the tools they ran; this thread's choice, over its room's. Invited
    // agents count, as in the room menu.
    showToolCalls: hasActiveRoomMindroomAgent(room, members) ? toolCallsShown : undefined,
    viewItems,
    onTags: () => openDialog('tags'),
    onEditSummary: () => openDialog('editSummary'),
    onRegenerate: () => openDialog('regenerate'),
    onResolve: () => {
      void mutations.setResolved(rootId, !tags.isResolved);
    },
    onSnooze: () => {
      if (snoozed) void mutations.unsnooze(rootId);
      else openDialog('snooze');
    },
    onPin: () => {
      void pinning.setPinned(rootId, !pinned);
    },
    onIgnore: confirmed ? () => setClosing('toggle-ignore') : undefined,
    onCopy: handleCopyLink,
    onToggleToolCalls: () => setToolCallsShown(!toolCallsShown),
  });

  // The menu opens under its trigger, its end edge on the trigger's end edge.
  return (
    <PopOut
      anchor={anchor}
      offset={4}
      align="End"
      position="Bottom"
      content={
        <FocusTrap
          active={!closing}
          focusTrapOptions={{
            initialFocus: false,
            returnFocusOnDeactivate: false,
            clickOutsideDeactivates: closeMenu,
            escapeDeactivates: (event) => {
              if (!stopPropagation(event)) return false;
              if (!editingMenuTagsRef.current) return closeMenu();
              event.preventDefault();
              leaveTags();
              return false;
            },
          }}
        >
          <ThreadActionsMenuContent
            ref={setSurface}
            label={t('threadActions.more')}
            groups={editingMenuTags ? [] : groups}
            className={editingMenuTags ? css.TagsView : undefined}
            saving={saving}
            ariaDescribedBy={described && !editingMenuTags ? detailsId : undefined}
            before={
              <>
                {/* The tag buttons are reached with Tab; arrow keys move across the menu items in details and rows. */}
                {tagsInMenu && (
                  <div
                    ref={tagSectionRef}
                    role="group"
                    tabIndex={-1}
                    className={css.ThreadMenuTags}
                    aria-label={t('thread.stats.tags')}
                    data-thread-menu-tags=""
                  >
                    <Box
                      direction="Column"
                      gap="200"
                      style={{ maxWidth: toRem(320), padding: config.space.S300 }}
                    >
                      {editingMenuTags && (
                        <Box alignItems="Center" gap="200">
                          <KitButton
                            size="sm"
                            fill="None"
                            aria-label={t('thread.back')}
                            onClick={leaveTags}
                          >
                            <Icon src={Icons.ChevronLeft} size="100" data-directional aria-hidden />
                          </KitButton>
                          <Text size="L400">{t('thread.stats.tags')}</Text>
                        </Box>
                      )}
                      {tagEditor(true, editingMenuTags)}
                    </Box>
                    {!editingMenuTags && <Line variant="Surface" size="300" />}
                  </div>
                )}
                {!editingMenuTags && details.length > 0 && (
                  <div className={css.ThreadMenuDetails}>
                    <div
                      id={detailsId}
                      data-thread-details=""
                      style={{ maxWidth: toRem(320), padding: config.space.S300 }}
                    >
                      <ThreadDetailsList
                        room={room}
                        threadId={rootId}
                        details={details}
                        onClose={closeFromDetail}
                      />
                    </div>
                    <Line variant="Surface" size="300" />
                  </div>
                )}
              </>
            }
          />
        </FocusTrap>
      }
    />
  );
}
