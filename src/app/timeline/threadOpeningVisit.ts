import type { ThreadPlacement } from './timelineLiveEnd';
import type { BottomFollowOwner } from './bottomFollowOwner';
import type { ThreadOpeningChoice } from './threadOpeningUnread';

// A pane handoff carries the evidence, not the destination. A provisional arrival
// applies only to the same reply/finish window once history has been verified.
type Preview = { tailTs: number; choice: ThreadOpeningChoice };
export type ThreadReadProtection =
  { arrived: boolean; preview?: Preview } | 'gap' | 'unreached' | 'end';
export const needsThreadHistory = (proof?: ThreadReadProtection) =>
  proof === 'gap' || typeof proof === 'object';
export const allowsThreadEdgeRead = (proof?: ThreadReadProtection): proof is 'end' | undefined =>
  proof === undefined || proof === 'end';

type Start = 'pending' | 'latest' | 'target' | 'restore' | 'none';
const incomplete = (choice: ThreadOpeningChoice) =>
  choice === 'gap' || (typeof choice === 'object' && choice.incomplete);

/** One per route visit. Losing placement does not stop the history check or waive it. */
export const createThreadOpeningVisit = (
  owner: BottomFollowOwner,
  visit: string,
  start: Start,
  restored?: ThreadReadProtection
) => {
  const automatic = start === 'pending' || start === 'latest';
  let destination: Start | ThreadOpeningChoice = start;
  let proof = start === 'restore' || start === 'latest' ? restored : undefined;
  if (start === 'pending') proof = { arrived: false };
  const placing = () => owner.isOpeningThread(visit, automatic);
  const canRead = () => allowsThreadEdgeRead(proof);
  const preview = () => (typeof proof === 'object' ? proof.preview : undefined);
  return {
    commit: (bodyReadable = () => true) =>
      owner.commitThreadVisit(visit, automatic, () => canRead() && bodyReadable()),
    automatic,
    placing,
    canRead,
    protection: () => proof,
    destination: () => destination,
    incomplete: () => proof === 'gap' || incomplete(preview()?.choice ?? 'latest'),
    placement(revealed = false): ThreadPlacement {
      if (!placing() || (revealed && preview())) return undefined;
      if (typeof destination === 'object') return 'divider';
      if (destination === 'gap') return 'end';
      return destination === 'latest' ? 'latest' : 'wait';
    },
    rechecking: () => typeof destination === 'object' && !!destination.previewWindow && !preview(),
    resolve(choice: ThreadOpeningChoice, tailTs?: number) {
      if (typeof proof !== 'object') return false;
      const saved = proof.preview?.choice;
      const sameWindow =
        typeof saved === 'object' &&
        typeof choice === 'object' &&
        choice.eventId === saved.eventId &&
        !!choice.previewWindow &&
        choice.previewWindow === saved.previewWindow;
      // Never move a visible preview to a different unread range after sync.
      if (saved && !(typeof saved === 'object' ? sameWindow : choice === 'latest'))
        owner.finishPlacement(visit);
      // Retire a provisional marker without taking back the viewport.
      if (placing() || (typeof destination === 'object' && choice === 'latest'))
        destination = choice;
      else if (typeof destination === 'object' && !destination.incomplete && incomplete(choice))
        destination = 'gap';
      if (tailTs !== undefined) proof = { ...proof, preview: { tailTs, choice } };
      else if (choice === 'latest') proof = undefined;
      else if (incomplete(choice)) proof = 'gap';
      else proof = proof.arrived && (!saved || sameWindow) ? 'end' : 'unreached';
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
      if (typeof proof === 'object' && !proof.arrived) proof = { ...proof, arrived: true };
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
