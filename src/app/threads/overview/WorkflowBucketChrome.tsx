import { useState } from 'react';
import { IconBell, IconCheck, IconClock, IconLoader, IconZzz } from '@tabler/icons-react';
import { useTranslation } from 'react-i18next';
import { localDigits } from '../../lib/localDigits';
import { motionAllowed } from '../../ui/listMotion';
import {
  COMPACT_THREAD_SECTION_ORDER,
  type CompactThreadSectionId,
} from './compactThreadSections';
import * as css from './WorkflowBucketChrome.css';

export const WORKFLOW_BUCKET_ICONS = {
  needsYou: IconBell,
  working: IconLoader,
  later: IconClock,
  quiet: IconZzz,
  done: IconCheck,
} satisfies Record<CompactThreadSectionId, typeof IconBell>;

type BucketMotion = {
  count: number;
  prevCount?: number;
  rollTurn: number;
  gestureTurn: number;
  gesturing: boolean;
  pingTurn: number;
  pinging: boolean;
};

type BucketSnapshot = {
  scopeKey: string;
  settled: boolean;
  buckets: ReadonlyMap<CompactThreadSectionId, BucketMotion>;
};

const baseline = (count: number): BucketMotion => ({
  count,
  prevCount: undefined,
  rollTurn: 0,
  gestureTurn: 0,
  gesturing: false,
  pingTurn: 0,
  pinging: false,
});

export function useWorkflowBucketMotion({
  scopeKey,
  counts,
  countsSettled,
}: {
  scopeKey: string;
  counts: ReadonlyMap<CompactThreadSectionId, number>;
  countsSettled: boolean;
}) {
  const snapshot = (previous?: BucketSnapshot): BucketSnapshot => {
    const canAnimate =
      previous?.scopeKey === scopeKey && previous.settled && countsSettled && motionAllowed();
    return {
      scopeKey,
      settled: countsSettled,
      buckets: new Map(
        COMPACT_THREAD_SECTION_ORDER.map((id) => {
          const count = counts.get(id) ?? 0;
          const before = previous?.buckets.get(id);
          if (!canAnimate || !before) return [id, baseline(count)];
          if (before.count === count) return [id, before];
          const growing = count > before.count;
          const pinging = growing && id === 'needsYou';
          return [id, {
            count,
            prevCount: before.count,
            rollTurn: before.rollTurn + 1,
            gestureTurn: before.gestureTurn + Number(growing),
            gesturing: growing,
            pingTurn: before.pingTurn + Number(pinging),
            pinging,
          }];
        })
      ),
    };
  };
  const [seen, setSeen] = useState(() => snapshot());
  // Resolve new scopes and settling transitions before the headers commit, not in an effect.
  let current = seen;
  if (
    seen.scopeKey !== scopeKey ||
    seen.settled !== countsSettled ||
    COMPACT_THREAD_SECTION_ORDER.some((id) => seen.buckets.get(id)?.count !== (counts.get(id) ?? 0))
  ) {
    current = snapshot(seen);
    setSeen(current);
  }

  const clear = (id: CompactThreadSectionId, part: 'gesture' | 'ping' | 'roll', turn?: number) => {
    setSeen((previous) => {
      const bucket = previous.buckets.get(id);
      if (previous.scopeKey !== scopeKey || !bucket) return previous;
      const activeTurn =
        part === 'gesture' ? bucket.gestureTurn : part === 'ping' ? bucket.pingTurn : bucket.rollTurn;
      if (turn !== undefined && activeTurn !== turn) return previous;
      const cleared =
        part === 'gesture' ? { gesturing: false } : part === 'ping' ? { pinging: false } : { prevCount: undefined };
      return { ...previous, buckets: new Map(previous.buckets).set(id, { ...bucket, ...cleared }) };
    });
  };
  return {
    buckets: current.buckets,
    clearGesture: (id: CompactThreadSectionId, turn?: number) => clear(id, 'gesture', turn),
    clearPing: (id: CompactThreadSectionId, turn?: number) => clear(id, 'ping', turn),
    clearRoll: (id: CompactThreadSectionId, turn: number) => clear(id, 'roll', turn),
  };
}

export type WorkflowBucketMotion = ReturnType<typeof useWorkflowBucketMotion>;

type BucketChromeProps = { id: CompactThreadSectionId; motion?: WorkflowBucketMotion };

export function WorkflowBucketIcon({ id, motion }: BucketChromeProps) {
  const Icon = WORKFLOW_BUCKET_ICONS[id];
  const bucket = motion?.buckets.get(id);
  return (
    <span
      className={css.BucketIcon}
      data-workflow-bucket-icon={id}
      data-gesture={bucket?.gesturing || undefined}
      aria-hidden="true"
      onAnimationEnd={() => motion?.clearGesture(id, bucket?.gestureTurn)}
    >
      <Icon key={bucket?.gestureTurn} className={css.Glyph} size={16} />
    </span>
  );
}

export function RollingCount({ id, value, motion }: BucketChromeProps & { value: number }) {
  const { i18n } = useTranslation();
  const bucket = motion?.buckets.get(id);
  const from = bucket?.prevCount;
  const turn = bucket?.rollTurn ?? 0;
  const digits = (count: number) => localDigits(String(count), i18n?.language);
  return (
    <span
      className={css.WorkflowCount}
      data-workflow-count={id}
      data-roll={from === undefined ? undefined : from < value ? 'up' : 'down'}
    >
      {from !== undefined && (
        <span
          key={`out-${turn}`}
          className={css.RollOut}
          aria-hidden="true"
          onAnimationEnd={() => motion?.clearRoll(id, turn)}
        >
          {digits(from)}
        </span>
      )}
      <span key={`in-${turn}`} className={from === undefined ? undefined : css.RollIn}>
        {digits(value)}
      </span>
    </span>
  );
}

export function WorkflowPingDot({ motion }: { motion?: WorkflowBucketMotion }) {
  const bucket = motion?.buckets.get('needsYou');
  if (!bucket?.pinging) return null;
  return (
    <span
      key={bucket.pingTurn}
      className={css.PingDot}
      data-workflow-ping="true"
      aria-hidden="true"
      onAnimationEnd={(event) => {
        if (event.animationName === css.pingPop) motion?.clearPing('needsYou', bucket.pingTurn);
      }}
    />
  );
}

export function WorkflowBucketCount(props: BucketChromeProps & { value: number }) {
  return (
    <span className={css.CountSlot}>
      <RollingCount {...props} />
      {props.id === 'needsYou' && <WorkflowPingDot motion={props.motion} />}
    </span>
  );
}
