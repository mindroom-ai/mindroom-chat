import { useId, useState } from 'react';
import {
  IconArrowUpRight,
  IconCalendar,
  IconChevronDown,
  IconChevronRight,
  IconCircleX,
  IconEyeOff,
  IconFileSearch,
  IconGitFork,
  IconMail,
  IconPencil,
  IconShieldCheck,
  IconTerminal2,
  IconTool,
} from '@tabler/icons-react';
import { useTranslation } from 'react-i18next';
import { useAppLanguageCode } from '../i18n/useAppLanguageCode';
import { useMinuteClock } from '../lib/hooks/useMinuteClock';
import { revealDirectionControls } from '../ui/directional';
import { KitButton } from '../ui/kit/Button';
import { AgentActionStatusBadge } from './AgentActionStatusBadge';
import {
  actionHeadline,
  auditToolNameKey,
  localDay,
  timelineDays,
} from './agentActionTimelineModel';
import { isPendingApprovalAction, isRedactedAction, type AgentAction } from './agentAuditTypes';
import type { useAgentActionContext } from './useAgentActionContext';
import { useAgentActionJump } from './useAgentActionJump';
import * as css from './agentAudit.css';

type TimelineProps = ReturnType<typeof useAgentActionContext> & {
  items: AgentAction[];
  everyCall: boolean;
  openDetail: (action: AgentAction, opener: HTMLElement) => void;
};

type RowProps = {
  action: AgentAction;
  everyCall: boolean;
  context?: ReturnType<TimelineProps['getContext']>;
  time: Intl.DateTimeFormat;
  callTime?: Intl.DateTimeFormat;
  openDetail: TimelineProps['openDetail'];
  jump?: ReturnType<typeof useAgentActionJump>;
  calls?: AgentAction[];
};

function actionIcon(action: AgentAction) {
  if (isRedactedAction(action)) return [IconEyeOff, 'quiet'] as const;
  if (action.status === 'failed') return [IconCircleX, 'critical'] as const;
  if (action.category === 'approval') return [IconShieldCheck, 'warning'] as const;
  if (action.category === 'external_write') return [IconPencil, 'primary'] as const;
  if (action.category === 'schedule') return [IconCalendar, 'quiet'] as const;
  if (action.category === 'delegation') return [IconGitFork, 'quiet'] as const;
  switch (auditToolNameKey(action.tool_name ?? '')) {
    case 'runCommand':
      return [IconTerminal2, 'quiet'] as const;
    case 'readEmail':
    case 'sendEmail':
      return [IconMail, 'quiet'] as const;
    case 'readCalendar':
    case 'changeCalendar':
    case 'schedule':
    case 'useScheduler':
      return [IconCalendar, 'quiet'] as const;
    case 'readFile':
    case 'searchFiles':
    case 'browseFiles':
      return [IconFileSearch, 'quiet'] as const;
    default:
      return [IconTool, 'quiet'] as const;
  }
}

function ActionRow({
  action,
  everyCall,
  context,
  time,
  callTime = time,
  openDetail,
  jump,
  calls,
}: RowProps) {
  const { t } = useTranslation();
  const callsId = useId();
  const headlineId = useId();
  const [expanded, setExpanded] = useState(false);
  const [Icon, tone] = actionIcon(action);
  const when = time.format(new Date(action.timestamp));
  const headline = everyCall
    ? revealDirectionControls(action.summary)
    : actionHeadline(action, calls?.length ?? 1, t);
  const agent = context ? action.agent_name : undefined;
  const review = !!action.event_id && isPendingApprovalAction(action);
  const jumpLabel = review
    ? 'featureUi.agentAudit.timeline.review'
    : action.thread_id
      ? 'thread.chip'
      : action.event_id
        ? 'featureUi.savedMessages.message'
        : 'featureUi.agentAudit.room';
  return (
    <li className={css.TimelineItem}>
      <div className={css.ActionRow}>
        {/* eslint-disable-next-line mindroom/no-raw-button -- The marker-aligned row expands grouped calls or receives focus back from the detail dialog. */}
        <button
          type="button"
          className={css.ActionButton}
          aria-expanded={calls ? expanded : undefined}
          aria-controls={calls && expanded ? callsId : undefined}
          aria-haspopup={calls ? undefined : 'dialog'}
          onClick={(event) =>
            calls ? setExpanded(!expanded) : openDetail(action, event.currentTarget)
          }
        >
          <span className={css.Marker} data-tone={tone} aria-hidden>
            <Icon size={17} stroke={1.8} />
          </span>
          <span className={css.ActionText}>
            <span id={headlineId} className={css.Headline}>
              <span>
                {agent && (
                  <>
                    <strong>
                      <bdi>{revealDirectionControls(agent)}</bdi>
                    </strong>
                    <span className={css.Dot} aria-hidden>
                      {' '}
                      ·{' '}
                    </span>
                  </>
                )}
                <bdi>{headline}</bdi>
              </span>
              {calls && <IconChevronDown className={css.ExpandMark} size={14} aria-hidden />}
            </span>
            {(context?.room || (everyCall && action.tool_name)) && (
              <span className={css.Context}>
                {context?.room && <bdi>{revealDirectionControls(context.room)}</bdi>}
                {context?.title && (
                  <>
                    {' '}
                    <IconChevronRight size={12} className={css.ContextChevron} aria-hidden />{' '}
                    <bdi className={css.ThreadTitle}>{revealDirectionControls(context.title)}</bdi>
                  </>
                )}
                {everyCall && action.tool_name && (
                  <>
                    {context?.room && <span aria-hidden> · </span>}
                    <bdi className={css.ToolName}>{revealDirectionControls(action.tool_name)}</bdi>
                  </>
                )}
              </span>
            )}
          </span>
          <span className={css.ActionMeta}>
            <span className={css.ActionTags}>
              <AgentActionStatusBadge action={action} quietCompleted={!everyCall} />
              {(everyCall || action.category === 'external_write') && (
                <span>{t(`featureUi.agentAudit.categories.${action.category}`)}</span>
              )}
            </span>
            <time className={css.ActionTime} dateTime={action.timestamp}>
              {when}
            </time>
          </span>
        </button>
        {jump && context?.canJump && (
          <KitButton
            size="sm"
            tone={review ? 'primary' : 'neutral'}
            fill={review ? 'Soft' : 'None'}
            className={css.Jump}
            aria-describedby={headlineId}
            onClick={() => jump(action)}
            after={<IconArrowUpRight size={14} aria-hidden className={css.JumpArrow} />}
          >
            <span className={css.JumpLabel}>{t(jumpLabel)}</span>
          </KitButton>
        )}
      </div>
      {calls && expanded && (
        // eslint-disable-next-line jsx-a11y/no-redundant-roles
        <ul id={callsId} role="list" aria-labelledby={headlineId} className={css.Calls}>
          {calls.map((call) => (
            <ActionRow
              key={call.action_id}
              action={call}
              everyCall={false}
              time={callTime}
              openDetail={openDetail}
            />
          ))}
        </ul>
      )}
    </li>
  );
}

export function AgentActionTimeline({
  items,
  everyCall,
  getContext,
  isTargetRedacted,
  openDetail,
}: TimelineProps) {
  const { t } = useTranslation();
  const language = useAppLanguageCode();
  const jump = useAgentActionJump(isTargetRedacted);
  const callTime = new Intl.DateTimeFormat(language, { timeStyle: 'medium' });
  const time = everyCall ? callTime : new Intl.DateTimeFormat(language, { timeStyle: 'short' });
  const dateLabel = new Intl.DateTimeFormat(language, { dateStyle: 'long' });
  const today = new Date(useMinuteClock());
  const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);
  return (
    <div className={css.Timeline}>
      {timelineDays(items, everyCall).map(({ date, rows }) => (
        <div key={date}>
          <h2 className={css.Day}>
            {date === localDay(today)
              ? t('activity.days.today')
              : date === localDay(yesterday)
                ? t('activity.days.yesterday')
                : dateLabel.format(date)}
          </h2>
          {/* Keep list semantics in Safari VoiceOver when list-style is none. */}
          {/* eslint-disable-next-line jsx-a11y/no-redundant-roles */}
          <ul role="list" className={css.List}>
            {rows.map((calls) => (
              <ActionRow
                key={calls[0].action_id}
                action={calls[0]}
                everyCall={everyCall}
                context={getContext(calls[0])}
                time={time}
                callTime={callTime}
                openDetail={openDetail}
                jump={jump}
                calls={calls.length > 1 ? calls : undefined}
              />
            ))}
          </ul>
        </div>
      ))}
    </div>
  );
}
