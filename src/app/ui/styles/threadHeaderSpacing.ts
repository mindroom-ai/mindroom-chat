import { config, toRem } from 'folds';

/** Transparent padding below the banner, included in the measured header height. */
export const THREAD_HEADER_BOTTOM_GAP = config.space.S600;
/** Bottom margin of the banner, also included in the measured header height. */
export const THREAD_BANNER_BOTTOM_MARGIN = config.space.S200;
/** Paint into the existing gap without moving the banner's measured edge. */
export const THREAD_BANNER_PROMPT_EXTENSION = toRem(21);
/** Space below the controls' row for the phone Back button's real overhang. */
export const THREAD_PROMPT_CONTROL_CLEARANCE = toRem(6);
