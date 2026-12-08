import React, { type ReactNode, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import {
  unknownRunAmounts,
  type ThreadConversationCost,
} from '../../event-store/threads/threadConversationCost';
import { useAppLanguageCode } from '../../i18n/useAppLanguageCode';
import { MICROS_PER_USD, sumAiRunCostMicros, type AiRunInfo } from '../../matrix/protocol/aiRun';
import { formatCostUsd, formatConversationCostUsd } from '../agent-run/aiRunDisplay';
import * as css from './ReplyDetails.css';

// Enough bars to read a long thread's shape without each one shrinking to a hairline.
const MAX_HISTORY_BARS = 40;
const COST_PARTS = [
  ['costUsd', 'mindroomUi.messages.mindroomReplyDetails.direct'],
  ['subagentsCostUsd', 'mindroomUi.messages.mindroomReplyDetails.subagents'],
  ['workflowsCostUsd', 'mindroomUi.messages.mindroomReplyDetails.workflows'],
] as const;

/** Each priced reply's cost as a bar, this reply highlighted, in a window around it for long threads. */
function CostHistory({ threadCost, index }: { threadCost: ThreadConversationCost; index: number }) {
  const { t } = useTranslation();
  const language = useAppLanguageCode();
  // The reply under the pointer, which the caption names in place of this one. It is kept by
  // event ID, because replies can arrive or be redacted while the dialog is open.
  const [pointedId, setPointedId] = useState<string>();
  const { replies, historyComplete } = threadCost;
  const pointedIndex = replies.findIndex((reply) => reply.eventId === pointedId);
  const pointed = pointedIndex < 0 ? undefined : pointedIndex;
  const start = Math.max(
    0,
    Math.min(index - MAX_HISTORY_BARS / 2, replies.length - MAX_HISTORY_BARS)
  );
  const shown = replies.slice(start, start + MAX_HISTORY_BARS);
  const highest = Math.max(...shown.map(({ usd }) => usd));
  // Without older replies the numbers would be wrong, so a reply is named by its cost alone.
  const replyLabel = (position: number) => {
    const reply = replies[position]!;
    const cost = formatConversationCostUsd(reply.usd, !reply.costUnknown, t, language);
    return historyComplete
      ? t('mindroomUi.messages.mindroomReplyDetails.costHistoryBar', { index: position + 1, cost })
      : cost;
  };
  // Reading the bar from the pointer's position lets a finger drag across the bars as a mouse does.
  const point = (event: React.PointerEvent<HTMLOListElement>) => {
    const x = event.clientX;
    const bars = [...event.currentTarget.children].map((bar) => bar.getBoundingClientRect());
    if (!bars.some((bar) => x >= bar.left) || !bars.some((bar) => x <= bar.right)) {
      setPointedId(undefined);
      return;
    }
    // The nearest bar, whichever way the bars run, so right-to-left languages point right too.
    const distance = (bar: DOMRect) => Math.abs(x - (bar.left + bar.right) / 2);
    const offset = bars.reduce(
      (nearest, bar, candidate) => (distance(bar) < distance(bars[nearest]!) ? candidate : nearest),
      0
    );
    setPointedId(shown[offset]!.eventId);
  };
  let caption: string;
  if (pointed !== undefined) caption = replyLabel(pointed);
  else if (historyComplete) {
    caption = t('mindroomUi.messages.mindroomReplyDetails.costHistoryPosition', {
      index: index + 1,
      count: replies.length,
    });
  } else caption = t('mindroomUi.messages.mindroomReplyDetails.thisReply');
  return (
    <div>
      {/* A list, so a screen reader reads each reply's cost without pointing at it. */}
      <ol
        className={css.Bars}
        aria-label={t('mindroomUi.messages.mindroomReplyDetails.costHistory')}
        onPointerDown={point}
        onPointerMove={point}
        onPointerLeave={(event) => {
          // A tap keeps its reply named after the finger lifts.
          if (event.pointerType === 'mouse') setPointedId(undefined);
        }}
        // A finger that starts a vertical scroll on the bars did not mean to point at one.
        onPointerCancel={() => setPointedId(undefined)}
      >
        {shown.map(({ eventId, usd }, offset) => {
          const position = start + offset;
          const place = position < index ? 'earlier' : position === index ? 'current' : 'later';
          return (
            <li
              key={eventId}
              data-position={place}
              data-pointed={position === pointed ? 'true' : undefined}
              aria-current={place === 'current' ? 'true' : undefined}
              className={css.Bar[place]}
              style={{ height: `${Math.max(8, highest > 0 ? (usd / highest) * 100 : 0)}%` }}
            >
              <span className={css.HiddenLabel}>{replyLabel(position)}</span>
            </li>
          );
        })}
      </ol>
      <div className={css.Caption}>
        <span>{caption}</span>
        {/* A long thread shows a window of its replies; the range says which. */}
        {historyComplete && shown.length < replies.length && (
          <span className={css.Range}>
            {start + 1}–{start + shown.length}
          </span>
        )}
      </div>
    </div>
  );
}

export const replyCountLabel = (t: TFunction, count: number, historyComplete?: boolean) =>
  t(
    historyComplete
      ? 'mindroomUi.messages.mindroomReplyDetails.replyCount'
      : 'mindroomUi.messages.mindroomReplyDetails.loadedReplyCount',
    { count }
  );

export function ReplyCostCard({
  info,
  eventId,
  costUnknown,
  threadCost,
  loading,
  retry,
}: {
  info: AiRunInfo;
  eventId?: string;
  costUnknown?: boolean;
  threadCost?: ThreadConversationCost;
  loading: boolean;
  retry?: ReactNode;
}) {
  const { t } = useTranslation();
  const language = useAppLanguageCode();
  const parts = COST_PARTS.flatMap(([field, label]) => {
    const usd = info[field];
    return usd === undefined ? [] : [{ field, label, usd }];
  });
  const onlyPart = parts.length === 1 ? parts[0] : undefined;
  const replyLabel =
    onlyPart && onlyPart.field !== 'costUsd'
      ? t(onlyPart.label)
      : t('mindroomUi.messages.mindroomReplyDetails.thisReply');
  const replyCost =
    onlyPart?.usd ?? sumAiRunCostMicros(parts.map(({ usd }) => usd)) / MICROS_PER_USD;
  const throughReply = eventId ? threadCost?.byEventId.get(eventId) : undefined;
  const index =
    threadCost && eventId ? threadCost.replies.findIndex((reply) => reply.eventId === eventId) : -1;
  const replyCostUnknown = Boolean(
    costUnknown || threadCost?.replies[index]?.costUnknown || unknownRunAmounts(info, {}).cost
  );
  const historyComplete = threadCost?.historyComplete === true;
  const conversationCost =
    throughReply &&
    formatConversationCostUsd(
      throughReply.usd,
      historyComplete && !throughReply.hasUnknownCost,
      t,
      language
    );
  const replyCount = throughReply && replyCountLabel(t, throughReply.replyCount, historyComplete);
  return (
    <section
      className={css.CostCard}
      aria-label={t('mindroomUi.messages.mindroomReplyDetails.cost')}
    >
      <div className={throughReply || loading || retry ? css.CostFigures.two : css.CostFigures.one}>
        <div className={css.CostFigure}>
          <span className={css.CostLabel}>{replyLabel}</span>
          <span className={css.CostValue}>
            {formatConversationCostUsd(replyCost, !replyCostUnknown, t, language)}
          </span>
          {parts.length > 1 &&
            parts.map(({ field, label, usd }) => (
              <span className={css.CostPart} key={field}>
                <span>{t(label)}</span>
                <span className={css.CostPartValue}>{formatCostUsd(usd, language)}</span>
              </span>
            ))}
        </div>
        {(throughReply || loading || retry) && (
          <div className={css.CostFigure}>
            <span className={css.CostLabel}>
              {t('mindroomUi.messages.mindroomReplyDetails.conversationSoFar')}
            </span>
            {loading ? (
              <span role="status">{t('mindroomUi.messages.mindroomReplyDetails.calculating')}</span>
            ) : (
              <>
                {conversationCost && <span className={css.CostValue}>{conversationCost}</span>}
                {throughReply && (
                  <span className={css.CostNote}>
                    {throughReply.hasUnknownCost
                      ? t('mindroomUi.messages.mindroomReplyDetails.someSpendUnknown', {
                          replies: replyCount,
                        })
                      : replyCount}
                  </span>
                )}
                {retry}
              </>
            )}
          </div>
        )}
      </div>
      {!loading && threadCost && index >= 0 && threadCost.replies.length > 1 && (
        <CostHistory threadCost={threadCost} index={index} />
      )}
    </section>
  );
}
