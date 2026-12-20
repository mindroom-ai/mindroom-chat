// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { type IContent, MatrixClient, MatrixEvent, MemoryStore, Room } from 'matrix-js-sdk';
import { afterEach, expect, it, vi } from 'vitest';
import { MatrixClientProvider } from '../../../matrix/hooks/useMatrixClient';
import { installEventContentGuard } from '../../../matrix/protocol/untrustedContent';
import { RoomDeveloperToolsPage } from './RoomDeveloperToolsPage';

const ROOM = '!room:example.org';
const USER = '@editor:example.org';
const STATE_KEY = 'my document';
const TYPE = 'org.example.document';
const DOCUMENT = {
  title: 'Before',
  'm.new_content': [1, 2],
  'm.relates_to': { rel_type: { custom: true }, event_id: 42 },
  'io.mindroom.ai_run': { model: 'example' },
  description: '<em>Text only</em>',
};

// Matrix receives arbitrary JSON even where the SDK's types describe message-shaped content.
const documentContent = () => structuredClone(DOCUMENT) as unknown as IContent;

installEventContentGuard();
afterEach(cleanup);

const stateEvent = () =>
  new MatrixEvent({
    type: TYPE,
    state_key: STATE_KEY,
    room_id: ROOM,
    sender: USER,
    event_id: '$original',
    content: documentContent(),
  });

const setup = (event: MatrixEvent) => {
  const fetchFn = vi.fn<typeof fetch>(async () => Response.json({ event_id: '$updated' }));
  const store = new MemoryStore();
  const client = new MatrixClient({ baseUrl: 'https://example.org', userId: USER, store, fetchFn });
  const room = new Room(ROOM, client, USER);
  store.storeRoom(room);
  if (event.isState()) room.currentState.setStateEvents([event]);
  else room.addAccountData([event]);
  render(
    <MatrixClientProvider value={client}>
      <RoomDeveloperToolsPage room={room} requestClose={vi.fn()} />
    </MatrixClientProvider>
  );
  return { client, room, fetchFn };
};

const expand = (label: string) => {
  fireEvent.click(screen.getByRole('button', { name: `Expand ${label}` }));
  return screen.getByText(/^\{/, { selector: 'pre' });
};

const readPreview = (preview: HTMLElement): unknown => {
  const text = preview.textContent;
  if (!text) throw new Error('Expected JSON text in the event preview');
  return JSON.parse(text);
};

const openDraft = () => {
  fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
  return screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'JSON Content' });
};

const save = () => fireEvent.click(screen.getByRole('button', { name: 'Save' }));

it.each(['state', 'account data'] as const)('round-trips the room %s JSON', async (kind) => {
  const state = kind === 'state';
  const event = state ? stateEvent() : new MatrixEvent({ type: TYPE, content: documentContent() });
  const { fetchFn } = setup(event);
  const preview = expand(state ? STATE_KEY : TYPE);
  const expectedPreview = state ? { ...event.event, content: DOCUMENT } : DOCUMENT;
  expect.soft(readPreview(preview)).toEqual(expectedPreview);
  expect(preview.querySelector('em')).toBeNull();

  const draft = openDraft();
  expect.soft(JSON.parse(draft.value)).toEqual(DOCUMENT);
  fireEvent.change(draft, { target: { value: draft.value.replace('Before', 'After') } });
  save();

  await waitFor(() => expect(screen.queryByRole('button', { name: 'Save' })).toBeNull());
  expect(fetchFn).toHaveBeenCalledOnce();
  const [url, init] = fetchFn.mock.calls[0]!;
  expect(init?.method).toBe('PUT');
  expect(new URL(String(url)).pathname).toBe(
    state
      ? `/_matrix/client/v3/rooms/!room%3Aexample.org/state/${TYPE}/my%20document`
      : `/_matrix/client/v3/user/%40editor%3Aexample.org/rooms/!room%3Aexample.org/account_data/${TYPE}`
  );
  expect(JSON.parse(String(init?.body))).toEqual({ ...DOCUMENT, title: 'After' });
  expect(event.event.content).toEqual(DOCUMENT);
  expect(event.getContent()).toEqual({ title: DOCUMENT.title, description: DOCUMENT.description });
  expect(event.getWireContent()).not.toHaveProperty('m.relates_to');
});

it('rejects non-object drafts and sends intentional deletions as written', async () => {
  const { fetchFn } = setup(stateEvent());
  expand(STATE_KEY);
  const draft = openDraft();
  fireEvent.change(draft, { target: { value: '[]' } });
  save();
  expect(screen.getByRole('alert')).toBeTruthy();
  expect(fetchFn).not.toHaveBeenCalled();

  fireEvent.change(draft, { target: { value: '{"title":"Before"}' } });
  save();
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Save' })).toBeNull());
  expect(fetchFn).toHaveBeenCalledOnce();
  expect(JSON.parse(String(fetchFn.mock.calls[0]?.[1]?.body))).toEqual({ title: 'Before' });
});

it.each([
  ['local', {}],
  ['actual', { membership: 'join' }],
] as const)('shows only the content the SDK exposes after %s redaction', (kind, content) => {
  const event = new MatrixEvent({
    ...stateEvent().event,
    type: 'm.room.member',
    state_key: USER,
    content: { ...documentContent(), membership: 'join', displayname: 'Pruned name' },
  });
  const { room } = setup(event);
  const redaction = new MatrixEvent({ type: 'm.room.redaction', content: {} });
  if (kind === 'local') event.markLocallyRedacted(redaction);
  else event.makeRedacted(redaction, room);

  expect.soft(readPreview(expand(USER))).toHaveProperty('content', content);
  expect(JSON.parse(openDraft().value)).toEqual(content);
});

const WIRE = { ciphertext: 'opaque payload', 'org.example.wire_only': true };
const WIRE_STATE_KEY = `${TYPE}:${STATE_KEY}`;
const encryptedStateEvent = () =>
  new MatrixEvent({
    room_id: ROOM,
    type: 'm.room.encrypted',
    state_key: WIRE_STATE_KEY,
    content: WIRE,
  });

it('previews the encrypted envelope without allowing edits before decryption', () => {
  const { fetchFn } = setup(encryptedStateEvent());
  expect(readPreview(expand(WIRE_STATE_KEY))).toEqual({
    room_id: ROOM,
    type: 'm.room.encrypted',
    state_key: WIRE_STATE_KEY,
    content: {},
  });
  expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
  expect(fetchFn).not.toHaveBeenCalled();
});

it('does not offer to edit the SDK placeholder after decryption fails', async () => {
  const event = encryptedStateEvent();
  setup(event);
  await event.attemptDecryption({
    decryptEvent: () => Promise.reject(new Error('No key')),
  } as never);
  expect(event.isDecryptionFailure()).toBe(true);
  expect(readPreview(expand(WIRE_STATE_KEY))).toEqual({ ...event.event, content: {} });
  expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull();
});

it('still lets developers edit a genuinely empty decrypted document', () => {
  const event = new MatrixEvent({ ...stateEvent().event, content: {} });
  event.makeEncrypted('m.room.encrypted', WIRE, '', '');
  setup(event);
  expect(readPreview(expand(STATE_KEY))).toHaveProperty('content', {});
  expect(openDraft().value).toBe('{}');
});

it('edits clear state content but sends the post-encryption wire event', async () => {
  const event = stateEvent();
  event.makeEncrypted('m.room.encrypted', WIRE, '', '');
  const { client, fetchFn } = setup(event);
  client.enableEncryptedStateEvents = true;
  // Stand in for crypto, not the SDK's decisions about whether and where to send encrypted state.
  const encryptEvent = vi.fn((outgoing: MatrixEvent) => {
    outgoing.makeEncrypted('m.room.encrypted', WIRE, '', '');
    return Promise.resolve();
  });
  Object.assign(client, {
    cryptoBackend: {
      isEncryptionEnabledInRoom: () => Promise.resolve(true),
      isStateEncryptionEnabledInRoom: () => Promise.resolve(true),
      encryptEvent,
    },
  });

  const preview = expand(STATE_KEY);
  expect(readPreview(preview)).toEqual({
    ...event.event,
    type: TYPE,
    state_key: STATE_KEY,
    content: DOCUMENT,
  });
  expect(JSON.parse(openDraft().value)).toEqual(DOCUMENT);
  save();
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Save' })).toBeNull());
  expect(encryptEvent).toHaveBeenCalledOnce();
  expect(fetchFn).toHaveBeenCalledOnce();
  const [url, init] = fetchFn.mock.calls[0]!;
  expect(new URL(String(url)).pathname).toBe(
    `/_matrix/client/v3/rooms/!room%3Aexample.org/state/m.room.encrypted/${TYPE}%3Amy%20document`
  );
  expect(JSON.parse(String(init?.body))).toEqual(WIRE);
});
