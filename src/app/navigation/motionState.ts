// Shared with background jobs without pulling in navigation UI or styles.
let swipeMotionActive = false;
let slideMotionActive = false;

export const setSwipeMotionActive = (active: boolean): void => {
  swipeMotionActive = active;
};

export const setSlideMotionActive = (active: boolean): void => {
  slideMotionActive = active;
};

export const isNavigationMotionActive = (): boolean => swipeMotionActive || slideMotionActive;
