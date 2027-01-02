let registration: { check: () => boolean } | undefined;

export const liveTabWouldLoseWork = () => registration?.check() ?? false;

export const watchLiveTabWork = (check: () => boolean) => {
  const work = { check };
  registration = work;
  return () => {
    if (registration === work) registration = undefined;
  };
};
