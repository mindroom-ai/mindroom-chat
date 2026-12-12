import { expect, test as base, type Locator, type Page, type Route } from '@playwright/test';
import type { EntryInfo, RoomFilesStatus, VersionInfo } from '../../src/app/room/files/types';
import { dropFile } from '../helpers/fileDrop';
import { startMockMatrixServer, type MatrixEventJson } from '../helpers/mockMatrixServer';
import { roomHeader } from '../helpers/roomMenu';

const ROOM = '!files:localhost';
const USER = '@tester:localhost';
const AGENT = '@mindroom_librarian:localhost';
const NOW = '2026-12-01T00:00:00Z';
const SESSION = 'fixture-room-files-session';
const FILES_PATH = `/api/rooms/${encodeURIComponent(ROOM)}/files`;
const CURSOR = 'page:+/=';
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNQz9gJAAICAUlQRhFyAAAAAElFTkSuQmCC',
  'base64'
);

type Revision = [mime: string, content: string | Buffer, restoredFrom?: number];
type Seed = { name: string; parent?: string; revisions?: Revision[] };
type Stored = {
  entry_id: string;
  name: string;
  parent_id: string | null;
  generation: number;
  revisions: Revision[];
  trashed?: boolean;
};

const stamps = { created_at: NOW, updated_at: NOW, created_by: USER, updated_by: USER };
const versionInfo = ([mime_type, data, restored]: Revision, index: number): VersionInfo => ({
  mime_type,
  size_bytes: Buffer.byteLength(data),
  version_number: index + 1,
  actor_id: USER,
  created_at: NOW,
  sha256: 'fixture-hash',
  restored_from_version: restored ?? null,
});

// Model only the state and endpoints these journeys use, not general backend validation.
function filesServer(seeds: Seed[], { canWrite = true, pageSize = 50 } = {}) {
  const requests: string[] = [];
  const files: Stored[] = [];
  let nextId = 0;
  const create = (name: string, parent_id: string | null, revisions: Revision[] = []) => {
    const file = { entry_id: `entry-${++nextId}`, name, parent_id, generation: 1, revisions };
    files.push(file);
    return file;
  };
  for (const { name, parent, revisions } of seeds)
    create(name, files.find((file) => file.name === parent)?.entry_id ?? null, revisions);
  const pathOf = ({ name, parent_id }: Pick<Stored, 'name' | 'parent_id'>): string => {
    const parent = files.find((file) => file.entry_id === parent_id);
    return parent ? `${pathOf(parent)}/${name}` : name;
  };
  const info = ({ generation, revisions, trashed: _trashed, ...file }: Stored): EntryInfo => ({
    ...file,
    ...stamps,
    etag: String(generation),
    path: pathOf(file),
    kind: revisions.length ? 'file' : 'folder',
    current_version: revisions.map(versionInfo).at(-1) ?? null,
  });
  const trashInfo = (file: Stored) => {
    const entry = info(file);
    return {
      ...entry,
      original_path: entry.path,
      original_parent_id: entry.parent_id,
      trashed_at: NOW,
      trashed_by: USER,
      expires_at: '2026-12-31T00:00:00Z',
      item_count: 1,
      total_bytes: entry.current_version?.size_bytes ?? 0,
      can_purge: true,
    };
  };
  const handle = (route: Route) => {
    const req = route.request();
    const method = req.method();
    const { pathname, searchParams: query } = new URL(req.url());
    const headers = {
      'Access-Control-Allow-Origin': req.headers().origin ?? '*',
      'Access-Control-Allow-Headers': 'authorization, content-type',
      'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
    };
    const send = (json: unknown, status = 200) => route.fulfill({ json, status, headers });
    const empty = () => route.fulfill({ status: 204, headers });
    const missing = () => send({ code: 'entry_not_found' }, 404);
    const conflict = (code: 'name_conflict' | 'stale_etag') => send({ code }, 409);
    if (method === 'OPTIONS') return empty();
    if (pathname.endsWith('/openid/request_token'))
      return send({
        access_token: 'fixture-openid',
        token_type: 'Bearer',
        matrix_server_name: 'localhost',
        expires_in: 300,
      });
    if (pathname === '/api/client-sessions/health')
      return send({ status: 'ok', service: 'mindroom' });
    if (pathname === '/api/client-sessions')
      return send({
        session_token: SESSION,
        user_id: USER,
        expires_at: Math.floor(Date.now() / 1000) + 3600,
      });
    if (pathname === '/api/client/triggers') return send({ rooms: {} });
    if (!pathname.startsWith(FILES_PATH)) return missing();
    const sub = pathname.slice(FILES_PATH.length);
    requests.push(`${method} ${sub}`);
    const [, section, id, action, number] = sub.split('/');
    const live = files.filter((file) => !file.trashed);
    const page = (entries: unknown[], next_cursor: string | null = null) =>
      send({ entries, next_cursor });
    if (sub === '/status')
      return send({
        enabled: true,
        reason: null,
        can_write: canWrite,
        can_moderate: false,
        trash_retention_days: 30,
        quota: {
          used_bytes: 0,
          entry_count: live.length,
          max_room_bytes: 100_000,
          max_file_bytes: 16_000,
          max_inline_bytes: 8_000,
          max_entries: 1000,
        },
      } satisfies RoomFilesStatus);
    if (sub === '') {
      const items = live.filter((file) => file.parent_id === query.get('parent_id'));
      const start = Number(query.get('cursor')?.slice(CURSOR.length) ?? 0);
      const end = start + pageSize;
      return page(items.slice(start, end).map(info), end < items.length ? `${CURSOR}${end}` : null);
    }
    if (sub === '/trash') return page(files.filter((file) => file.trashed).map(trashInfo));
    if (sub === '/resolve') {
      const file = live.find((item) => pathOf(item) === query.get('path'));
      return file ? send(info(file)) : missing();
    }
    const body = req.headers()['content-type']?.startsWith('application/json')
      ? (req.postDataJSON() as {
          name?: string;
          parent_id?: string | null;
          expected_etag?: string;
          on_conflict?: string;
          version_number?: number;
        })
      : {};
    const uploaded = (): Revision => [
      query.get('mime_type') ?? 'application/octet-stream',
      req.postDataBuffer() ?? '',
    ];
    const named = (name: string, parent: string | null) =>
      live.some((file) => file.name === name && file.parent_id === parent);
    if (sub === '/folders') return send(info(create(body.name ?? '', body.parent_id ?? null)), 201);
    if (sub === '/upload') {
      const name = query.get('name') ?? '';
      const parent = query.get('parent_id');
      return named(name, parent)
        ? conflict('name_conflict')
        : send(info(create(name, parent, [uploaded()])), 201);
    }
    const file = files.find(
      ({ entry_id, trashed }) => entry_id === id && Boolean(trashed) === (section === 'trash')
    );
    if (!file) return missing();
    const { revisions } = file;
    if (action === 'raw-ticket')
      return send({ ticket: String(body.version_number), expires_at: 0 });
    if (method === 'GET') {
      if (!action) return send(info(file));
      if (action === 'versions')
        return send({ versions: revisions.map(versionInfo).reverse(), next_cursor: null });
      const index = Number(query.get(action === 'raw' ? 'ticket' : 'version_number')) - 1;
      const revision = revisions[index];
      if (!revision) return missing();
      const [mime, data] = revision;
      if (action === 'raw') return route.fulfill({ headers, body: data, contentType: mime });
      if (action === 'content')
        return send({
          entry: info(file),
          version: versionInfo(revision, index),
          content: String(data),
          encoding: 'utf-8',
        });
      return missing();
    }
    if ((body.expected_etag ?? query.get('expected_etag')) !== String(file.generation))
      return conflict('stale_etag');
    if (section === 'trash' && method === 'DELETE') {
      files.splice(files.indexOf(file), 1);
      return empty();
    }
    if (action === 'restore') {
      if (named(file.name, file.parent_id)) {
        if (body.on_conflict !== 'rename') return conflict('name_conflict');
        file.name = file.name.replace(/\.txt$/, ' (1).txt');
      }
      file.trashed = false;
    } else if (method === 'DELETE') file.trashed = true;
    else if (method === 'PATCH') {
      file.name = body.name ?? file.name;
      if (body.parent_id !== undefined) file.parent_id = body.parent_id;
    } else if (action === 'upload') revisions.push(uploaded());
    else if (action === 'versions') {
      const original = revisions[Number(number) - 1];
      if (!original) return missing();
      revisions.push([original[0], original[1], Number(number)]);
    } else return missing();
    file.generation++;
    return send(file.trashed ? trashInfo(file) : info(file));
  };
  const changeEtag = (name: string) => {
    const file = files.find((item) => item.name === name);
    if (file) file.generation++;
  };
  return { handle, requests, changeEtag };
}

const matrixEvent = (
  type: string,
  content: Record<string, unknown>,
  state_key?: string
): MatrixEventJson => ({
  type,
  content,
  state_key,
  room_id: ROOM,
  event_id: `$fixture-${type}`,
  sender: AGENT,
  origin_server_ts: Date.now(),
});
const encryptionEvent = () =>
  matrixEvent('m.room.encryption', { algorithm: 'm.megolm.v1.aes-sha2' }, '');

const test = base.extend<{
  openRoom: (
    seeds: Seed[],
    options?: Parameters<typeof filesServer>[1]
  ) => Promise<ReturnType<typeof filesServer> & { encrypt: () => void }>;
}>({
  openRoom: async ({ context, page }, provide) => {
    let mock: Awaited<ReturnType<typeof startMockMatrixServer>> | undefined;
    try {
      await provide(async (seeds, options) => {
        const backend = filesServer(seeds, options);
        // A nonzero initial sync token lets the mock deliver live encryption as a delta.
        const matrix = await startMockMatrixServer(
          [matrixEvent('m.room.message', { msgtype: 'm.text', body: 'Welcome to the file room' })],
          { roomId: ROOM, roomName: 'File room', userId: USER, otherUserId: AGENT }
        );
        mock = matrix;
        await context.route('**/config.json', async (route) => {
          const response = await route.fetch();
          const config = (await response.json()) as Record<string, unknown> & { mindroom?: object };
          await route.fulfill({
            response,
            json: {
              ...config,
              mindroom: { ...config.mindroom, computers: { apiUrl: matrix.baseUrl } },
            },
          });
        });
        await context.route(`${matrix.baseUrl}/api/**`, backend.handle);
        await context.route(
          `${matrix.baseUrl}/_matrix/client/v3/user/*/openid/request_token`,
          backend.handle
        );
        const session = {
          sessionId: `${matrix.baseUrl}|${USER}`,
          baseUrl: matrix.baseUrl,
          userId: USER,
          deviceId: 'E2EDEVICE',
          accessToken: 'fixture-matrix-session',
          lastUsedAt: Date.now(),
        };
        await page.addInitScript(
          (store) => localStorage.setItem('mindroom_multi_account_store', store),
          JSON.stringify({ version: 1, activeSessionId: session.sessionId, sessions: [session] })
        );
        const setup = page.getByRole('dialog').filter({ hasText: 'Set up your recovery password' });
        await page.addLocatorHandler(setup, () =>
          setup.getByRole('button', { name: 'Not now' }).click()
        );
        await page.addLocatorHandler(
          page.locator('[data-tour-offer-action="dismiss"]'),
          (locator) => locator.click()
        );
        await page.goto(`/home/${encodeURIComponent(ROOM)}`);
        await expect(filesAction(page)).toBeVisible({ timeout: 30_000 });
        return { ...backend, encrypt: () => matrix.pushEvent(encryptionEvent()) };
      });
    } finally {
      await mock?.close();
    }
  },
});

test.use({ viewport: { width: 1400, height: 900 }, video: 'off', trace: 'off' });
test.afterEach(async ({ context }) => {
  await context.unrouteAll({ behavior: 'ignoreErrors' });
});

const filesAction = (page: Page) =>
  roomHeader(page).getByRole('button', { name: 'Room files', exact: true });
const openPanel = async (page: Page) => {
  await filesAction(page).click();
  return page.getByRole('region', { name: 'Room files', exact: true });
};
const button = (within: Page | Locator, name: string) =>
  within.getByRole('button', { name, exact: true });
const row = (panel: Locator, name: string) => panel.getByRole('listitem').filter({ hasText: name });
const tab = (panel: Locator, name: string) => panel.getByRole('tab', { name, exact: true });
const upload = async (page: Page, opener: Locator, name: string, text: string) => {
  const chooser = page.waitForEvent('filechooser');
  await opener.click();
  await (await chooser).setFiles({ name, mimeType: 'text/plain', buffer: Buffer.from(text) });
};
const textFile = (name: string, text = 'Plain text'): Seed => ({
  name,
  revisions: [['text/plain', text]],
});

async function confirmTrash(page: Page, entry: Locator) {
  await button(entry, 'Move to trash').click();
  await button(page.getByRole('dialog', { name: 'Move to trash' }), 'Move to trash').click();
}

test('lazily browses, pages, navigates breadcrumbs, creates folders and uploads by picker and drop', async ({
  page,
  openRoom,
}) => {
  const backend = await openRoom(
    [
      { name: 'Documents' },
      textFile('root.txt'),
      textFile('later.txt'),
      { ...textFile('inside.txt'), parent: 'Documents' },
    ],
    { pageSize: 2 }
  );
  expect(backend.requests).toEqual([]);
  const panel = await openPanel(page);
  await button(panel, 'Load more').click();
  await expect(row(panel, 'later.txt')).toBeVisible();
  await panel.getByRole('searchbox').fill('root');
  await expect(row(panel, 'later.txt')).toHaveCount(0);
  await panel.getByRole('searchbox').clear();
  await button(panel, 'Documents').click();
  await expect(row(panel, 'inside.txt')).toBeVisible();
  await button(panel, 'Create folder').click();
  const dialog = page.getByRole('dialog', { name: 'Create folder' });
  await dialog.getByRole('textbox', { name: 'Name' }).fill('Drafts');
  await button(dialog, 'Create folder').click();
  await button(panel, 'Drafts').click();
  await upload(page, button(panel, 'Upload files'), 'picked.txt', 'Selected from disk');
  await expect(row(panel, 'picked.txt')).toBeVisible();
  await dropFile(panel, 'dropped.txt');
  await expect(row(panel, 'dropped.txt')).toBeVisible();
  await button(panel.getByRole('navigation', { name: 'Folder path' }), 'Documents').click();
  await expect(row(panel, 'inside.txt')).toBeVisible();
});

test('renames and moves by ID, then resolves upload conflicts without silently overwriting', async ({
  page,
  openRoom,
}) => {
  const backend = await openRoom([{ name: 'Documents' }, textFile('report.txt', 'Original')]);
  const panel = await openPanel(page);
  await expect(row(panel, 'report.txt')).toBeVisible();
  backend.changeEtag('report.txt');
  await button(row(panel, 'report.txt'), 'Rename').click();
  const rename = page.getByRole('dialog', { name: 'Rename' });
  await rename.getByRole('textbox', { name: 'Name' }).fill('new.txt');
  await button(rename, 'Rename').click();
  await expect(panel.getByRole('alert')).toContainText('Reload before making another change');
  expect(backend.requests.filter((request) => request.startsWith('PATCH'))).toHaveLength(1);
  await button(panel, 'Reload room files').click();
  await button(row(panel, 'report.txt'), 'Rename').click();
  await rename.getByRole('textbox', { name: 'Name' }).fill('new.txt');
  await button(rename, 'Rename').click();
  await button(row(panel, 'new.txt'), 'Move').click();
  const move = page.getByRole('dialog', { name: 'Move' });
  await button(move, 'Documents').click();
  await button(move, 'Choose this folder').click();
  await button(panel, 'Documents').click();
  await expect(row(panel, 'new.txt')).toBeVisible();
  await upload(page, button(panel, 'Upload files'), 'new.txt', 'New revision');
  const conflict = page.getByRole('dialog', { name: 'Upload files' });
  await expect(conflict.getByRole('textbox', { name: 'Name' })).toHaveValue('new.txt');
  await expect(conflict.getByText('Suggested name:', { exact: false })).toHaveCount(0);
  await button(conflict, 'Replace as new version').click();
  await button(row(panel, 'new.txt'), 'Versions').click();
  await expect(panel.getByText('Version 2 · Current')).toBeVisible();
  await button(row(panel, 'Version 2 · Current'), 'Preview').click();
  await expect(panel.getByText('New revision')).toBeVisible();
  await button(panel, 'Back').click();
  await button(row(panel, 'Version 1'), 'Preview').click();
  await expect(panel.getByText('Original')).toBeVisible();
});

test('previews version-bound Markdown, text, image and sandboxed HTML', async ({
  page,
  openRoom,
}) => {
  await openRoom([
    {
      name: 'guide.md',
      revisions: [['text/markdown', '# Room Guide\n\n![Remote](https://example.test/pixel.png)']],
    },
    textFile('note.txt', 'A plain note.'),
    { name: 'photo.png', revisions: [['image/png', png]] },
    {
      name: 'page.html',
      revisions: [
        [
          'text/html',
          '<h1>Isolated page</h1><script>parent.document.body.dataset.changed = "true"</script>',
        ],
      ],
    },
  ]);
  const panel = await openPanel(page);
  const preview = (name: string) => button(row(panel, name), 'Preview').click();
  await preview('guide.md');
  await expect(panel.getByRole('heading', { name: 'Room Guide' })).toBeVisible();
  await expect(panel.locator('img')).toHaveCount(0);
  await tab(panel, 'Raw').click();
  await expect(panel.getByText(/# Room Guide/)).toBeVisible();
  await tab(panel, 'Files').click();
  await preview('note.txt');
  await expect(panel.getByText('A plain note.')).toBeVisible();
  await tab(panel, 'Files').click();
  await preview('photo.png');
  const image = panel.getByRole('img', { name: 'photo.png' });
  await expect(image).toHaveAttribute('src', /^blob:/);
  await expect(image).toHaveJSProperty('naturalWidth', 1);
  await tab(panel, 'Files').click();
  await preview('page.html');
  await tab(panel, 'Rendered').click();
  const iframe = panel.locator('iframe[title="page.html"]');
  await expect(iframe).toHaveAttribute('sandbox', '');
  await expect(iframe).toHaveAttribute('srcdoc', /^<meta http-equiv="Content-Security-Policy"/);
  await expect(iframe.contentFrame().getByRole('heading', { name: 'Isolated page' })).toBeVisible();
  await expect(page.locator('body')).not.toHaveAttribute('data-changed', 'true');
});

test('restores an old version, restores a conflicting trash entry, and confirms purge', async ({
  page,
  openRoom,
}) => {
  await openRoom([
    {
      name: 'plan.txt',
      revisions: [
        ['text/plain', 'First plan'],
        ['text/plain', 'Second plan'],
      ],
    },
  ]);
  const panel = await openPanel(page);
  await button(row(panel, 'plan.txt'), 'Versions').click();
  const old = row(panel, 'Version 1');
  await button(old, 'Preview').click();
  await expect(panel.getByText('First plan')).toBeVisible();
  await button(panel, 'Back').click();
  await button(old, 'Restore as new version').click();
  await expect(panel.getByText('Restored from version 1')).toBeVisible();
  await expect(panel.getByText('Version 3 · Current')).toBeVisible();
  await button(row(panel, 'Version 3 · Current'), 'Preview').click();
  await expect(panel.getByText('First plan')).toBeVisible();
  await button(panel, 'Back').click();
  await button(panel, 'Back').click();
  await confirmTrash(page, row(panel, 'plan.txt'));
  await upload(page, button(panel, 'Upload files'), 'plan.txt', 'Different file');
  await expect(row(panel, 'plan.txt')).toBeVisible();
  await tab(panel, 'Trash').click();
  await button(row(panel, 'plan.txt'), 'Restore').click();
  await button(
    page.getByRole('dialog', { name: 'Restore' }),
    'Restore with automatic rename'
  ).click();
  await tab(panel, 'Files').click();
  await expect(row(panel, 'plan (1).txt')).toBeVisible();
  await confirmTrash(page, row(panel, 'plan (1).txt'));
  await tab(panel, 'Trash').click();
  await button(row(panel, 'plan (1).txt'), 'Permanently delete').click();
  const confirm = page.getByRole('dialog', { name: 'Permanently delete' });
  await expect(confirm).toContainText('plan (1).txt · 1 item');
  await button(confirm, 'Permanently delete').click();
  await expect(panel.getByText('Trash is empty.')).toBeVisible();
});

test('is read-only without a write grant and fails closed on live Matrix encryption', async ({
  page,
  openRoom,
}) => {
  const backend = await openRoom([textFile('public-note.txt')], { canWrite: false });
  const panel = await openPanel(page);
  await expect(row(panel, 'public-note.txt')).toBeVisible();
  await expect(button(panel, 'Upload files')).toHaveCount(0);
  await expect(button(panel, 'Rename')).toHaveCount(0);
  const calls = backend.requests.length;
  backend.encrypt();
  await expect(panel.getByText(/disabled in encrypted rooms/)).toBeVisible();
  await expect(row(panel, 'public-note.txt')).toHaveCount(0);
  await button(panel, 'Close room files').click();
  await expect(panel).toHaveCount(0);
  await openPanel(page);
  await expect(panel.getByText(/disabled in encrypted rooms/)).toBeVisible();
  expect(backend.requests).toHaveLength(calls);
});
