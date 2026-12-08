import { ReactNode, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Text } from 'folds';
import { useAppLanguageCode } from '../../i18n/useAppLanguageCode';
import { ProviderModelIcon } from '../../ui/ProviderModelIcon';
import { IconTooltip } from '../../ui/IconTooltip';
import type { ThreadConversationCost } from '../../event-store/threads/threadConversationCost';
import { useThreadConversationCost } from '../../event-store/threads/useThreadConversationCost';
import type { AiRunInfo } from '../../matrix/protocol/aiRun';
import {
  formatAiRunCompactNumber,
  formatAiRunNumber,
  formatAiRunPercentage,
  formatAiRunTimeToFirstToken,
  formatAiRunTokensPerSecond,
  getAiRunContextBarSegments,
  getAiRunContextLabel,
  getAiRunTokenCountParts,
  getAiRunTokenParts,
  isFlaggedAiRunStatus,
} from '../agent-run/aiRunDisplay';
import { getAiRunCompactModelLabel } from '../../matrix/protocol/aiRunModelLabel';
import * as segmented from '../../ui/styles/Segmented.css';
import * as css from './ReplyDetails.css';
import { ReplyCostCard, replyCountLabel } from './ReplyCostCard';
import { ReplyTechnicalDetails } from './ReplyTechnicalDetails';

function Section({
  title,
  value,
  action,
  children,
}: {
  title: string;
  value?: string;
  /** A control in place of the value. */
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className={css.Section}>
      <div className={css.SectionHeader}>
        <Text as="h3" size="L400" priority="300">
          {title}
        </Text>
        {value && (
          <Text size="T200" className={css.HeaderValue}>
            {value}
          </Text>
        )}
        {action}
      </div>
      {children}
    </section>
  );
}

type MeterPart = {
  key: keyof typeof css.Segment;
  label: string;
  tokens: number;
  percentage: number;
};

/**
 * A bar split into parts, each naming its tokens and share on hover. A bar without a legend
 * names its parts to screen readers itself.
 */
function Meter({ parts, legend = false }: { parts: MeterPart[]; legend?: boolean }) {
  const language = useAppLanguageCode();
  const amount = (part: MeterPart) =>
    `${formatAiRunNumber(part.tokens, language)} · ${formatAiRunPercentage(
      part.percentage,
      language
    )}`;
  return (
    <div
      className={css.Meter}
      aria-hidden={legend || undefined}
      role={legend ? undefined : 'img'}
      aria-label={
        legend ? undefined : parts.map((part) => `${part.label} ${amount(part)}`).join(', ')
      }
    >
      {parts.map((part) => (
        <IconTooltip key={part.key} label={part.label} hint={amount(part)} position="Top">
          {(triggerRef) => (
            <span
              ref={triggerRef}
              className={css.Segment[part.key]}
              style={{ width: `${part.percentage}%` }}
            />
          )}
        </IconTooltip>
      ))}
    </div>
  );
}

const TOKEN_VIEWS = ['thisReply', 'conversation'] as const;

/** What this reply's tokens, or in a thread the conversation's through it, were spent on. */
function Tokens({
  info,
  eventId,
  threadCost,
}: {
  info: AiRunInfo;
  eventId?: string;
  threadCost?: ThreadConversationCost;
}) {
  const { t } = useTranslation();
  const language = useAppLanguageCode();
  const [view, setView] = useState<(typeof TOKEN_VIEWS)[number]>('thisReply');
  const throughReply = eventId ? threadCost?.tokensByEventId.get(eventId) : undefined;
  const reply = getAiRunTokenParts(info, t);
  const conversation = throughReply && getAiRunTokenCountParts(throughReply.counts, t);
  if (!reply) return null;
  const tokens = view === 'conversation' && conversation ? conversation : reply;
  const complete =
    tokens === reply || (!!threadCost?.historyComplete && !throughReply?.hasUnknownUsage);
  // The conversation's sums read short, but a lower bound stays exact: a rounded-up short count
  // would claim more than was counted.
  const amount = (count: number) =>
    tokens === reply || !complete
      ? formatAiRunNumber(count, language)
      : formatAiRunCompactNumber(count, language);
  let label = t('mindroomUi.messages.mindroomReplyDetails.thisReply');
  if (tokens !== reply && throughReply) {
    const replies = replyCountLabel(t, throughReply.replyCount, threadCost?.historyComplete);
    label = `${t('mindroomUi.messages.mindroomReplyDetails.conversationSoFar')} · ${replies}`;
  }
  const total = amount(tokens.total);
  return (
    <Section
      title={t('mindroomUi.messages.mindroomReplyDetails.tokens')}
      action={
        conversation && (
          // Two toggle buttons rather than a radio group, which would owe roving focus and arrow keys.
          <div
            className={segmented.Segments}
            role="group"
            aria-label={t('mindroomUi.messages.mindroomReplyDetails.tokens')}
          >
            {TOKEN_VIEWS.map((id) => (
              <button
                key={id}
                type="button"
                aria-pressed={view === id}
                className={segmented.Segment}
                onClick={() => setView(id)}
              >
                {t(`mindroomUi.messages.mindroomReplyDetails.${id}`)}
              </button>
            ))}
          </div>
        )
      }
    >
      <Text as="div" size="T200" className={css.TokenTotal}>
        <Text as="span" size="T200" priority="300">
          {label}
        </Text>
        <span className={css.HeaderValue}>
          {complete
            ? total
            : t('mindroomUi.messages.mindroomReplyDetails.atLeastCost', { cost: total })}
        </span>
      </Text>
      <Meter parts={tokens.parts} legend />
      <ul className={css.Legend}>
        {tokens.parts.map((part) => (
          <Text as="li" key={part.key} size="T200" className={css.LegendItem}>
            <span className={css.Swatch[part.key]} aria-hidden />
            <Text as="span" size="T200" priority="300">
              {part.label}
            </Text>{' '}
            {amount(part.tokens)}
          </Text>
        ))}
      </ul>
    </Section>
  );
}

function ContextWindow({ info }: { info: AiRunInfo }) {
  const { t } = useTranslation();
  const language = useAppLanguageCode();
  const usage = getAiRunContextLabel(info, t, language);
  if (!usage) return null;
  const segments = getAiRunContextBarSegments(info, t);
  return (
    <Section title={t('mindroomUi.messages.mindroomReplyDetails.contextWindow')} value={usage}>
      {/* The bar's track is the unused part of the window. */}
      {segments && <Meter parts={segments} />}
    </Section>
  );
}

function Activity({ info }: { info: AiRunInfo }) {
  const { t } = useTranslation();
  const language = useAppLanguageCode();
  const firstToken = formatAiRunTimeToFirstToken(info.timeToFirstToken);
  const speed = formatAiRunTokensPerSecond(info.outputTokensPerSecond, language);
  if (info.toolCount === undefined && !firstToken && !speed) return null;
  return (
    <Text as="div" size="T200" priority="300" className={css.Meta}>
      {info.toolCount !== undefined && (
        <span>
          {t('mindroomUi.messages.mindroomReplyDetails.toolCallCount', { count: info.toolCount })}
        </span>
      )}
      {firstToken && (
        <span>
          {t('mindroomUi.messages.mindroomReplyDetails.timeToFirstToken')}{' '}
          <span className={css.MetaValue}>{firstToken}</span>
        </span>
      )}
      {speed && (
        <span>
          {t('mindroomUi.messages.mindroomReplyDetails.speed')}{' '}
          <bdi dir="ltr" className={css.MetaValue}>
            {speed}
          </bdi>
        </span>
      )}
    </Text>
  );
}

const STATUS_LABEL_KEYS = {
  error: 'mindroomUi.messages.mindroomReplyDetails.failed',
  cancelled: 'mindroomUi.messages.mindroomReplyDetails.stopped',
} as const;

/**
 * What a MindRoom reply ran on, what it and the conversation cost, and what it used.
 * Keep any new rendered section in sync with `hasRenderableAiRunDetails` in `../agent-run/aiRunDisplay.ts`.
 */
export function ReplyDetails({
  info,
  eventId,
  costUnknown,
}: {
  info: AiRunInfo;
  eventId?: string;
  costUnknown?: boolean;
}) {
  const { t } = useTranslation();
  const showCost =
    info.costUsd !== undefined ||
    info.subagentsCostUsd !== undefined ||
    info.workflowsCostUsd !== undefined;
  const {
    cost: threadCost,
    status: historyStatus,
    retry: retryHistory,
  } = useThreadConversationCost(showCost || !!getAiRunTokenParts(info, t));
  const loading = historyStatus === 'loading';
  const retry = historyStatus === 'failed' && retryHistory && (
    <button type="button" className={segmented.Segment} onClick={retryHistory}>
      {t('mindroomUi.messages.mindroomReplyDetails.retryHistory')}
    </button>
  );
  const modelLabel = getAiRunCompactModelLabel(info);
  const modelSource = [info.modelProvider, info.modelId].filter(Boolean).join(' · ');
  const status = info.status?.toLowerCase();

  return (
    <div className={css.Body}>
      {(modelLabel || isFlaggedAiRunStatus(status)) && (
        <div className={css.Lead}>
          {modelLabel && (
            <span className={css.Tile}>
              <ProviderModelIcon provider={info.modelProvider} id={info.modelId} size={20} />
            </span>
          )}
          <div className={css.ModelName}>
            {modelLabel && (
              <Text size="T400" truncate>
                <b>{modelLabel}</b>
              </Text>
            )}
            {modelSource && (
              <Text size="T200" priority="300" className={css.ModelSource}>
                {modelSource}
              </Text>
            )}
          </div>
          {isFlaggedAiRunStatus(status) && (
            <span className={css.Status[status]}>{t(STATUS_LABEL_KEYS[status])}</span>
          )}
        </div>
      )}
      {showCost ? (
        <ReplyCostCard
          info={info}
          eventId={eventId}
          costUnknown={costUnknown}
          threadCost={threadCost}
          loading={loading}
          retry={retry}
        />
      ) : loading ? (
        <span role="status">{t('mindroomUi.messages.mindroomReplyDetails.calculating')}</span>
      ) : (
        retry
      )}
      <Tokens info={info} eventId={eventId} threadCost={loading ? undefined : threadCost} />
      <ContextWindow info={info} />
      <Activity info={info} />
      <ReplyTechnicalDetails info={info} />
    </div>
  );
}
