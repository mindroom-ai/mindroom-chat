import type { BrowserContext, Page } from '@playwright/test';

const apiUrl = 'http://127.0.0.1:29597';
const headers = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, content-type',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
};

/** Synthetic agents have no Matrix HTTP peer. Serve an empty trigger list over direct HTTP. */
export const mockEmptyRoomTriggers = async (
  routing: Page | BrowserContext,
  userId: string,
  fixedTime: Date
) => {
  await routing.route('**/config.json', async (route) => {
    const response = await route.fetch();
    const config = (await response.json()) as { mindroom?: { computers?: object } };
    const { mindroom } = config;
    await route.fulfill({
      response,
      json: { ...config, mindroom: { ...mindroom, computers: { ...mindroom?.computers, apiUrl } } },
    });
  });
  await routing.route(`${apiUrl}/**`, (route) => {
    const request = route.request();
    if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
    switch (`${request.method()} ${new URL(request.url()).pathname}`) {
      case 'GET /api/client-sessions/health':
        return route.fulfill({ headers, json: { status: 'ok', service: 'mindroom' } });
      case 'POST /api/client-sessions':
        return route.fulfill({
          headers,
          json: {
            session_token: 'fixture-trigger-session',
            user_id: userId,
            expires_at: Math.floor(Math.max(Date.now(), fixedTime.getTime()) / 1000) + 3600,
          },
        });
      case 'GET /api/client/triggers':
        return route.fulfill({ headers, json: { rooms: {} } });
      default:
        return route.fulfill({ status: 404, headers });
    }
  });
};
