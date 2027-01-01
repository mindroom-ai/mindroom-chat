import { expect, type Page } from '@playwright/test';
import { startMockMatrixServer, type MatrixEventJson } from '../helpers/mockMatrixServer';
import { pressPaletteShortcut } from '../helpers/paletteShortcut';
import { deferred } from '../helpers/threadHistory';

export const RECALL_ROOM = '!recall:localhost';
export const ROOT = '$recall_root';
export const REPLY = '$recall_reply';
export const ANSWER =
  'The operating system suspends background transfers. Use the solstice-retry marker.';
/** What a keyword row shows of the answer: a few words before the match, then the rest. */
export const ANSWER_EXCERPT = '…transfers. Use the solstice-retry marker.';
export const QUESTION = 'Why did uploading stop when my phone locked?';
const READER = '@e2e:localhost';
const WRITER = '@writer:localhost';
export const MOCK_ENDPOINT = 'https://embeddings.example/v1/embeddings';
const LOOPBACK_PATH = '/recall-fixture/v1/embeddings';
const second = Date.UTC(2026, 0, 1);
export const recallEvent = (
  event_id: string,
  body: string,
  i: number,
  content = {}
): MatrixEventJson => ({
  room_id: RECALL_ROOM,
  sender: WRITER,
  type: 'm.room.message',
  event_id,
  origin_server_ts: second + i * 1000,
  content: { msgtype: 'm.text', body, ...content },
});
const root = recallEvent(ROOT, 'Quarterly checklist', 1);
const reply = recallEvent(REPLY, ANSWER, 3, {
  'm.relates_to': {
    rel_type: 'm.thread',
    event_id: ROOT,
    is_falling_back: true,
    'm.in_reply_to': { event_id: ROOT },
  },
});
const title = recallEvent('$recall_title', 'Quarterly checklist', 4, {
  msgtype: 'm.notice',
  'io.mindroom.thread_summary': { version: 1, summary: 'Quarterly checklist' },
  'm.relates_to': { rel_type: 'm.thread', event_id: ROOT },
});

/** A joined reader never speaks. Only the room's offline download exposes the old thread. */
export async function setupRecallFixture(
  page: Page,
  newerCount = 12,
  {
    downloaded = [],
    serverHits = [],
    holdQuery,
  }: { downloaded?: MatrixEventJson[]; serverHits?: MatrixEventJson[]; holdQuery?: string } = {}
) {
  const old = [
    root,
    recallEvent('$decoy', 'The checklist mentions uploading, the phone and locking cabinets.', 2),
    reply,
    title,
  ];
  const newer = Array.from({ length: newerCount }, (_, i) =>
    recallEvent(`$newer_${i}`, 'Generic recent conversation.', i + 5)
  );
  const history = [...old, ...downloaded, ...newer];
  let download = false;
  let matrixOffline = false;
  const sent: string[] = [];
  const historyRequests: (string | null)[] = [];
  const calls: string[][] = [];
  let usedAuthorization = false;
  let down = false;
  let rejectFetch = false;
  let refusedKeywordQueries = 0;
  let queryGate = holdQuery === undefined ? undefined : deferred<void>();
  const heldQuery = (input: string[]) =>
    input.length === 1 && input[0] === holdQuery ? queryGate?.promise : undefined;
  const releaseQuery = () => {
    queryGate?.resolve();
    queryGate = undefined;
  };
  const rejectRequest = (input: string[]) => {
    if ((rejectFetch || down) && input.length === 1 && input[0] === 'solstice-retry')
      refusedKeywordQueries++;
    return rejectFetch;
  };
  const embed = (input: string[], authenticated: boolean) => {
    calls.push(input);
    usedAuthorization ||= authenticated;
    return {
      status: down ? 503 : 200,
      json: {
        data: input.map((body, index) => ({
          index,
          embedding: body === QUESTION || body === ANSWER ? [1, 0] : [0, 1],
        })),
      },
    };
  };
  const mock = await startMockMatrixServer([newer.at(-1)!], {
    roomId: RECALL_ROOM,
    roomName: 'Project archive',
    userId: READER,
    otherUserId: WRITER,
    otherDisplayName: 'Writer',
    handleRequest: (request, response, url, cors) => {
      if (request.method === 'POST' && url.pathname === LOOPBACK_PATH) {
        let body = '';
        request.setEncoding('utf8');
        request.on('data', (chunk: string) => {
          body += chunk;
        });
        const send = async () => {
          try {
            const { input } = JSON.parse(body) as { input: string[] };
            if (rejectRequest(input)) {
              response.destroy();
              return;
            }
            const hold = heldQuery(input);
            if (hold) await hold;
            if (response.destroyed || request.socket.destroyed) return;
            const result = embed(input, !!request.headers.authorization);
            response.writeHead(result.status, { ...cors, 'Content-Type': 'application/json' });
            response.end(JSON.stringify(result.json));
          } catch {
            if (!response.destroyed && !request.socket.destroyed) response.writeHead(400).end();
          }
        };
        request.on('end', () => void send());
        return true;
      }
      const json = (body: unknown) => {
        response.writeHead(200, { ...cors, 'Content-Type': 'application/json' });
        response.end(JSON.stringify(body));
        return true;
      };
      if (request.method === 'GET' && url.pathname === '/_matrix/client/versions')
        return json({ versions: ['v1.4', 'v1.11'] });
      if (url.pathname.includes('/send/')) {
        sent.push(url.pathname);
        return json({ event_id: '$unexpected_send' });
      }
      if (url.pathname.endsWith('/search'))
        return json({
          search_categories: {
            room_events: {
              results: serverHits.map((result) => ({ result, rank: 1, context: {} })),
              count: serverHits.length,
            },
          },
        });
      if (url.pathname.endsWith('/messages')) {
        const from = url.searchParams.get('from');
        if (from === 'p0') return json({ chunk: [], start: from });
        historyRequests.push(from);
        if (!download) return json({ chunk: [], start: from ?? 'recent', end: 'waiting' });
        const end = from?.startsWith('history-')
          ? Number(from.replace('history-', ''))
          : history.length;
        const start = Math.max(0, end - Number(url.searchParams.get('limit') ?? 200));
        return json({
          chunk: history.slice(start, end).reverse(),
          start: from ?? 'newest',
          ...(start ? { end: `history-${start}` } : {}),
        });
      }
      if (url.pathname.includes('/event/')) {
        const requested = decodeURIComponent(url.pathname.split('/event/')[1] ?? '');
        const event =
          serverHits.find((item) => item.event_id === requested) ??
          (download ? history.find((item) => item.event_id === requested) : undefined);
        if (event) return json(event);
      }
      if (url.pathname.includes('/relations/') && download) return json({ chunk: [title, reply] });
      if (url.pathname.includes('/context/')) {
        const requested = decodeURIComponent(url.pathname.split('/context/')[1] ?? '');
        const event =
          serverHits.find((item) => item.event_id === requested) ??
          (download ? history.find((item) => item.event_id === requested) : undefined);
        if (event) return json({ event, events_before: [], events_after: [], state: [] });
      }
      return false;
    },
  });
  await page.route('**/*', (route) => {
    const origin = new URL(route.request().url()).origin;
    if (origin === mock.baseUrl && !matrixOffline) return route.continue();
    const appOrigin = /^http:\/\/127\.0\.0\.1:\d+$/.test(origin);
    if (origin !== mock.baseUrl && appOrigin) return route.fallback();
    return route.abort('internetdisconnected');
  });
  const sessionId = `${encodeURIComponent(mock.baseUrl)}::${encodeURIComponent(READER)}`;
  await page.addInitScript(
    ({ store }) => {
      if (!localStorage.getItem('mindroom_multi_account_store'))
        localStorage.setItem('mindroom_multi_account_store', store);
    },
    {
      store: JSON.stringify({
        version: 1,
        activeSessionId: sessionId,
        sessions: [
          {
            sessionId,
            baseUrl: mock.baseUrl,
            userId: READER,
            deviceId: 'E2EDEVICE',
            accessToken: 'fixture-only',
            lastUsedAt: second,
          },
        ],
      }),
    }
  );
  await page.addLocatorHandler(page.locator('[data-tour-offer-action="dismiss"]'), (locator) =>
    locator.click()
  );
  return {
    ...mock,
    close: () => {
      releaseQuery();
      return mock.close();
    },
    releaseQuery,
    sent,
    calls,
    historyRequests,
    seedLegacyDownload: (path: string) =>
      page.evaluate(
        async ({ sessionId, roomId, events, path }) => {
          const { saveRoomEventsToCacheCommitted } = (await import(
            /* @vite-ignore */ `${path}cacheStoreSaves.ts`
          )) as typeof import('../../src/app/event-store/cache/db/cacheStoreSaves');
          const { updateRoomOfflineProgress } = (await import(
            /* @vite-ignore */ `${path}cacheStoreMeta.ts`
          )) as typeof import('../../src/app/event-store/cache/db/cacheStoreMeta');
          if (!(await saveRoomEventsToCacheCommitted(sessionId, roomId, events, null)))
            throw new Error('Legacy history did not commit');
          await updateRoomOfflineProgress(sessionId, roomId, {
            opened: true,
            exhausted: true,
            savedEvents: events.length,
          });
        },
        { sessionId, roomId: RECALL_ROOM, events: old, path }
      ),
    madeAuthenticatedEmbeddingRequest: () => usedAuthorization,
    refusedKeywordQueries: () => refusedKeywordQueries,
    rejectEmbeddings: (reject: boolean) => {
      rejectFetch = reject;
    },
    failEmbeddings: () => {
      down = true;
    },
    provider: async (loopback: boolean) => {
      if (loopback) return `${mock.baseUrl}${LOOPBACK_PATH}`;
      await page.route(MOCK_ENDPOINT, async (route) => {
        const request = route.request();
        const headers = {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Headers': 'Content-Type',
          'Access-Control-Allow-Methods': 'POST, OPTIONS',
        };
        if (request.method() === 'OPTIONS') {
          await route.fulfill({ status: 204, headers });
          return;
        }
        const { input } = request.postDataJSON() as { input: string[] };
        if (rejectRequest(input)) {
          await route.abort('failed');
          return;
        }
        const hold = heldQuery(input);
        if (hold) await hold;
        if (page.isClosed() || request.failure()) return;
        await route.fulfill({ ...embed(input, !!request.headers().authorization), headers });
      });
      return MOCK_ENDPOINT;
    },
    allowDownload: () => {
      download = true;
    },
    disconnectMatrix: () => {
      matrixOffline = true;
    },
  };
}

export const findInHistory = async (
  page: Page,
  text: string,
  phone = false,
  tab: 'All' | 'Messages' = 'Messages'
) => {
  const trigger = page.getByRole('button', { name: 'Find anything', exact: true });
  await expect(trigger).toBeVisible({ timeout: 30_000 });
  if (phone) await trigger.tap();
  else await pressPaletteShortcut(page);
  const palette = page.getByRole('dialog', { name: 'Command palette', exact: true });
  if (tab === 'Messages') await palette.getByRole('tab', { name: tab }).click();
  await palette.getByRole('combobox').fill(text);
  return palette;
};

export const expectFocusedReply = async (page: Page) => {
  const reply = page.locator(`[data-message-id="${REPLY}"]`);
  await expect(reply).toContainText(ANSWER);
  await expect(reply).toBeInViewport();
  await expect(reply).toHaveAttribute('data-message-highlighted', 'true');
};
