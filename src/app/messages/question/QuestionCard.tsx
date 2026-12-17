import { useEffect, useLayoutEffect, useReducer, useRef, useState, type RefObject } from 'react';
import classNames from 'classnames';
import { useTranslation } from 'react-i18next';
import { Icon, Icons, Text } from 'folds';
import { MatrixEventEvent, RoomEvent, type MatrixEvent, type Room } from 'matrix-js-sdk';
import { RelationsEvent } from 'matrix-js-sdk/lib/models/relations';
import { isConfirmedMatrixEventId } from '../../event-store/threads/threadRouteUtils';
import { getLinkedQuestionSource } from '../../event-store/timeline/linkedQuestionSource';
import { usePauseAnimationWhenHidden } from '../../lib/hooks/usePauseWhenHidden';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { getEditedEvent, getEventReactions, getMemberDisplayName } from '../../matrix/room';
import { isTrustedMindroomAgent } from '../../matrix/protocol/agentTrustStore';
import {
  getQuestionAnswerRelations,
  onFirstQuestionAnswer,
  readRoomQuestionAnswer,
  type InteractiveQuestion,
  type ShownQuestion,
} from '../../matrix/protocol/interactiveQuestion';
import { ShortcutHint, shortcutAttributes } from '../../shortcuts/ShortcutKeys';
import { ownDirectionLine } from '../../ui/directional';
import { onCssTransitionDone, restartCssAnimation } from '../../ui/cssMotion';
import { transition } from '../../ui/styles/transition';
import { LONGEST_PLAY_MS, motionAllowed } from '../../ui/listMotion';
import { answerQuestion } from '../reactions/answerQuestion';
import * as css from './QuestionCard.css';
import { useQuestionSnapshotVerification } from './useQuestionSnapshotVerification';

type QuestionCardProps = {
  question: InteractiveQuestion;
  /** The agent's message that asks it, whose reactions answer it. */
  mEvent: MatrixEvent;
  roomId: string | undefined;
  threadId: string | undefined;
  askedAt?: number;
  /** The original or exact replacement that supplied the content on screen. */
  contentRevision?: MatrixEvent;
  /** Search uses the original and exact displayed revision, or null if the original is unknown. */
  snapshot?: ShownQuestion | null;
  /** Shown in another thread's view (a fork's prefix): it answers nothing there. */
  readOnly?: boolean;
  recommendationShortcut?: boolean;
  /** A peek shows the options as text rather than response controls. */
  passive?: boolean;
  /** Off when the reply's own text still shows the question, where the card adds only buttons. */
  showText: boolean;
};

/** Read again on answer collection changes or redaction of the displayed question. */
const useQuestionAnswerUpdates = (mEvent: MatrixEvent, room: Room | null, editId?: string) => {
  const [, refresh] = useReducer((count: number) => count + 1, 0);
  const eventId = mEvent.getId();
  const timeline = room?.getUnfilteredTimelineSet();
  const reactions = timeline && eventId ? getEventReactions(timeline, eventId) : undefined;
  const answers = timeline && eventId ? getQuestionAnswerRelations(timeline, eventId) : undefined;
  useEffect(() => {
    if (!room || !timeline || !eventId || answers) return undefined;
    if (getQuestionAnswerRelations(timeline, eventId)) refresh();
    return onFirstQuestionAnswer(room, eventId, refresh);
  }, [room, timeline, eventId, answers]);
  useEffect(() => {
    const events = new Set([mEvent, eventId ? room?.findEventById?.(eventId) : undefined]);
    events.forEach((event) => event?.on(MatrixEventEvent.RelationsCreated, refresh));
    return () => events.forEach((event) => event?.off(MatrixEventEvent.RelationsCreated, refresh));
  }, [mEvent, room, eventId]);
  useEffect(() => {
    if (!room || !eventId) return undefined;
    // A detached snapshot keeps its content when the room redacts the live original or edit.
    const onRedaction = (event: MatrixEvent) => {
      if (!event.isRedaction()) return;
      const target = event.getAssociatedId();
      if (target && (target === eventId || target === editId)) refresh();
    };
    room.on?.(RoomEvent.Redaction, onRedaction);
    room.on?.(RoomEvent.RedactionCancelled, onRedaction);
    // A redaction of a bundled edit may only arrive on the room timeline.
    room.on?.(RoomEvent.Timeline, onRedaction);
    return () => {
      room.removeListener?.(RoomEvent.Redaction, onRedaction);
      room.removeListener?.(RoomEvent.RedactionCancelled, onRedaction);
      room.removeListener?.(RoomEvent.Timeline, onRedaction);
    };
  }, [room, eventId, editId]);
  useEffect(() => {
    const relations = [reactions, answers];
    const changes = [RelationsEvent.Add, RelationsEvent.Remove, RelationsEvent.Redaction] as const;
    relations.forEach((relation) => changes.forEach((change) => relation?.on(change, refresh)));
    return () =>
      relations.forEach((relation) =>
        changes.forEach((change) => relation?.removeListener(change, refresh))
      );
  }, [reactions, answers]);
};

const FOLDED = Object.entries({
  height: '0px',
  opacity: '0',
});
const FOLD_TRANSITION = transition(
  FOLDED.map(([property]) => property),
  '320ms',
  'cubic-bezier(.2, .8, .2, 1)'
);

/**
 * True while the other options fold away under an answer that came while the card was shown:
 * the chosen one pulses once, the others dim and close in place, the card keeps its width.
 * The answered layout needs none of it; an answer already there when the card mounts, or one
 * where motion is not allowed (`motionAllowed`), shows it at once.
 */
const useFoldOnAnswer = (cardRef: RefObject<HTMLElement | null>, answered: boolean): boolean => {
  const [wasAnswered, setWasAnswered] = useState(answered);
  const [folding, setFolding] = useState(false);
  if (answered !== wasAnswered) {
    setWasAnswered(answered);
    setFolding(answered && motionAllowed());
  }
  // The card's width while it waits, which it keeps while the options fold.
  const openWidth = useRef<number>(undefined);
  useEffect(() => {
    const card = cardRef.current;
    if (answered || !card || typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(([entry]) => {
      openWidth.current = entry?.borderBoxSize[0]?.inlineSize;
    });
    observer.observe(card);
    return () => observer.disconnect();
  }, [cardRef, answered]);
  useLayoutEffect(() => {
    const card = cardRef.current;
    if (!folding || !card) return undefined;
    const others = Array.from(card.querySelectorAll<HTMLElement>('button[aria-pressed="false"]'));
    const width = card.offsetWidth;
    if (!motionAllowed() || width === 0) {
      setFolding(false);
      return undefined;
    }
    const starts = others.map((row) => `${row.offsetHeight}px`);
    let live = true;
    const finish = () => {
      if (live) setFolding(false);
    };
    const chosen = card.querySelector<HTMLElement>('button[aria-pressed="true"]');
    const cancelPulse =
      chosen &&
      restartCssAnimation(chosen, 'data-question-pulse', 380, {
        animationName: css.optionPulse,
        onCleanup: others.length === 0 ? finish : undefined,
      });
    const stopPulse = () => {
      live = false;
      cancelPulse?.();
    };
    if (others.length === 0) {
      // Keep the checkmark pop in the same phase as the lone option's pulse, without a fold.
      if (!cancelPulse) finish();
      return stopPulse;
    }
    card.style.width = `${openWidth.current ?? width}px`;
    others.forEach(({ style }, i) => {
      style.overflow = 'hidden';
      style.height = starts[i]!;
      style.opacity = '1';
    });
    void card.offsetHeight;
    others.forEach(({ style }) => {
      style.transition = 'opacity 180ms linear';
      style.opacity = '0.35';
    });

    let remaining = others.length;
    const detach: (() => void)[] = [];
    const fold = window.setTimeout(() => {
      others.forEach((row) => {
        detach.push(
          onCssTransitionDone(row, ['height'], () => {
            remaining -= 1;
            if (remaining === 0) finish();
          })
        );
        row.style.transition = FOLD_TRANSITION;
        FOLDED.forEach(([property, value]) => row.style.setProperty(property, value));
      });
    }, 220);
    const deadline = window.setTimeout(finish, LONGEST_PLAY_MS);
    return () => {
      window.clearTimeout(fold);
      window.clearTimeout(deadline);
      stopPulse();
      detach.forEach((stop) => stop());
      card.style.width = '';
      others.forEach(({ style }) => {
        style.overflow = '';
        style.transition = '';
        FOLDED.forEach(([property]) => style.removeProperty(property));
      });
    };
  }, [cardRef, folding]);
  return folding;
};

/**
 * An agent's question with a button per option. A click reacts with the option's emoji, as
 * MindRoom asks; the first person's answer closes the question to its chosen option, which
 * shows the others again on a click.
 */
export function QuestionCard({
  question,
  mEvent,
  roomId,
  threadId,
  askedAt = mEvent.replacingEvent()?.getTs() ?? mEvent.getTs(),
  contentRevision,
  snapshot,
  readOnly = false,
  recommendationShortcut = false,
  passive = false,
  showText,
}: QuestionCardProps) {
  const { t } = useTranslation();
  const mx = useMatrixClient();
  const viewerId = mx.getUserId() ?? undefined;
  const room = roomId ? mx.getRoom(roomId) : null;
  const eventId = mEvent.getId();
  const answerThreadId = threadId ?? mEvent.threadRootId;
  const edit = snapshot
    ? snapshot.edit
    : contentRevision
      ? contentRevision === mEvent
        ? undefined
        : contentRevision
      : getEditedEvent(eventId ?? '', mEvent, room?.getThread(answerThreadId ?? '')?.timelineSet);
  const editId = edit?.getId();
  useQuestionAnswerUpdates(mEvent, room, editId);
  const candidate =
    snapshot === null
      ? undefined
      : readRoomQuestionAnswer(
          room ?? undefined,
          eventId ?? '',
          question,
          viewerId,
          snapshot ?? { event: mEvent, edit }
        );
  // Ordinary rows and unanswered snapshots do not need a homeserver read.
  const verified = useQuestionSnapshotVerification(
    mx,
    room,
    candidate ? (snapshot ?? undefined) : undefined
  );
  const answer = verified ? candidate : undefined;
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const [peek, setPeek] = useState(false);
  const cardRef = useRef<HTMLElement>(null);
  const folding = useFoldOnAnswer(cardRef, !!answer);
  // A withdrawn answer closes the peek with it.
  if (!answer && peek) setPeek(false);
  // An answer removes the other options; keyboard focus on one of them moves to the chosen one.
  const chosenRef = useRef<HTMLButtonElement>(null);
  const [seenAnswer, setSeenAnswer] = useState(answer?.key);
  const [refocus, setRefocus] = useState(false);
  if (answer?.key !== seenAnswer) {
    setSeenAnswer(answer?.key);
    const focused = document.activeElement;
    setRefocus(
      !!answer &&
        focused instanceof HTMLButtonElement &&
        focused.hasAttribute('aria-pressed') &&
        !!cardRef.current?.contains(focused)
    );
  }
  useLayoutEffect(() => {
    if (!refocus) return;
    setRefocus(false);
    chosenRef.current?.focus({ preventScroll: true });
  }, [refocus]);

  const canAnswer =
    !readOnly &&
    !passive &&
    !!room &&
    isConfirmedMatrixEventId(eventId) &&
    !isTrustedMindroomAgent(viewerId, viewerId, room);
  usePauseAnimationWhenHidden(cardRef, !answer && canAnswer);
  const answererName =
    answer && answer.senderId !== viewerId
      ? ((room && getMemberDisplayName(room, answer.senderId)) ?? answer.senderId)
      : undefined;

  const choose = (key: string) => {
    if (!room || !eventId) return;
    setPending(true);
    setFailed(false);
    answerQuestion(mx, room, answerThreadId, { ...question, eventId, editId, event: mEvent }, key)
      .then((result) => {
        if (result === 'stale') setFailed(true);
      })
      .catch(() => setFailed(true))
      .finally(() => setPending(false));
  };

  let status: string | undefined;
  if (answer) status = t('mindroomUi.messages.questionCard.answered');
  else if (canAnswer) status = t('mindroomUi.messages.questionCard.waiting');

  // Once answered, the chosen option alone, with the others while they fold or on a peek.
  const options = question.options.filter(
    (option) => !answer || option.key === answer.key || folding || peek
  );

  const recommendation = canAnswer && !answer ? question.recommendedKey : undefined;
  const showShortcut =
    recommendationShortcut &&
    canAnswer &&
    recommendation !== undefined &&
    !pending &&
    !!getLinkedQuestionSource(room, mEvent, eventId);

  const optionsRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const list = optionsRef.current;
    if (!list || recommendation === undefined || typeof ResizeObserver === 'undefined')
      return undefined;
    const touch = typeof matchMedia === 'function' ? matchMedia(css.touchOnly) : undefined;
    const measure = () => {
      if (touch?.matches) {
        list.toggleAttribute('data-question-stacked', true);
        return;
      }
      // Always test the compact layout; measuring the stacked result would keep it stacked
      // even after the pane grows. Both writes happen before the browser paints.
      list.removeAttribute('data-question-stacked');
      const stacked =
        list.firstElementChild?.getBoundingClientRect().top !==
        list.lastElementChild?.getBoundingClientRect().top;
      const wrapped = Array.from(list.querySelectorAll(`.${css.Label}`)).some(
        (label) =>
          label.getBoundingClientRect().height > parseFloat(getComputedStyle(label).lineHeight) + 1
      );
      list.toggleAttribute('data-question-stacked', stacked || wrapped);
    };
    const observer = new ResizeObserver(measure);
    observer.observe(list);
    touch?.addEventListener('change', measure);
    measure();
    return () => {
      observer.disconnect();
      touch?.removeEventListener('change', measure);
      list.removeAttribute('data-question-stacked');
    };
  }, [question, recommendation]);

  return (
    <section
      ref={cardRef}
      className={css.Card}
      aria-label={t('mindroomUi.messages.questionCard.title')}
      data-question-card={answer ? 'answered' : 'waiting'}
      data-question-answerable={
        recommendationShortcut && canAnswer && !answer ? eventId : undefined
      }
      data-question-room={roomId}
      data-question-asked-at={askedAt}
    >
      {status && (
        <span className={css.VisuallyHidden} data-find-ignore="true">
          {status}
        </span>
      )}
      {showText && (
        <div className={css.Top}>
          <span
            className={classNames(
              css.Mark,
              answer ? css.MarkAnswered : canAnswer && css.MarkWaiting,
              answer && folding && css.MarkPop
            )}
            aria-hidden
          >
            {answer && <Icon size="50" src={Icons.Check} />}
          </span>
          <Text
            size="T400"
            className={classNames(css.Question, answer && css.QuestionAnswered)}
            {...ownDirectionLine}
          >
            {question.text}
          </Text>
        </div>
      )}
      <div
        ref={optionsRef}
        className={classNames(css.Options, recommendation !== undefined && css.SuggestedOptions)}
        data-find-ignore="true"
      >
        {options.map((option) => {
          const chosen = answer?.key === option.key;
          const recommended = recommendation === option.key;
          const face = (
            <span className={css.OptionSlot}>
              <span className={css.OptionFace}>
                <span className={css.Emoji} aria-hidden>
                  {option.key}
                </span>
                <span className={css.OptionContent}>
                  <Text as="span" size="T400" className={css.Label} {...ownDirectionLine}>
                    {option.label}
                  </Text>
                  {recommended && (
                    <span className={css.Recommendation}>
                      <bdi className={css.RecommendedMarker}>
                        {t('mindroomUi.messages.questionCard.recommended')}
                      </bdi>
                      {showShortcut && (
                        <ShortcutHint
                          id="answerRecommendedQuestion"
                          className={css.Keycap}
                          emphasis
                        />
                      )}
                    </span>
                  )}
                </span>
                {chosen && (
                  <span className={css.Chosen}>
                    <Icon size="50" src={Icons.Check} />
                    <span className={css.ChosenText}>
                      {answererName
                        ? t('mindroomUi.messages.questionCard.nameChose', { name: answererName })
                        : t('mindroomUi.messages.questionCard.youChose')}
                    </span>
                  </span>
                )}
              </span>
            </span>
          );
          if (passive)
            return (
              <div key={option.key} className={chosen ? css.OptionChosen : undefined}>
                {face}
              </div>
            );
          return (
            <button
              key={option.key}
              ref={chosen ? chosenRef : undefined}
              type="button"
              className={classNames(
                css.Option,
                recommended && css.Recommended,
                chosen && css.OptionChosen,
                answer && !chosen && !folding && css.OptionPeek
              )}
              data-question-recommended={recommended ? '' : undefined}
              {...shortcutAttributes(
                recommended && showShortcut ? 'answerRecommendedQuestion' : undefined
              )}
              aria-pressed={chosen}
              data-message-disclosure-toggle={chosen ? '' : undefined}
              aria-expanded={chosen ? peek : undefined}
              disabled={answer ? !chosen : !canAnswer || pending}
              onClick={() => (answer ? setPeek((shown) => !shown) : choose(option.key))}
            >
              {face}
            </button>
          );
        })}
      </div>
      {failed && (
        <Text role="alert" size="T200" className={css.Failed} data-find-ignore="true">
          {t('activity.actions.failed')}
        </Text>
      )}
    </section>
  );
}
