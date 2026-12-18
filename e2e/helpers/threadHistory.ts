import type { Page, Route } from '@playwright/test';

export const threadPath = (roomId: string, rootId: string, eventId?: string) =>
  `/home/${encodeURIComponent(roomId)}${eventId ? `/${encodeURIComponent(eventId)}` : ''}?threadId=${encodeURIComponent(rootId)}`;

export const settlePaint = (page: Page) =>
  page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
      })
  );

export const deferred = <T>() => {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
};

export const withheldEventPaths = /\/_matrix\/client\/.*\/(sync|messages|context|threads)([/?]|$)/;

export const threadRelations = (root: string) => (url: URL) => {
  const relationPath = decodeURIComponent(url.pathname).split('/relations/')[1];
  return (
    relationPath === root ||
    relationPath === `${root}/m.thread` ||
    relationPath === `${root}/m.thread/m.room.message`
  );
};

export const filterWithheldEvents = <T extends { event_id?: string }>(
  events: T[],
  ids: ReadonlySet<string>
) => events.filter((event) => !ids.has(event?.event_id as string));

/** Withhold synthetic events from side paths without changing the root's bundled count. */
export const withholdEvents = (ids: ReadonlySet<string>) => async (route: Route) => {
  const url = new URL(route.request().url());
  if (url.pathname.endsWith('/sync')) url.searchParams.set('timeout', '500');
  const response = await route.fetch({ url: url.href });
  const json: unknown = JSON.parse(await response.text(), (_, value) =>
    Array.isArray(value) ? filterWithheldEvents(value, ids) : value
  );
  await route.fulfill({ response, json });
};

/** Passed directly to Locator.evaluateHandle; this function runs in the page. */
export const findThreadScroller = (element: Element): HTMLElement => {
  let scroll = element.parentElement;
  while (scroll && !/^(auto|scroll)$/.test(getComputedStyle(scroll).overflowY))
    scroll = scroll.parentElement;
  if (!scroll) throw new Error('Missing thread scroller');
  return scroll;
};
