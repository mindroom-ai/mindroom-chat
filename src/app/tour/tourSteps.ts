import { QUICK_TOUR_STEP_IDS, TOUR_STEP_IDS } from '../destinations/destinationDefinitions';
import type { TourLevel, TourStepId } from '../navigation/tourState';

export type { TourStepId } from '../navigation/tourState';

/** The chapter a step belongs to; its name is `tour.chapters.<chapter>`. */
export type TourChapter = 'basics' | 'tidy' | 'finding';

/** One step: what it is about, its chapter, and how its scene on the stage is timed. */
export type TourStep = {
  id: TourStepId;
  chapter: TourChapter;
  /** How many ms each phase of the scene lasts; the last phase stays. */
  phases: readonly number[];
};

const SCENES: Readonly<Record<TourStepId, Omit<TourStep, 'id'>>> = {
  conversation: { chapter: 'basics', phases: [0] },
  // The empty composer, the message being typed, the whole message, the new thread, the answer.
  start: { chapter: 'basics', phases: [350, 1200, 450, 1000, 0] },
  // The reply box, Back, the list with the new card.
  reply: { chapter: 'basics', phases: [1700, 1400, 0] },
  // The typed message as the title, then the title an agent wrote.
  title: { chapter: 'basics', phases: [1300, 0] },
  // The list, the reply arriving, the card on top.
  order: { chapter: 'basics', phases: [900, 800, 0] },
  states: { chapter: 'basics', phases: [0] },
  // The card's buttons, the resolved mark, the list without the card.
  resolve: { chapter: 'tidy', phases: [1300, 1000, 0] },
  // The button, the bar it shows, Unresolved turned off, the resolved card that is back,
  // Unresolved on again and the list without the card.
  filters: { chapter: 'tidy', phases: [1200, 900, 1300, 1500, 0] },
  // The card's buttons, then its menu.
  snooze: { chapter: 'tidy', phases: [1000, 0] },
  // How to pin, the Pinned section, Edit tags in Thread options, then pinned and tagged.
  pinAndTag: { chapter: 'tidy', phases: [1200, 1100, 1200, 0] },
  // The switch, then the other view.
  views: { chapter: 'finding', phases: [1200, 0] },
  // The bell, then its list.
  activity: { chapter: 'finding', phases: [900, 0] },
};

/** The tour's steps in the order they are shown. */
export const TOUR_STEPS: readonly TourStep[] = TOUR_STEP_IDS.map((id) => ({ id, ...SCENES[id] }));

/**
 * How many steps the Quick tour has: the first chapter, then how a thread that is done leaves the
 * list and how the filters bring it back.
 */
export const QUICK_STEP_COUNT = QUICK_TOUR_STEP_IDS.length;

/** The steps of a level: the Quick tour is the Full tour's first steps. */
export const stepsOf = (level: TourLevel): readonly TourStep[] =>
  level === 'quick' ? TOUR_STEPS.slice(0, QUICK_STEP_COUNT) : TOUR_STEPS;

/** The step at `index` of a level; an index past either end gives the nearest step. */
export const stepAt = (level: TourLevel, index: number): TourStep => {
  const steps = stepsOf(level);
  const step = steps[Math.max(0, Math.min(index, steps.length - 1))];
  if (!step) throw new Error('The tour has no steps');
  return step;
};

/** How many ms pass before a step's scene starts, so the eye is on the stage. */
export const SCENE_START_DELAY_MS = 450;

/** The index of the step after `index` in a level; the last step stays where it is. */
export const nextStep = (level: TourLevel, index: number): number =>
  Math.min(index + 1, stepsOf(level).length - 1);

/** The index of the step before `index`; the first step stays where it is. */
export const previousStep = (index: number): number => Math.max(index - 1, 0);

/** The index of `stepId` in a level, or 0 when omitted or outside that level. */
export const stepIndexOf = (level: TourLevel, stepId?: TourStepId): number => {
  if (!stepId) return 0;
  const index = stepsOf(level).findIndex((step) => step.id === stepId);
  return index >= 0 ? index : 0;
};
