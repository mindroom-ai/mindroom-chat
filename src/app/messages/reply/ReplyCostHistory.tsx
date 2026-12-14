import { type PointerEvent, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { ThreadConversationCost } from '../../event-store/threads/threadConversationCost';
import { useAppLanguageCode } from '../../i18n/useAppLanguageCode';
import { formatConversationCostUsd } from '../agent-run/aiRunDisplay';
import * as css from './ReplyDetails.css';

// Enough bars to read a long thread's shape without each one shrinking to a hairline.
const MAX_HISTORY_BARS = 40;

/** Each priced reply's cost as a bar, this reply highlighted, in a window around it for long threads. */
export function ReplyCostHistory({
  threadCost,
  index,
}: {
  threadCost: ThreadConversationCost;
  index: number;
}) {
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
  const point = (event: PointerEvent<HTMLOListElement>) => {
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
      {/* Keep list semantics in Safari VoiceOver when list-style is none. */}
      {/* eslint-disable-next-line jsx-a11y/no-redundant-roles */}
      <ol
        role="list"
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
        <span className={css.ChartTitle}>
          {t('mindroomUi.messages.mindroomReplyDetails.costByReply')}
        </span>
        <span className={css.ChartReading}>
          <bdi>{caption}</bdi>
          {/* A long thread shows a window of its replies; the range says which. */}
          {historyComplete && shown.length < replies.length && (
            <bdi className={css.Range}>
              {start + 1}–{start + shown.length}
            </bdi>
          )}
        </span>
      </div>
    </div>
  );
}
