const checks = new Set<() => boolean>();

export const liveTabWouldLoseWork = () => [...checks].some((check) => check());

export const watchLiveTabWork = (check: () => boolean) => {
  checks.add(check);
  return () => void checks.delete(check);
};
