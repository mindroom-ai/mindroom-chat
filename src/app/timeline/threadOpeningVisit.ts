import type { MatrixEvent } from 'matrix-js-sdk';
import type { BottomFollowOwner } from './bottomFollowOwner';
import type { ThreadOpeningChoice } from './threadOpeningUnread';

// The only evidence carried to another pane. Coverage alone never proves an arrival.
export type ThreadReadProtection = 'pending' | 'pending-at-edge' | 'gap' | 'unreached' | 'end';
export const needsThreadHistory = (proof?: ThreadReadProtection) =>
  proof === 'gap' || proof === 'pending' || proof === 'pending-at-edge';

export const allowsThreadEdgeRead = (proof?: ThreadReadProtection) =>
  proof === undefined || proof === 'end';

type Start = 'pending' | 'latest' | 'target' | 'restore' | 'none';
type Proof =
  | { arrived: boolean; preview?: MatrixEvent }
  | 'gap'
  | 'unreached'
  | 'end'
  | undefined;

/** One per route visit. Placement can be lost while evidence is still arriving. */
export const createThreadOpeningVisit = (
  owner: BottomFollowOwner,
  visit: string,
  start: Start,
  restored?: ThreadReadProtection
) => {
  const automatic = start === 'pending' || start === 'latest';
  const initial = start === 'pending' ? start : start === 'restore' || start === 'latest' ? restored : undefined;
  let proof: Proof = initial === 'pending' || initial === 'pending-at-edge'
    ? { arrived: initial === 'pending-at-edge' }
    : initial;
  let destination: Start | ThreadOpeningChoice = start;
  const placing = () => owner.isOpeningThread(visit, automatic);
  const protection = (): ThreadReadProtection | undefined =>
    typeof proof === 'object' ? (proof.arrived ? 'pending-at-edge' : 'pending') : proof;
  const canRead = () => allowsThreadEdgeRead(protection());
  const preview = () => typeof proof === 'object' ? proof.preview : undefined;
  const incomplete = () => proof === 'gap' || (!!preview() && (destination === 'gap' || (typeof destination === 'object' && destination.incomplete)));
  return {
    commit: () => owner.commitThreadVisit(visit, automatic, canRead),
    placing,
    automatic,
    protection,
    canRead,
    incomplete,
    preview,
    pending: () => typeof proof === 'object',
    destination: () => destination,
    placement(revealed: boolean): 'latest' | 'fallback' | 'divider' | undefined {
      if (revealed && preview()) return undefined;
      if (typeof destination === 'object') return 'divider';
      if (destination === 'gap') return 'fallback';
      return destination === 'latest' ? 'latest' : undefined;
    },
    rechecking: () => typeof destination === 'object' && !!destination.previewWindow && !preview(),
    resolve(choice: ThreadOpeningChoice, tail?: MatrixEvent) {
      if (typeof proof !== 'object') return false;
      const sameWindow = typeof destination === 'object' && typeof choice === 'object' &&
        choice.eventId === destination.eventId && !!choice.previewWindow &&
        choice.previewWindow === destination.previewWindow;
      // Never move a visible preview to a different unread range after sync.
      if (proof.preview && !(typeof destination === 'object' ? sameWindow : choice === 'latest'))
        owner.finishPlacement(visit);
      if (placing()) destination = choice;
      if (tail) proof.preview = tail;
      else if (choice === 'latest') proof = undefined;
      else if (choice === 'gap' || choice.incomplete) proof = 'gap';
      else proof = proof.arrived && (!proof.preview || sameWindow) ? 'end' : 'unreached';
      return true;
    },
    measured(landed: boolean, atEdge: boolean) {
      if (!placing() || typeof destination !== 'object' || preview()) return false;
      owner.finishPlacement(visit);
      if (landed && (!destination.previewWindow || atEdge) && proof === 'unreached') proof = 'end';
      return true;
    },
    confirmCoverage() {
      if (placing() || proof !== 'gap') return false;
      proof = 'unreached';
      return true;
    },
    reachedEdge() {
      if (placing()) return false;
      if (typeof proof === 'object' && !proof.arrived) proof.arrived = true;
      else if (proof === 'unreached') proof = 'end';
      else return false;
      return true;
    },
    markedReadAtEdge() {
      owner.finishPlacement(visit);
      proof = 'end';
    },
    jumpToLatest() {
      proof = undefined;
    },
  };
};
