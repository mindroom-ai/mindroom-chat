/** Whether the page is hidden; its timers then run late, by up to a minute. */
export const isPageHidden = (): boolean =>
  typeof document !== 'undefined' && document.visibilityState === 'hidden';
