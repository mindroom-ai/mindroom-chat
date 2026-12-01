import { Fragment, memo, useState } from 'react';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import type { Room } from 'matrix-js-sdk';
import { Text } from 'folds';
import { useAppLanguageCode } from '../../i18n/useAppLanguageCode';
import type { WorkflowRunGroup, WorkflowRunNode } from '../../matrix/protocol/workflowFrame';
import type { SubagentRun } from '../../messages/live/subagentRunStore';
import { workflowNodeWaitLabel } from '../../messages/workflow-run/workflowRunLabels';
import { ownDirectionLine } from '../../ui/directional';
import { AgentAvatar, useAgentProfile } from '../AgentAvatar';
import {
  bandPrecedesBand,
  foldGroupItems,
  getWorkflowNodeMetrics,
  groupBranchColumns,
  groupFlowItems,
  isCollapsiblePlumbingItem,
  isLiveWorkflowNodeStatus,
  itemPrecedesItem,
  stripGroupPrefix,
  type WorkflowGraphBand,
  type WorkflowGraphItem,
  type WorkflowPeerBridge,
  type WorkflowSessionInfo,
} from './workflowGraphModel';
import {
  formatNodeErrorBadge,
  GroupHeaderRow,
  isSessionHighlighted,
  resolveSessionLabel,
  ShowMoreButton,
  WorkflowStepsItems,
} from './WorkflowSteps';
import {
  FlowArrowSvg,
  ForkJoinSvg,
  PeerBridges,
  PlumbingGroupPill,
  WorkflowPlumbingChip,
} from './WorkflowGraphChrome';
import * as css from './workflowPanel.css';

export { isLiveWorkflowNodeStatus };

export type WorkflowGraphViewProps = {
  bands: readonly WorkflowGraphBand[];
  room: Room;
  subagentsByRun: ReadonlyMap<string, SubagentRun>;
  sessionsById: ReadonlyMap<string, WorkflowSessionInfo>;
  peerBridgesByGroup: ReadonlyMap<string, readonly WorkflowPeerBridge[]>;
  showCardAgent: boolean;
  selectedId: string | null;
  selectedSessionId: string | null;
  now: number;
  onSelect: (id: string) => void;
};

type RenderCtx = Omit<WorkflowGraphViewProps, 'bands'> & { t: TFunction; language: string };

/** Leaf card memoized by shallow props so live deltas re-render only the nodes they update. */
const WorkflowNodeCard = memo(function WorkflowNodeCard({
  node,
  subagentRun,
  sessionLabel,
  parentGroupLabel,
  showCardAgent,
  room,
  selected,
  sessionHighlighted,
  now,
  t,
  language,
  onSelect,
}: {
  node: WorkflowRunNode;
  subagentRun?: SubagentRun;
  sessionLabel?: string;
  parentGroupLabel?: string;
  showCardAgent: boolean;
  room: Room;
  selected: boolean;
  sessionHighlighted: boolean;
  now: number;
  t: TFunction;
  language: string;
  onSelect: (id: string) => void;
}) {
  const agent = showCardAgent ? node.agent : undefined;
  const agentProfile = useAgentProfile(room, agent ?? '');
  const { model, tokens, cost, elapsed, workerWait } = getWorkflowNodeMetrics(
    node,
    subagentRun,
    now,
    language
  );
  const label = stripGroupPrefix(node.label, parentGroupLabel);
  const labelIsShortened = label !== node.label;
  const wait =
    workerWait &&
    t(
      node.sandbox
        ? 'mindroomUi.workflowRun.node.sandboxStartupTime'
        : 'mindroomUi.workflowRun.node.workerWaitTime',
      { time: workerWait }
    );
  const timing = elapsed && wait ? `${elapsed} · ${wait}` : elapsed || wait;
  const errorBadge = node.status === 'failed' ? formatNodeErrorBadge(node.error, t) : undefined;
  const note = node.cached
    ? t('mindroomUi.workflowRun.node.reused')
    : node.status === 'queued'
      ? t('mindroomUi.workflowRun.node.queued')
      : node.status === 'indeterminate'
        ? t('mindroomUi.workflowRun.node.mayHaveRun')
        : node.status === 'waiting' && node.waitingOn
          ? workflowNodeWaitLabel(node.waitingOn, t)
          : undefined;
  const meta = [
    agent ? agentProfile.name : undefined,
    model,
    node.kind === 'session' && node.turns > 0
      ? t('mindroomUi.workflowRun.node.sessionTurns', { count: node.turns })
      : undefined,
    tokens,
    cost,
  ].filter(Boolean);

  return (
    <button
      type="button"
      className={css.Chip}
      aria-pressed={selected}
      data-workflow-chip-id={node.id}
      data-workflow-node-status={node.status}
      data-session-highlighted={sessionHighlighted || undefined}
      onClick={() => onSelect(node.id)}
    >
      <span className={css.CardTop}>
        <span className={`${css.NodeDot[node.status]} ${css.CardDot}`} aria-hidden />
        {agent && <AgentAvatar agent={agentProfile} size="200" />}
        <span
          className={css.CardLabel}
          title={node.label}
          aria-hidden={labelIsShortened || undefined}
          {...ownDirectionLine}
        >
          {label}
        </span>
        {labelIsShortened && <span className={css.VisuallyHidden}>{node.label}</span>}
      </span>
      {(sessionLabel || node.sandbox || timing || meta.length > 0) && (
        <span className={css.ChipMeta}>
          {sessionLabel && (
            <span className={css.SessionBadge} {...ownDirectionLine}>
              @{sessionLabel}
            </span>
          )}
          {node.sandbox && (
            <span className={css.MetaBadge}>{t('mindroomUi.workflowRun.node.sandbox')}</span>
          )}
          {meta.map((part, i) => (
            // Metadata fragments are static positional badges per card.
            // eslint-disable-next-line react/no-array-index-key
            <span key={i}>{part}</span>
          ))}
          {timing && <span className={css.TimingMeta}>{timing}</span>}
        </span>
      )}
      {errorBadge && (
        <span className={css.ErrorPill} {...ownDirectionLine}>
          {errorBadge}
        </span>
      )}
      {note && <span className={css.ChipNote}>{note}</span>}
    </button>
  );
});

function renderFlowItem(item: WorkflowGraphItem, ctx: RenderCtx, parentGroupLabel?: string) {
  if (item.type === 'group') {
    return <WorkflowGroupBox group={item.group} items={item.items} ctx={ctx} />;
  }
  const selected = ctx.selectedId === item.node.id;
  if (isCollapsiblePlumbingItem(item)) {
    return (
      <div className={css.CenterWrap}>
        <WorkflowPlumbingChip
          node={item.node}
          selected={selected}
          language={ctx.language}
          onSelect={ctx.onSelect}
        />
      </div>
    );
  }
  return (
    <div className={css.Stack}>
      <WorkflowNodeCard
        node={item.node}
        subagentRun={item.node.run ? ctx.subagentsByRun.get(item.node.run) : undefined}
        sessionLabel={resolveSessionLabel(item.node, ctx.sessionsById)}
        parentGroupLabel={parentGroupLabel}
        showCardAgent={ctx.showCardAgent}
        room={ctx.room}
        selected={selected}
        sessionHighlighted={isSessionHighlighted(item.node, selected, ctx.selectedSessionId)}
        now={isLiveWorkflowNodeStatus(item.node.status) ? ctx.now : 0}
        t={ctx.t}
        language={ctx.language}
        onSelect={ctx.onSelect}
      />
      {item.children && item.children.length > 0 && (
        <div className={css.IndentRail}>
          <WorkflowFlowList items={item.children} ctx={ctx} parentGroupLabel={parentGroupLabel} />
        </div>
      )}
    </div>
  );
}

function WorkflowGroupBox({
  group,
  items,
  ctx,
}: {
  group: WorkflowRunGroup;
  items: readonly WorkflowGraphItem[];
  ctx: RenderCtx;
}) {
  const [expanded, setExpanded] = useState(false);
  const parallel = group.kind === 'parallel' || group.kind === 'foreach';
  const { shown, more } = expanded
    ? { shown: items, more: 0 }
    : foldGroupItems(items, 24, !parallel);
  const total = Math.max(1, group.total);
  const done = Math.min(group.done, group.total);
  const pct = Math.min(100, Math.round((done / total) * 100));
  const tone =
    group.failed > 0 ? 'failed' : group.total > 0 && done >= group.total ? 'done' : 'live';
  const columns = parallel ? groupBranchColumns(shown) : [];
  const hasNestedGroups = columns.some((column) => column.some((item) => item.type === 'group'));
  const branchCount = columns.length;
  const branchVariant =
    branchCount <= 1 ? 'one' : hasNestedGroups ? 'nested' : branchCount === 2 ? 'two' : 'many';
  const bridges = ctx.peerBridgesByGroup.get(group.id) ?? [];

  return (
    <div className={css.GroupBox} data-workflow-group-id={group.id}>
      <GroupHeaderRow
        group={group}
        hasNestedGroups={items.some((item) => item.type === 'group')}
        t={ctx.t}
        language={ctx.language}
      />
      <div className={css.ProgressTrack} aria-hidden="true">
        <div className={css.ProgressFill[tone]} style={{ inlineSize: `${pct}%` }} />
      </div>
      {parallel ? (
        <>
          {branchCount > 0 && (
            <ForkJoinSvg direction="fork" count={branchCount} nested={hasNestedGroups} />
          )}
          {branchCount > 0 && (
            <div className={css.BranchGrid[branchVariant]}>
              {columns.map((column) => {
                const first = column[0]!;
                const entry = first.type === 'group' ? first.group : first.node;
                const key = entry.order ? `lane:${entry.order[0]}` : `item:${entry.id}`;
                return (
                  <WorkflowFlowList
                    key={key}
                    items={column}
                    ctx={ctx}
                    parentGroupLabel={group.label}
                    orderedLane
                    collapsePlumbing={false}
                  />
                );
              })}
            </div>
          )}
          <PeerBridges bridges={bridges} t={ctx.t} language={ctx.language} />
          {branchCount > 0 && (
            <ForkJoinSvg direction="join" count={branchCount} nested={hasNestedGroups} />
          )}
        </>
      ) : (
        <>
          <WorkflowFlowList items={shown} ctx={ctx} parentGroupLabel={group.label} />
          <PeerBridges bridges={bridges} t={ctx.t} language={ctx.language} />
        </>
      )}
      {more > 0 && <ShowMoreButton count={more} t={ctx.t} onExpand={() => setExpanded(true)} />}
    </div>
  );
}

function WorkflowFlowList({
  items,
  ctx,
  parentGroupLabel,
  orderedLane = false,
  collapsePlumbing = true,
}: {
  items: readonly WorkflowGraphItem[];
  ctx: RenderCtx;
  parentGroupLabel?: string;
  orderedLane?: boolean;
  collapsePlumbing?: boolean;
}) {
  const flowItems = collapsePlumbing ? groupFlowItems(items) : items;
  return (
    <div className={css.GraphCanvas}>
      {flowItems.map((item, idx) => (
        <Fragment
          key={
            item.type === 'group'
              ? item.group.id
              : item.type === 'plumb_group'
                ? item.id
                : item.node.id
          }
        >
          {idx > 0 &&
            (orderedLane || itemPrecedesItem(flowItems[idx - 1]!, item) ? (
              <FlowArrowSvg />
            ) : (
              <div className={css.ItemGap} aria-hidden="true" />
            ))}
          {item.type === 'plumb_group' ? (
            <PlumbingGroupPill
              nodes={item.nodes}
              selectedId={ctx.selectedId}
              language={ctx.language}
              t={ctx.t}
              onSelect={ctx.onSelect}
            />
          ) : (
            renderFlowItem(item, ctx, parentGroupLabel)
          )}
        </Fragment>
      ))}
    </div>
  );
}

/** Visual flow graph (`flow`) or compact outline tree (`steps`) for a workflow run. */
export function WorkflowGraphView({
  bands,
  mode,
  ...rest
}: WorkflowGraphViewProps & { mode: 'flow' | 'steps' }) {
  const { t } = useTranslation();
  const language = useAppLanguageCode();
  const ctx: RenderCtx = { ...rest, t, language };
  return (
    <div className={mode === 'flow' ? css.GraphCanvas : css.Band}>
      {bands.map((band, index) => (
        <Fragment key={band.phase ?? `unphased-${index}`}>
          {mode === 'flow' &&
            index > 0 &&
            (bandPrecedesBand(bands[index - 1]!, band) ? (
              <FlowArrowSvg />
            ) : (
              <div className={css.BandGap} aria-hidden="true" />
            ))}
          <section className={css.Band}>
            {band.phase !== null && (
              <div className={css.PhaseHeader}>
                <Text as="h3" size="T200" className={css.PhaseHeading} {...ownDirectionLine}>
                  {band.phase}
                </Text>
              </div>
            )}
            {mode === 'flow' ? (
              <WorkflowFlowList items={band.items} ctx={ctx} />
            ) : (
              <WorkflowStepsItems items={band.items} ctx={ctx} />
            )}
          </section>
        </Fragment>
      ))}
    </div>
  );
}
