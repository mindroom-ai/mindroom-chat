import type { Page, Request, Route } from '@playwright/test';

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
  const json: unknown = JSON.parse(await response.text(), (key, value) => {
    if (
      (key === 'm.replace' || key === 'latest_event') &&
      ids.has((value as { event_id: string })?.event_id)
    )
      return undefined;
    return Array.isArray(value) ? filterWithheldEvents(value, ids) : value;
  });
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

// Page listeners survive reloads. A failed or aborted POST is still a read attempt.
export const trackReads = (page: Page) => {
  const threads = new Map<
    string,
    { dispatched: string[]; acknowledged: string[]; responses: [string, number][] }
  >();
  const receipts = (root: string) => {
    if (!threads.has(root)) threads.set(root, { dispatched: [], acknowledged: [], responses: [] });
    return threads.get(root)!;
  };
  const record = (request: Request, status?: number) => {
    const target = /\/receipt\/[^/]+\/([^/?]+)/.exec(request.url())?.[1];
    if (!target || request.method() !== 'POST') return;
    const { thread_id: root } = (request.postDataJSON() ?? {}) as { thread_id?: string };
    if (!root) return;
    const id = decodeURIComponent(target);
    const thread = receipts(root);
    if (status === undefined) thread.dispatched.push(id);
    else {
      thread.responses.push([id, status]);
      if (status >= 200 && status < 300) thread.acknowledged.push(id);
    }
  };
  page.on('request', (request) => record(request));
  page.on('response', (response) => record(response.request(), response.status()));
  return receipts;
};

export const scrollBox = (page: Page) =>
  page
    .locator('[data-thread-header-scroller]')
    .filter({ has: page.locator('[data-thread-count]') });
export const pointAtScroller = async (page: Page) => {
  const box = await scrollBox(page).boundingBox();
  if (!box) throw new Error('Missing thread scroller');
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
};
export const gapBelow = (page: Page, scroller = scrollBox(page)) =>
  scroller.evaluate((node) => node.scrollHeight - node.clientHeight - node.scrollTop);
