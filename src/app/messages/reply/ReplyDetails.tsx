import { type ReactNode, useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import classNames from 'classnames';
import { Text } from 'folds';
import {
  unknownRunAmounts,
  type ThreadConversationCost,
} from '../../event-store/threads/threadConversationCost';
import { useThreadConversationCost } from '../../event-store/threads/useThreadConversationCost';
import { useAppLanguageCode } from '../../i18n/useAppLanguageCode';
import { MICROS_PER_USD, sumAiRunCostMicros, type AiRunInfo } from '../../matrix/protocol/aiRun';
import { getAiRunCompactModelLabel } from '../../matrix/protocol/aiRunModelLabel';
import { IconTooltip } from '../../ui/IconTooltip';
import { KitButton } from '../../ui/kit/Button';
import { ProviderModelIcon } from '../../ui/ProviderModelIcon';
import {
  formatAiRunCompactNumber,
  formatAiRunNumber,
  formatAiRunPercentage,
  formatAiRunTimeToFirstToken,
  formatAiRunTokensPerSecond,
  formatConversationCostUsd,
  formatCostUsd,
  getAiRunContextBarSegments,
  getAiRunContextLabel,
  getAiRunTokenCountParts,
  getAiRunTokenParts,
  isFlaggedAiRunStatus,
} from '../agent-run/aiRunDisplay';
import * as css from './ReplyDetails.css';
import { ReplyCostHistory } from './ReplyCostHistory';
import { ReplyTechnicalDetails } from './ReplyTechnicalDetails';

const DETAILS = 'mindroomUi.messages.mindroomReplyDetails';
const COST_PARTS = [
  ['costUsd', 'direct'],
  ['subagentsCostUsd', 'subagents'],
  ['workflowsCostUsd', 'workflows'],
] as const;

type MeterPart = {
  key: keyof typeof css.Segment;
  label: string;
  tokens: number;
  percentage: number;
};

const partHint = (part: MeterPart, language: string) =>
  `${formatAiRunNumber(part.tokens, language)} · ${formatAiRunPercentage(part.percentage, language)}`;

/** The legend names the token parts to screen readers; the context bar names its own. */
function Meter({ parts, legend = false }: { parts: MeterPart[]; legend?: boolean }) {
  const language = useAppLanguageCode();
  const [touchedKey, setTouchedKey] = useState<MeterPart['key']>();
  const touched = parts.find(({ key }) => key === touchedKey);
  return (
    <>
      <div
        className={css.Meter}
        aria-hidden={legend || undefined}
        role={legend ? undefined : 'img'}
        aria-label={
          legend
            ? undefined
            : parts.map((part) => `${part.label} ${partHint(part, language)}`).join(', ')
        }
      >
        {parts.map((part) => (
          <IconTooltip
            key={part.key}
            label={part.label}
            hint={partHint(part, language)}
            position="Top"
          >
            {(triggerRef) => (
              <span
                ref={triggerRef}
                className={css.Segment[part.key]}
                style={{ inlineSize: `${part.percentage}%` }}
                onPointerUp={(event) => {
                  if (event.pointerType === 'touch')
                    setTouchedKey(touchedKey === part.key ? undefined : part.key);
                }}
              />
            )}
          </IconTooltip>
        ))}
      </div>
      {touched && (
        <Text size="T200" priority="300" aria-hidden>
          {touched.label} <bdi>{partHint(touched, language)}</bdi>
        </Text>
      )}
    </>
  );
}

function TokenBreakdown({ parts, compact }: { parts: MeterPart[]; compact?: boolean }) {
  const language = useAppLanguageCode();
  return (
    <div className={css.Section}>
      <Meter parts={parts} legend />
      {/* Keep list semantics in Safari VoiceOver when list-style is none. */}
      {/* eslint-disable-next-line jsx-a11y/no-redundant-roles */}
      <ul role="list" className={css.Rows}>
        {parts.map((part) => (
          <Text
            as="li"
            key={part.key}
            size="T200"
            className={css.BreakdownRow}
            aria-label={`${part.label} ${partHint(part, language)}`}
          >
            <span className={css.Swatch[part.key]} aria-hidden />
            <Text as="span" size="T200" priority="300">
              {part.label}
            </Text>{' '}
            <bdi className={css.Number}>
              {compact
                ? formatAiRunCompactNumber(part.tokens, language)
                : formatAiRunNumber(part.tokens, language)}
            </bdi>
          </Text>
        ))}
      </ul>
    </div>
  );
}

function Metric({ label, value, note }: { label: string; value: string; note?: ReactNode }) {
  return (
    <div className={css.Metric}>
      <Text as="dt" size="T200" priority="300">
        {label}
      </Text>
      <dd className={css.MetricReading}>
        <span className={css.MetricValue}>
          <bdi>{value}</bdi>
        </span>
        {note && (
          <Text as="span" size="T200" priority="300">
            {note}
          </Text>
        )}
      </dd>
    </div>
  );
}

const replyCountLabel = (t: TFunction, count: number, historyComplete: boolean) =>
  t(historyComplete ? `${DETAILS}.replyCount` : `${DETAILS}.loadedReplyCount`, { count });

function Conversation({
  threadCost,
  eventId,
  index,
  loading,
  retry,
}: {
  threadCost?: ThreadConversationCost;
  eventId: string;
  index: number;
  loading: boolean;
  retry?: () => void;
}) {
  const { t } = useTranslation();
  const language = useAppLanguageCode();
  const headingId = useId();
  const cost = loading ? undefined : threadCost?.byEventId.get(eventId);
  const usage = loading ? undefined : threadCost?.tokensByEventId.get(eventId);
  const tokens = usage && getAiRunTokenCountParts(usage.counts, t);
  const historyComplete = threadCost?.historyComplete === true;
  const hasHistory = !loading && threadCost && index >= 0 && threadCost.replies.length > 1;
  if (!loading && !retry && !cost && !tokens && !hasHistory) return null;

  const usageComplete = historyComplete && !usage?.hasUnknownUsage;
  const tokenTotal =
    tokens &&
    (usageComplete
      ? formatAiRunCompactNumber(tokens.total, language)
      : t(`${DETAILS}.atLeastCost`, { cost: formatAiRunNumber(tokens.total, language) }));
  const costCount = cost && replyCountLabel(t, cost.replyCount, historyComplete);
  const tokenCount = usage && replyCountLabel(t, usage.replyCount, historyComplete);
  return (
    <section className={classNames(css.Section, css.Conversation)} aria-labelledby={headingId}>
      <div className={css.SectionHeader}>
        <Text as="h3" size="L400" id={headingId}>
          {t(`${DETAILS}.conversation`)}
        </Text>
        <Text as="span" size="T200" priority="300">
          {t(`${DETAILS}.throughThisReply`)}
        </Text>
      </div>
      {(cost || tokenTotal) && (
        <dl className={css.Metrics}>
          {cost && (
            <Metric
              label={t(`${DETAILS}.cost`)}
              value={formatConversationCostUsd(
                cost.usd,
                historyComplete && !cost.hasUnknownCost,
                t,
                language
              )}
              note={
                cost.hasUnknownCost
                  ? t(`${DETAILS}.someSpendUnknown`, { replies: costCount })
                  : costCount
              }
            />
          )}
          {tokenTotal && (
            <Metric
              label={t(`${DETAILS}.tokens`)}
              value={tokenTotal}
              note={
                usage?.hasUnknownUsage
                  ? t(`${DETAILS}.someUsageUnknown`, { replies: tokenCount })
                  : tokenCount
              }
            />
          )}
        </dl>
      )}
      {hasHistory && <ReplyCostHistory threadCost={threadCost} index={index} />}
      {tokens && (
        <details className={css.Disclosure}>
          <Text as="summary" size="T200" priority="300" className={css.Summary}>
            {t(`${DETAILS}.tokenBreakdown`)}
          </Text>
          <TokenBreakdown parts={tokens.parts} compact={usageComplete} />
        </details>
      )}
      {loading && (
        <Text as="span" size="T200" role="status">
          {t(`${DETAILS}.calculating`)}
        </Text>
      )}
      {retry && (
        <div>
          <KitButton size="sm" fill="None" onClick={retry}>
            {t(`${DETAILS}.retryHistory`)}
          </KitButton>
        </div>
      )}
    </section>
  );
}

function ContextWindow({ info }: { info: AiRunInfo }) {
  const { t } = useTranslation();
  const language = useAppLanguageCode();
  const usage = getAiRunContextLabel(info, t, language);
  if (!usage) return null;
  const segments = getAiRunContextBarSegments(info, t);
  return (
    <section className={classNames(css.Section, css.Separated)}>
      <div className={css.SectionHeader}>
        <Text as="h3" size="L400">
          {t(`${DETAILS}.contextWindow`)}
        </Text>
        <Text as="span" size="T200" priority="300">
          {t(`${DETAILS}.finalRequestOnly`)}
        </Text>
      </div>
      <Text as="span" size="T200" className={css.ContextUsage}>
        {usage}
      </Text>
      {segments && <Meter parts={segments} />}
    </section>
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
          <bdi className={css.MetaValue}>{firstToken}</bdi>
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

/** Keep rendered fields in sync with hasRenderableAiRunDetails. */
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
  const language = useAppLanguageCode();
  const replyHeadingId = useId();
  const parts = COST_PARTS.flatMap(([field, label]) => {
    const usd = info[field];
    return usd === undefined ? [] : [{ field, label, usd }];
  });
  const tokens = getAiRunTokenParts(info, t);
  const hasUsage = parts.length > 0 || !!tokens;
  const {
    cost: threadCost,
    status: historyStatus,
    retry,
  } = useThreadConversationCost(!!eventId && hasUsage);
  const index =
    eventId && hasUsage
      ? (threadCost?.replies.findIndex((reply) => reply.eventId === eventId) ?? -1)
      : -1;
  const replyCostUnknown =
    costUnknown || threadCost?.replies[index]?.costUnknown || unknownRunAmounts(info, {}).cost;
  const onlyPart = parts.length === 1 ? parts[0] : undefined;
  const costNote =
    onlyPart && onlyPart.field !== 'costUsd' ? t(`${DETAILS}.${onlyPart.label}`) : undefined;
  const replyCost =
    onlyPart?.usd ?? sumAiRunCostMicros(parts.map(({ usd }) => usd)) / MICROS_PER_USD;
  const modelLabel = getAiRunCompactModelLabel(info);
  const modelSource = [info.modelProvider, info.modelId].filter(Boolean).join(' · ');
  const status = info.status?.toLowerCase();

  return (
    <div className={css.Body}>
      {(modelLabel || isFlaggedAiRunStatus(status)) && (
        <div className={css.Lead}>
          {modelLabel && (
            <>
              <span className={css.Tile}>
                <ProviderModelIcon provider={info.modelProvider} id={info.modelId} size={20} />
              </span>
              <div className={css.ModelName}>
                <Text size="T400">
                  <b>{modelLabel}</b>
                </Text>
                {modelSource && (
                  <Text size="T200" priority="300">
                    <bdi>{modelSource}</bdi>
                  </Text>
                )}
              </div>
            </>
          )}
          {isFlaggedAiRunStatus(status) && (
            <span className={css.Status[status]}>{t(STATUS_LABEL_KEYS[status])}</span>
          )}
        </div>
      )}
      {hasUsage && (
        <section className={css.Section} aria-labelledby={replyHeadingId}>
          <Text as="h3" size="L400" id={replyHeadingId}>
            {t(`${DETAILS}.thisReply`)}
          </Text>
          <dl className={css.Metrics}>
            {parts.length > 0 && (
              <Metric
                label={t(`${DETAILS}.cost`)}
                value={formatConversationCostUsd(replyCost, !replyCostUnknown, t, language)}
                note={costNote}
              />
            )}
            {tokens && (
              <Metric
                label={t(`${DETAILS}.tokens`)}
                value={formatAiRunNumber(tokens.total, language)!}
              />
            )}
          </dl>
          {parts.length > 1 && (
            <dl className={css.Rows}>
              {parts.map(({ field, label, usd }) => (
                <div className={classNames(css.BreakdownRow, css.CostPart)} key={field}>
                  <Text as="dt" size="T200" priority="300">
                    {t(`${DETAILS}.${label}`)}
                  </Text>
                  <Text as="dd" size="T200">
                    <bdi className={css.Number}>{formatCostUsd(usd, language)}</bdi>
                  </Text>
                </div>
              ))}
            </dl>
          )}
          {tokens && (
            <>
              <Text as="p" size="T200" priority="300">
                {t(`${DETAILS}.tokensAcrossRequests`)}
              </Text>
              <TokenBreakdown parts={tokens.parts} />
            </>
          )}
        </section>
      )}
      <ContextWindow info={info} />
      <Activity info={info} />
      {eventId && hasUsage && (
        <Conversation
          threadCost={threadCost}
          eventId={eventId}
          index={index}
          loading={historyStatus === 'loading'}
          retry={historyStatus === 'failed' ? retry : undefined}
        />
      )}
      <ReplyTechnicalDetails info={info} />
    </div>
  );
}
