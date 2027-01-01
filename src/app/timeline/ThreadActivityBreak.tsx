import { useId, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon, Icons } from 'folds';
import { useAppLanguageCode } from '../i18n/useAppLanguageCode';
import { formatWorkDuration } from '../lib/time';
import { getContentToolTraceEvents } from '../matrix/protocol/toolTrace';
import { Time } from '../messages/Time';
import { TriggerWakeDetails } from '../messages/TriggerWakeMarker';
import { WorkflowRunCard } from '../messages/workflow-run/WorkflowRunCard';
import { workflowRunHeading } from '../messages/workflow-run/workflowRunLabels';
import { useHour24Clock } from '../preferences/useHour24Clock';
import { revealDirectionControls } from '../ui/directional';
import { useRevealOnOpen } from '../ui/disclosureReveal';
import { KitButton } from '../ui/kit/Button';
import { DISCLOSURE_KEY_PREFIX, usePersistedDisclosure } from '../ui/manualExpansionState';
import type { ThreadActivityFoldData, ThreadActivityItem } from './quietUpdateFolds';
import { AuditToolStep, SilentRunAuditCard, summarizeAudit } from './SilentRunAuditCard';
import { TimelineDisclosure } from './TimelineDisclosure';
import * as css from './ThreadActivityBreak.css';

const KEY = 'mindroomUi.messages.threadActivityFold';
const PREFIX = `${DISCLOSURE_KEY_PREFIX}thread-activity:`;
const LIMIT = 10;
const ITEM_TYPE_ENTRIES = [
  ['comment', 'comment'],
  ['review', 'review'],
  ['review_comment', 'reviewComments'],
  ['review_comments', 'reviewComments'],
  ['ci_passing', 'ciPassing'],
  ['merged', 'merged'],
  ['closed', 'closed'],
] as const;
const ITEM_TYPES = new Map<string, (typeof ITEM_TYPE_ENTRIES)[number][1]>(ITEM_TYPE_ENTRIES);
const prSource = ({
  wake: {
    pullRequest: { repo, number },
  },
}: Extract<ThreadActivityItem, { kind: 'pr' }>) => `${repo}#${number}`;

function ActivitySection({
  stateKey,
  label,
  children,
}: {
  stateKey: string;
  label: ReactNode;
  children: ReactNode;
}) {
  const [open, setOpen] = usePersistedDisclosure(`${PREFIX}${stateKey}`);
  const id = useId();
  const button = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const reveal = useRevealOnOpen(open, button, panel);
  return (
    <div>
      {/* eslint-disable-next-line mindroom/no-raw-button -- The full-width compact disclosure has its own wrapping label and inset focus ring. */}
      <button
        ref={button}
        type="button"
        className={css.Row}
        data-message-disclosure-toggle=""
        aria-expanded={open}
        aria-controls={id}
        onClick={() => {
          if (!open) reveal();
          setOpen(!open);
        }}
      >
        <span>{label}</span>
        <Icon size="50" src={open ? Icons.ChevronTop : Icons.ChevronBottom} aria-hidden />
      </button>
      <div id={id} ref={panel} hidden={!open}>
        {open && children}
      </div>
    </div>
  );
}

function ActivityTime({ ts }: { ts: number }) {
  const [hour24Clock] = useHour24Clock();
  return <Time ts={ts} hour24Clock={hour24Clock} compact />;
}

function ActivityDetail({ item }: { item: ThreadActivityItem }) {
  if (item.kind === 'workflow') {
    const { event, eventId, record } = item.candidate;
    return (
      <WorkflowRunCard
        card={record.card}
        sender={record.sender}
        updatedAt={record.receivedAt}
        eventId={eventId}
        roomId={event.getRoomId()!}
        threadId={record.threadId}
        nested
      />
    );
  }
  const { event, wake, reply, run } = item;
  return (
    <>
      <TriggerWakeDetails wake={wake} event={event} roomId={event.getRoomId()} />
      {run && <SilentRunAuditCard {...summarizeAudit(run)} embedded />}
      {reply &&
        (getContentToolTraceEvents(reply.content) ?? []).map((call, index) => (
          <AuditToolStep key={index} call={call} />
        ))}
    </>
  );
}

function ActivityItems({
  items,
  byTime = false,
  direct = false,
}: {
  items: readonly ThreadActivityItem[];
  byTime?: boolean;
  direct?: boolean;
}) {
  const { t } = useTranslation();
  const [showAll, setShowAll] = useState(false);
  return (
    <div className={css.Items}>
      {(showAll ? items : items.slice(-LIMIT)).map((item) => {
        const source = item.kind === 'pr' && byTime && (
          <bdi>{revealDirectionControls(prSource(item))}</bdi>
        );
        const types =
          item.kind === 'pr'
            ? [
                ...new Set(
                  item.wake.pullRequest.itemTypes.map((type) => ITEM_TYPES.get(type) ?? 'other')
                ),
              ]
                .map((type) => t(`${KEY}.itemType.${type}`))
                .join(' · ')
            : byTime && (
                <bdi>
                  {revealDirectionControls(workflowRunHeading(item.candidate.record.card, t))}
                </bdi>
              );
        const label = (
          <>
            <ActivityTime ts={item.ts} />
            {source && <> · {source}</>}
            {types && <> · {types}</>}
          </>
        );
        if (direct || (!byTime && items.length === 1))
          return (
            <div key={item.id}>
              <div className={css.Meta}>{label}</div>
              <ActivityDetail item={item} />
            </div>
          );
        return (
          <ActivitySection key={item.id} stateKey={`item:${item.id}`} label={label}>
            <ActivityDetail item={item} />
          </ActivitySection>
        );
      })}
      {!showAll && items.length > LIMIT && (
        <KitButton type="button" size="sm" fill="None" onClick={() => setShowAll(true)}>
          {t(`${KEY}.showAll`)}
        </KitButton>
      )}
    </div>
  );
}

function ActivityPanel({ fold }: { fold: ThreadActivityFoldData }) {
  const { t } = useTranslation();
  const language = useAppLanguageCode();
  const [hour24Clock] = useHour24Clock();
  const [byTime, setByTime] = usePersistedDisclosure(
    fold.items.map(({ id }) => `${PREFIX}time:${id}`)
  );
  const range = new Intl.DateTimeFormat(language, {
    hour: 'numeric',
    minute: 'numeric',
    hour12: !hour24Clock,
  });
  const sorted = fold.items.toSorted((a, b) => a.ts - b.ts);
  const groups = new Map<string, ThreadActivityItem[]>();
  for (const item of sorted) {
    const source = item.kind === 'pr' ? prSource(item) : '';
    const group = groups.get(source);
    if (group) group.push(item);
    else groups.set(source, [item]);
  }
  const workflows = groups.get('');
  return (
    <>
      <div className={css.Header}>
        <bdi>
          {range.formatRange(fold.firstTs, fold.lastTs)}
          {' · '}
          {formatWorkDuration(fold.lastTs - fold.firstTs, language)}
        </bdi>
        <KitButton type="button" size="sm" fill="None" onClick={() => setByTime(!byTime)}>
          {t(byTime ? `${KEY}.groupBySource` : `${KEY}.viewByTime`)}
        </KitButton>
      </div>
      {byTime ? (
        <ActivityItems key="by-time" items={sorted} byTime />
      ) : (
        <>
          {[...groups].map(
            ([source, items]) =>
              source && (
                <ActivitySection
                  key={source}
                  stateKey={`source:${source}:${items[0]!.id}`}
                  label={
                    <>
                      <bdi>{revealDirectionControls(source)}</bdi>
                      {' · '}
                      {t(`${KEY}.groupUpdates`, { count: items.length })}
                    </>
                  }
                >
                  <ActivityItems items={items} />
                </ActivitySection>
              )
          )}
          {workflows && (
            <ActivitySection
              stateKey={`workflows:${workflows[0]!.id}`}
              label={t(`${KEY}.workflowsGroup`, { count: workflows.length })}
            >
              <ActivityItems items={workflows} direct />
            </ActivitySection>
          )}
        </>
      )}
    </>
  );
}

export function ThreadActivityBreak({
  fold,
  open,
  onToggle,
}: {
  fold: ThreadActivityFoldData;
  open: boolean;
  onToggle: () => void;
}) {
  const { t } = useTranslation();
  const id = useId();
  const button = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const reveal = useRevealOnOpen(open, button, panel);
  const pr = t(`${KEY}.prUpdates`, { count: fold.prCount });
  const label = fold.workflowCount
    ? t(`${KEY}.summaryPair`, {
        pr,
        workflows: t(`${KEY}.workflows`, { count: fold.workflowCount }),
      })
    : pr;
  return (
    <>
      <TimelineDisclosure
        kind="activity"
        label={label}
        open={open}
        toggleRef={button}
        controlsId={id}
        onToggle={() => {
          if (!open) reveal();
          onToggle();
        }}
      />
      <div id={id} ref={panel} className={css.Panel} hidden={!open}>
        {open && <ActivityPanel fold={fold} />}
      </div>
    </>
  );
}
