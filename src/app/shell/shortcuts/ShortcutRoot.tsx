import { useCallback, useEffect, useRef } from 'react';
import {
  EventType,
  MsgType,
  RelationType,
  type MatrixClient,
  type MatrixEvent,
} from 'matrix-js-sdk';
import { getPendingThreadEvents } from '../../event-store/cache/pendingThreadEvents';
import { getLinkedQuestionSource } from '../../event-store/timeline/linkedQuestionSource';
import { getLinkedTimelines } from '../../event-store/timeline/linkedTimelines';
import { matchesEnum } from '../../lib/matchesEnum';
import { desktopBridge } from '../../lib/nativeShell';
import { useOptionalMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { isTrustedMindroomAgent } from '../../matrix/protocol/agentTrustStore';
import { isAuxiliaryWindowPath } from '../../routes/pathUtils';
import {
  answerVisibleRecommendation,
  isIndirectReadingFocus,
} from '../../shortcuts/answerVisibleRecommendation';
import { hasFindTarget, runFindTarget } from '../../shortcuts/findTarget';
import { useAtom, useStore } from 'jotai';
import { hasOpenOverlay } from '../../lib/openOverlay';
import { useKeyDown } from '../../lib/hooks/useKeyDown';
import { useComposingCheck } from '../../lib/hooks/useComposingCheck';
import { settingsAtom } from '../../preferences/settings';
import { useSettingValue } from '../../preferences/useSettingValue';
import { useOpenDestination } from '../../navigation/destinationContext';
import { computerOwnsKeyboardEvent, computerOwnsKeyboardFocus } from '../../computer/computerFocus';
import { ShortcutHelpDialog } from './ShortcutHelpDialog';
import { ShortcutHints, useShortcutHintHold } from './ShortcutHints';
import { openOverlay } from '../../shortcuts/shortcutDom';
import { shortcutHelpOpenAtom } from '../../navigation/shortcutHelpState';
import {
  SHORTCUTS,
  findShortcut,
  matchesShortcut,
  usesCommandKey,
} from '../../shortcuts/shortcuts';
import { hasShortcutHandler, runShortcut, useShortcut } from '../../shortcuts/useShortcut';
import { instructionMicAtom, liveCaptureAtom } from '../../composer/capture/liveCapture';
import { useVoiceHoldShortcut } from '../../composer/voiceHoldShortcut';

const isCurrentRecommendation = (mx: MatrixClient | undefined, card: Element): boolean => {
  const room = mx?.getRoom(card.getAttribute('data-question-room') ?? '');
  const eventId = card.getAttribute('data-question-answerable');
  const source = eventId && room?.findEventById(eventId);
  if (!room || !eventId || !source) return false;
  const linked = getLinkedQuestionSource(room, source, eventId);
  if (!linked) return false;
  const pages = linked.sets.flatMap((set) => getLinkedTimelines(set.getLiveTimeline()));
  const askedAt = Number(card.getAttribute('data-question-asked-at'));
  const possibleAnswer = (event: MatrixEvent) => {
    const { msgtype, body } = event.getOriginalContent<Record<string, unknown>>();
    return (
      (event.status != null || event.getTs() >= askedAt) &&
      matchesEnum(event.getType(), EventType.RoomMessage) &&
      msgtype === MsgType.Text &&
      typeof body === 'string' &&
      /^\d$/.test(body.trim()) &&
      !event.isRelation(RelationType.Replace) &&
      !isTrustedMindroomAgent(event.getSender(), mx?.getUserId(), room)
    );
  };
  return (
    !getPendingThreadEvents(room, linked.answerThreadId).some(possibleAnswer) &&
    !pages.some((page) => page.getEvents().some(possibleAnswer))
  );
};

/**
 * The one window listener for the app's keyboard shortcuts, after every focused widget has had
 * the key; the help dialog (⌘/ or Ctrl+/); the hints that holding ⌘ or Ctrl shows; and the voice
 * key, ⌃⇧Space (Ctrl+Shift+Space).
 */
export function ShortcutRoot() {
  const mx = useOptionalMatrixClient();
  const composing = useComposingCheck();
  const store = useStore();
  const [helpOpen, setHelpOpen] = useAtom(shortcutHelpOpenAtom);
  const openDestination = useOpenDestination();
  const hintsEnabled = useSettingValue(settingsAtom, 'shortcutHints');
  const hintsShown = useShortcutHintHold(hintsEnabled);
  useVoiceHoldShortcut(useSettingValue(settingsAtom, 'voiceHoldShortcut'));
  const closeHelp = useCallback(() => setHelpOpen(false), [setHelpOpen]);

  useShortcut('help', () => {
    if (store.get(shortcutHelpOpenAtom)) closeHelp();
    else openDestination({ destination: 'dialog/shortcuts' });
    return true;
  });
  // The palette on its Messages tab.
  useShortcut('messageSearch', () => {
    openDestination({ destination: 'dialog/command-palette', params: { mode: 'messages' } });
    return true;
  });

  useShortcut('find', () => runFindTarget('open'));
  useShortcut('findNext', () => runFindTarget('next'));
  useShortcut('findPrevious', () => runFindTarget('previous'));

  useEffect(
    () =>
      desktopBridge()?.onShellEvent((event) => {
        if (event.type !== 'find' || isAuxiliaryWindowPath(window.location.pathname)) return;
        if (openOverlay() !== 'none' || computerOwnsKeyboardFocus()) return;
        runFindTarget(event.action);
      }),
    []
  );

  const lastInteraction = useRef<{ target: Element; pointer: boolean }>(null);
  useEffect(() => {
    // WebKit can leave focus on body after a click. Remember where it actually landed.
    const remember = ({ target, type }: Event) => {
      if (!(target instanceof Element)) return;
      const previous = lastInteraction.current;
      // WebKit can focus a reading parent instead of the nested control the pointer hit.
      if (
        type === 'focusin' &&
        previous?.pointer &&
        target.contains(previous.target) &&
        isIndirectReadingFocus(target, previous.target)
      )
        return;
      lastInteraction.current = { target, pointer: type === 'pointerdown' };
    };
    document.addEventListener('pointerdown', remember, true);
    document.addEventListener('focusin', remember, true);
    return () => {
      document.removeEventListener('pointerdown', remember, true);
      document.removeEventListener('focusin', remember, true);
    };
  }, []);

  useKeyDown(
    window,
    useCallback(
      (event: KeyboardEvent) => {
        const context = {
          apple: usesCommandKey(),
          composing: composing(event),
          computer: computerOwnsKeyboardEvent(event) || computerOwnsKeyboardFocus(),
          overlay: openOverlay(),
          registered: hasShortcutHandler,
        };
        const id = findShortcut(event, context);
        if (id === 'find' && !hasFindTarget()) return;
        // Holding a toggle's keys acts once; the browser keeps none of them either.
        if (id && ((event.repeat && !SHORTCUTS[id].repeats) || runShortcut(id, event))) {
          event.preventDefault();
          return;
        }
        // The focused control and Compact's Open beside have first refusal on this chord.
        if (
          !event.repeat &&
          matchesShortcut(event, 'answerRecommendedQuestion', context.apple) &&
          findShortcut(event, {
            ...context,
            registered: (candidate) => candidate === 'answerRecommendedQuestion',
          }) &&
          !hasOpenOverlay() &&
          !store.get(liveCaptureAtom) &&
          !store.get(instructionMicAtom) &&
          answerVisibleRecommendation(lastInteraction.current?.target ?? null, (card) =>
            isCurrentRecommendation(mx, card)
          )
        )
          event.preventDefault();
      },
      [composing, mx, store]
    )
  );

  return (
    <>
      {helpOpen && <ShortcutHelpDialog onClose={closeHelp} />}
      {hintsShown && <ShortcutHints />}
    </>
  );
}
