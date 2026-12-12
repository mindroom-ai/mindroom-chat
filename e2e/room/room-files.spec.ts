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
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a1X0AAAAASUVORK5CYII=',
  'base64'
);

type Revision = { info: VersionInfo; bytes: Buffer };
type Stored = {
  id: string;
  parent: string | null;
  name: string;
  etag: string;
  versions: Revision[];
};
type Detached = { file: Stored; path: string };

type Seed = {
  name: string;
  parent?: string;
  revisions?: [mime: string, content: string | Buffer][];
};

function filesServer(seeds: Seed[], { canWrite = true, canPurge = true, pageSize = 50 } = {}) {
  let serial = 0;
  let etag = 0;
  const entries = new Map<string, Stored>();
  const trash = new Map<string, Detached>();
  const tickets = new Map<string, { id: string; revision: Revision }>();
  const requests: string[] = [];
  const nextEtag = () => `etag-${++etag}`;
  const append = (file: Stored, mime: string, bytes: Buffer, restored: number | null = null) => {
    file.versions.push({
      bytes,
      info: {
        version_number: file.versions.length + 1,
        size_bytes: bytes.length,
        mime_type: mime,
        actor_id: USER,
        created_at: NOW,
        sha256: 'fixture-hash',
        restored_from_version: restored,
      },
    });
    file.etag = nextEtag();
  };
  const make = (name: string, parent: string | null) => {
    const file: Stored = { id: `entry-${++serial}`, parent, name, etag: nextEtag(), versions: [] };
    entries.set(file.id, file);
    return file;
  };
  for (const seed of seeds) {
    const parent = [...entries.values()].find((item) => item.name === seed.parent);
    const file = make(seed.name, parent?.id ?? null);
    seed.revisions?.forEach(([mime, bytes]) => append(file, mime, Buffer.from(bytes)));
  }
  const pathOf = (file: Stored): string => {
    const parent = file.parent ? entries.get(file.parent) : undefined;
    return parent ? `${pathOf(parent)}/${file.name}` : file.name;
  };
  const info = (file: Stored): EntryInfo => ({
    entry_id: file.id,
    parent_id: file.parent,
    name: file.name,
    etag: file.etag,
    path: pathOf(file),
    kind: file.versions.length ? 'file' : 'folder',
    current_version: file.versions.at(-1)?.info ?? null,
    created_at: NOW,
    updated_at: NOW,
    created_by: USER,
    updated_by: USER,
  });
  const trashInfo = ({ file, path }: Detached) => {
    const { entry_id, name, kind, current_version } = info(file);
    return {
      entry_id,
      name,
      kind,
      current_version,
      etag: file.etag,
      original_path: path,
      original_parent_id: file.parent,
      item_count: 1,
      total_bytes: current_version?.size_bytes ?? 0,
      created_by: USER,
      created_at: NOW,
      updated_at: NOW,
      trashed_at: NOW,
      trashed_by: USER,
      expires_at: '2026-12-31T00:00:00Z',
      can_purge: canPurge,
    };
  };
  const quota = () => ({
    used_bytes: [...entries.values(), ...Array.from(trash.values(), ({ file }) => file)]
      .flatMap(({ versions }) => versions)
      .reduce((sum, rev) => sum + rev.bytes.length, 0),
    max_room_bytes: 100_000,
    max_file_bytes: 16_000,
    max_inline_bytes: 8_000,
    entry_count: entries.size + trash.size,
    max_entries: 1000,
  });
  const named = (name: string, parent: string | null, exclude?: string) =>
    [...entries.values()].some(
      (file) => file.name === name && file.parent === parent && file.id !== exclude
    );
  const suggested = (name: string) => name.replace(/(\.[^.]+)?$/, ' (1)$1');
  const path = (request: RequestBody, original: string | null) =>
    'parent_id' in request ? (request.parent_id ?? null) : original;

  type RequestBody = {
    parent_id?: string | null;
    name?: string;
    expected_etag?: string;
    on_conflict?: string;
    version_number?: number;
  };
  const handle = (route: Route) => {
    const request = route.request();
    const method = request.method();
    const url = new URL(request.url());
    const headers = {
      'Access-Control-Allow-Origin': request.headers().origin ?? '*',
      'Access-Control-Allow-Headers': 'authorization, content-type, range',
      'Access-Control-Allow-Methods': 'GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS',
    };
    const send = (json: unknown, status = 200) => route.fulfill({ json, status, headers });
    const reject = (status: number, code: string, extra?: object) =>
      send({ code, detail: code.replaceAll('_', ' '), ...extra }, status);
    if (method === 'OPTIONS') return route.fulfill({ status: 204, headers });
    if (url.pathname === '/api/client-sessions/health')
      return send({ status: 'ok', service: 'mindroom' });
    if (url.pathname === '/api/client-sessions' && method === 'POST') {
      return send({
        session_token: SESSION,
        user_id: USER,
        expires_at: Math.floor(Date.now() / 1000) + 3600,
      });
    }
    if (url.pathname === '/api/client/triggers') return send({ rooms: {} });
    if (!url.pathname.startsWith(FILES_PATH)) return reject(404, 'not_found');
    const sub = url.pathname.slice(FILES_PATH.length);
    requests.push(`${method} ${sub}`);
    const match = /^\/(entries|trash)\/([^/]+)(.*)$/.exec(sub);
    const id = match?.[2] ?? '';
    const tail = match?.[3] ?? '';
    if (tail === '/raw' && (method === 'GET' || method === 'HEAD')) {
      const raw = tickets.get(url.searchParams.get('ticket') ?? '');
      if (!raw || raw.id !== id || !entries.has(id)) return reject(403, 'invalid_ticket');
      const {
        bytes,
        info: { mime_type },
      } = raw.revision;
      const range = /^bytes=(\d+)-(\d*)$/.exec(request.headers().range ?? '');
      const first = Number(range?.[1] ?? 0);
      const last = Math.min(range?.[2] ? Number(range[2]) : bytes.length - 1, bytes.length - 1);
      if (range && (first > last || first >= bytes.length))
        return route.fulfill({
          status: 416,
          headers: { ...headers, 'Content-Range': `bytes */${bytes.length}` },
        });
      return route.fulfill({
        status: range ? 206 : 200,
        contentType: mime_type,
        headers: {
          ...headers,
          'Accept-Ranges': 'bytes',
          ...(range ? { 'Content-Range': `bytes ${first}-${last}/${bytes.length}` } : {}),
        },
        ...(method === 'GET' ? { body: bytes.subarray(first, last + 1) } : {}),
      });
    }
    if (request.headers().authorization !== `Bearer ${SESSION}`)
      return reject(401, 'missing_session');
    if (sub === '/status') {
      return send({
        enabled: true,
        reason: null,
        can_write: canWrite,
        can_moderate: false,
        quota: quota(),
        trash_retention_days: 30,
      } satisfies RoomFilesStatus);
    }
    if (sub === '' && method === 'GET') {
      const parent = url.searchParams.get('parent_id');
      if (parent !== null && !entries.has(parent)) return reject(404, 'entry_not_found');
      const all = [...entries.values()].filter((file) => file.parent === parent);
      const cursor = url.searchParams.get('cursor');
      const start = cursor ? Number(cursor.slice(CURSOR.length)) : 0;
      return send({
        entries: all.slice(start, start + pageSize).map(info),
        next_cursor: start + pageSize < all.length ? `${CURSOR}${start + pageSize}` : null,
      });
    }
    if (sub === '/resolve') {
      const file = [...entries.values()].find((x) => pathOf(x) === url.searchParams.get('path'));
      return file ? send(info(file)) : reject(404, 'entry_not_found');
    }
    if (sub === '/trash' && method === 'GET')
      return send({ entries: [...trash.values()].map(trashInfo), next_cursor: null });
    const read = method === 'GET' || tail === '/raw-ticket';
    const purge = match?.[1] === 'trash' && method === 'DELETE';
    if (!read && !(purge ? canPurge : canWrite))
      return reject(403, purge ? 'purge_forbidden' : 'write_forbidden');
    const body = request.headers()['content-type']?.startsWith('application/json')
      ? (request.postDataJSON() as RequestBody)
      : {};
    const check = (file: Stored) =>
      (body.expected_etag ?? url.searchParams.get('expected_etag')) === file.etag;
    if (sub === '/folders' || sub === '/upload') {
      const name = body.name ?? url.searchParams.get('name') ?? '';
      const parent = body.parent_id ?? url.searchParams.get('parent_id');
      if (named(name, parent))
        return reject(409, 'name_conflict', { suggested_name: suggested(name) });
      const file = make(name, parent);
      if (sub === '/upload')
        append(
          file,
          url.searchParams.get('mime_type') ?? 'application/octet-stream',
          request.postDataBuffer() ?? Buffer.alloc(0)
        );
      return send(info(file), 201);
    }
    if (match?.[1] === 'trash') {
      const detached = trash.get(id);
      if (!detached) return reject(404, 'entry_not_found');
      const { file } = detached;
      if (!check(file)) return reject(409, 'stale_etag');
      if (purge) {
        trash.delete(id);
        return route.fulfill({ status: 204, headers });
      }
      const parent = path(body, file.parent);
      if (parent && !entries.has(parent)) return reject(409, 'restore_parent_missing');
      let name = body.name ?? file.name;
      if (named(name, parent)) {
        if (body.on_conflict !== 'rename')
          return reject(409, 'name_conflict', { suggested_name: suggested(name) });
        name = suggested(name);
      }
      trash.delete(id);
      Object.assign(file, { name, parent, etag: nextEtag() });
      entries.set(id, file);
      return send(info(file));
    }
    const file = entries.get(id);
    if (!file) return reject(404, 'entry_not_found');
    if (tail === '/versions' && read)
      return send({
        versions: file.versions.map(({ info: rev }) => rev).reverse(),
        next_cursor: null,
      });
    if (tail === '/content' || tail === '/raw-ticket') {
      const version = body.version_number ?? Number(url.searchParams.get('version_number'));
      const revision = file.versions[version - 1];
      if (!revision) return reject(404, 'version_not_found');
      if (tail === '/content')
        return send({
          entry: info(file),
          version: revision.info,
          content: revision.bytes.toString('base64'),
          encoding: 'base64',
        });
      const ticket = `fixture-${tickets.size + 1}`;
      tickets.set(ticket, { id, revision });
      return send({ ticket, expires_at: Math.floor(Date.now() / 1000) + 60 });
    }
    if (read) return send(info(file));
    if (!check(file)) return reject(409, 'stale_etag');
    if (method === 'DELETE') {
      const detached = { file, path: pathOf(file) };
      file.etag = nextEtag();
      trash.set(id, detached);
      entries.delete(id);
      return send(trashInfo(detached));
    }
    if (method === 'PATCH') {
      const name = body.name ?? file.name;
      const parent = path(body, file.parent);
      if (named(name, parent, id))
        return reject(409, 'name_conflict', { suggested_name: suggested(name) });
      Object.assign(file, { name, parent, etag: nextEtag() });
    } else if (tail === '/upload') {
      append(
        file,
        url.searchParams.get('mime_type') ?? 'application/octet-stream',
        request.postDataBuffer() ?? Buffer.alloc(0)
      );
    } else {
      const version = Number(/^\/versions\/(\d+)\/restore$/.exec(tail)?.[1]);
      const previous = file.versions[version - 1];
      if (!previous) return reject(404, 'version_not_found');
      append(file, previous.info.mime_type, previous.bytes, version);
    }
    return send(info(file));
  };
  return {
    handle,
    requests,
    changeEtag: (name: string) => {
      const file = [...entries.values()].find((item) => item.name === name);
      if (file) file.etag = nextEtag();
    },
  };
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
        const matrix = await startMockMatrixServer(
          [matrixEvent('m.room.message', { msgtype: 'm.text', body: 'Welcome to the file room' })],
          {
            roomId: ROOM,
            roomName: 'File room',
            userId: USER,
            otherUserId: AGENT,
            otherDisplayName: 'Librarian',
            handleRequest: (req, res, url, cors) => {
              if (
                req.method !== 'POST' ||
                !/^\/_matrix\/client\/v3\/user\/[^/]+\/openid\/request_token$/.test(url.pathname)
              )
                return false;
              res.writeHead(200, { ...cors, 'Content-Type': 'application/json' });
              res.end(
                JSON.stringify({
                  access_token: 'fixture-openid',
                  token_type: 'Bearer',
                  matrix_server_name: 'localhost',
                  expires_in: 300,
                })
              );
              return true;
            },
          }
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
        const sessionId = `${matrix.baseUrl}|${USER}`;
        await page.addInitScript(
          (store) => localStorage.setItem('mindroom_multi_account_store', store),
          JSON.stringify({
            version: 1,
            activeSessionId: sessionId,
            sessions: [
              {
                sessionId,
                baseUrl: matrix.baseUrl,
                userId: USER,
                deviceId: 'E2EDEVICE',
                accessToken: 'fixture-matrix-session',
                lastUsedAt: Date.now(),
              },
            ],
          })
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
  await expect(conflict).toContainText('Suggested name: new (1).txt');
  await button(conflict, 'Replace as new version').click();
  await button(row(panel, 'new.txt'), 'Versions').click();
  await expect(panel.getByText('Version 2 · Current')).toBeVisible();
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
