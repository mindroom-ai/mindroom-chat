import { useId, useRef, type ReactElement, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon, Icons } from 'folds';
import { useAppLanguageCode } from '../i18n/useAppLanguageCode';
import { dateTimeFormat, formatWorkDuration } from '../lib/time';
import type { MatrixEvent } from 'matrix-js-sdk';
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
import { SilentRunAuditCard, silentRunDuration, summarizeAudit } from './SilentRunAuditCard';
import { TimelineDisclosure } from './TimelineDisclosure';
import * as css from './ThreadActivityBreak.css';

const KEY = 'mindroomUi.messages.threadActivityFold';
export const THREAD_ACTIVITY_DISCLOSURE_PREFIX = `${DISCLOSURE_KEY_PREFIX}thread-activity:`;
const PREFIX = THREAD_ACTIVITY_DISCLOSURE_PREFIX;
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
  keys,
  label,
  children,
}: {
  keys: string | readonly string[];
  label: ReactNode;
  children: ReactNode;
}) {
  const [open, setOpen] = usePersistedDisclosure(keys);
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

type ActivityDetails = {
  viewerId?: string;
  renderMessage: (event: MatrixEvent, receipt?: ReactElement) => ReactNode;
};

function ActivityDetail({
  item,
  viewerId,
  renderMessage,
}: ActivityDetails & { item: ThreadActivityItem }) {
  if (item.kind === 'workflow') {
    const { event, eventId, record } = item.candidate;
    return renderMessage(
      event,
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
  // The planner resolved the selected revision; the source event can still hold an older sidecar.
  return (
    <>
      <TriggerWakeDetails wake={wake} roomId={event.getRoomId()} />
      {run && <SilentRunAuditCard {...summarizeAudit(run, viewerId)} embedded />}
      {reply && renderMessage(reply)}
    </>
  );
}

function ActivityItems({
  items,
  byTime = false,
  ...details
}: {
  items: readonly ThreadActivityItem[];
  byTime?: boolean;
} & ActivityDetails) {
  const { t } = useTranslation();
  const locale = useAppLanguageCode();
  const [hour24Clock] = useHour24Clock();
  const [showAll, setShowAll] = usePersistedDisclosure(
    items.map(({ id }) => `${PREFIX}all:${byTime ? 'time' : 'source'}:${id}`)
  );
  return (
    <div className={css.Items}>
      {(showAll ? items : items.slice(-LIMIT)).map((item) => {
        const source =
          byTime &&
          (item.kind === 'pr' ? prSource(item) : workflowRunHeading(item.candidate.record.card, t));
        const types =
          item.kind === 'pr' &&
          [
            ...new Set(
              item.wake.pullRequest.itemTypes.map((type) => ITEM_TYPES.get(type) ?? 'other')
            ),
          ]
            .map((type) => t(`${KEY}.itemType.${type}`))
            .join(' · ');
        const label = (
          <>
            <Time ts={item.ts} hour24Clock={hour24Clock} compact />
            {source && (
              <>
                {' '}
                · <bdi>{revealDirectionControls(source)}</bdi>
              </>
            )}
            {types && <> · {types}</>}
            {item.kind === 'pr' && item.run && (
              <>
                {' · '}
                <bdi>{silentRunDuration(item.run, locale)}</bdi>
              </>
            )}
          </>
        );
        if (!byTime && (item.kind === 'workflow' || items.length === 1))
          return (
            <div key={item.id}>
              <div className={css.Meta}>{label}</div>
              <ActivityDetail item={item} {...details} />
            </div>
          );
        return (
          <ActivitySection key={item.id} keys={`${PREFIX}item:${item.id}`} label={label}>
            <ActivityDetail item={item} {...details} />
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

function ActivityPanel({ fold, ...details }: { fold: ThreadActivityFoldData } & ActivityDetails) {
  const { t } = useTranslation();
  const language = useAppLanguageCode();
  const [hour24Clock] = useHour24Clock();
  const [byTime, setByTime] = usePersistedDisclosure(
    fold.items.map(({ id }) => `${PREFIX}time:${id}`)
  );
  const range = dateTimeFormat(language, {
    hour: 'numeric',
    minute: 'numeric',
    hour12: !hour24Clock,
  });
  const sorted = fold.items.toSorted((a, b) => a.ts - b.ts);
  const groups = new Map<string, ThreadActivityItem[]>();
  const workflows: ThreadActivityItem[] = [];
  for (const item of sorted) {
    if (item.kind === 'workflow') {
      workflows.push(item);
      continue;
    }
    const source = prSource(item);
    const group = groups.get(source);
    if (group) group.push(item);
    else groups.set(source, [item]);
  }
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
        <ActivityItems key="by-time" items={sorted} byTime {...details} />
      ) : (
        <>
          {[...groups].map(([source, items]) => (
            <ActivitySection
              key={source}
              keys={items.map(({ id }) => `${PREFIX}source:${source}:${id}`)}
              label={
                <>
                  <bdi>{revealDirectionControls(source)}</bdi>
                  {' · '}
                  {t(`${KEY}.groupUpdates`, { count: items.length })}
                </>
              }
            >
              <ActivityItems items={items} {...details} />
            </ActivitySection>
          ))}
          {workflows.length > 0 && (
            <ActivitySection
              keys={workflows.map(({ id }) => `${PREFIX}workflows:${id}`)}
              label={t(`${KEY}.workflowsGroup`, { count: workflows.length })}
            >
              <ActivityItems items={workflows} {...details} />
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
  ...details
}: {
  fold: ThreadActivityFoldData;
  open: boolean;
  onToggle: () => void;
} & ActivityDetails) {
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
        {open && <ActivityPanel fold={fold} {...details} />}
      </div>
    </>
  );
}
