// @vitest-environment jsdom
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import {
  EventStatus,
  EventType,
  MatrixEvent,
  RelationType,
  type IContent,
  type Room,
} from 'matrix-js-sdk';
import { expect, it, vi } from 'vitest';
import { closeClient } from '../../matrix/client/closeClient';
import { mediaEditStrings as strings } from './strings';
import {
  deferred,
  file,
  filename,
  makeEdit,
  makeMessage,
  makeMockClient,
  mockClient,
  original,
  replacement,
  roomId,
  save,
  setup,
  typeCaption,
  uploadReplacement,
} from './test-utils/mediaMessageEditor';

const retainNoop = () => () => undefined;
const replaceExternally = (event: MatrixEvent, content: IContent) =>
  event.makeReplaced(makeEdit(content));
const pendingEdit = () => {
  const edit = makeEdit(replacement, '~room:m1');
  edit.setTxnId('m1');
  edit.setStatus(EventStatus.SENDING);
  return edit;
};

it.each(['Done', 'Cancel', 'switch row'] as const)(
  'retains the row on open and releases it on %s',
  async (action) => {
    const release = vi.fn();
    const releaseSwitched = vi.fn();
    const retainRow = vi.fn(() => releaseSwitched).mockReturnValueOnce(release);
    const { stage, showEditor, onDone } = await setup({ retainRow });
    await waitFor(() => expect(retainRow).toHaveBeenCalledExactlyOnceWith('$target'));

    stage(file());
    await typeCaption('Unsaved caption');
    expect(retainRow).toHaveBeenCalledOnce();
    expect(release).not.toHaveBeenCalled();
    onDone.mockImplementation(() => showEditor());

    if (action === 'switch row') {
      showEditor('other', makeMessage(original, '$other'));
      await waitFor(() => expect(retainRow).toHaveBeenCalledTimes(2));
      expect(retainRow).toHaveBeenLastCalledWith('$other');
      expect(releaseSwitched).not.toHaveBeenCalled();
    } else {
      if (action === 'Done') await act(async () => save());
      else fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      expect(onDone).toHaveBeenCalledOnce();
      expect(screen.queryByLabelText(strings.caption)).toBeNull();
      expect(retainRow).toHaveBeenCalledOnce();
    }
    expect(release).toHaveBeenCalledOnce();
  }
);

it.each([false, true])(
  'dispatch after the editor unmounts depends on whether its view closed (%s)',
  async (closed) => {
    const { stage, showEditor, unmount, onDone } = await setup({ retainRow: retainNoop });
    const { promise, resolve } = deferred<IContent>();
    uploadReplacement.mockReturnValueOnce(promise);
    stage(file());
    await act(async () => save());
    const signal = uploadReplacement.mock.calls[0]?.[3].signal;
    expect(signal?.aborted).toBe(false);
    showEditor();
    if (closed) unmount();
    expect(signal?.aborted).toBe(closed);
    await act(async () => resolve(replacement));
    expect(mockClient.sendMessage).toHaveBeenCalledTimes(closed ? 0 : 1);
    expect(onDone).not.toHaveBeenCalled();
  }
);

it('does not dispatch a detached replacement after a newer caption saves on the same event', async () => {
  const { stage, showEditor, onDone } = await setup({ retainRow: retainNoop });
  const { promise, resolve } = deferred<IContent>();
  uploadReplacement.mockReturnValueOnce(promise);
  stage(file());
  await act(async () => save());
  expect(uploadReplacement).toHaveBeenCalledOnce();

  showEditor();
  expect(screen.queryByLabelText(strings.caption)).toBeNull();
  await act(async () => showEditor('second'));
  await screen.findByLabelText(strings.caption);
  await typeCaption('Newer caption');
  save();
  await waitFor(() => expect(onDone).toHaveBeenCalledOnce());

  // The server accepted the caption, but this event has not received the new revision yet.
  await act(async () => resolve(replacement));
  expect(mockClient.sendMessage).toHaveBeenCalledExactlyOnceWith(
    roomId,
    '$thread',
    expect.objectContaining({
      'm.relates_to': { rel_type: RelationType.Replace, event_id: '$target' },
      'm.new_content': expect.objectContaining({ body: 'Newer caption', url: original.url }),
    }),
    'txn-edit'
  );
});

it.each([
  ['untouched caption', ''],
  ['filename as caption', filename],
])(
  'does not supersede a detached replacement when a reopened editor saves with %s',
  async (_, text) => {
    const { stage, showEditor, onDone } = await setup({ retainRow: retainNoop });
    const { promise, resolve } = deferred<IContent>();
    uploadReplacement.mockReturnValueOnce(promise);
    stage(file());
    await act(async () => save());
    expect(uploadReplacement).toHaveBeenCalledOnce();
    showEditor();
    await act(async () => showEditor('second'));
    if (text) await typeCaption(text);
    save();
    expect(onDone).toHaveBeenCalledOnce();
    expect(mockClient.sendMessage).not.toHaveBeenCalled();
    showEditor();

    await act(async () => resolve(replacement));
    expect(mockClient.sendMessage).toHaveBeenCalledExactlyOnceWith(
      roomId,
      '$thread',
      expect.objectContaining({
        'm.relates_to': { rel_type: RelationType.Replace, event_id: '$target' },
        'm.new_content': expect.objectContaining(replacement),
      }),
      'txn-edit'
    );
  }
);

it('does not upload a staged attachment if the caption changed after opening the editor', async () => {
  const { stage, event, onDone } = await setup();
  stage(file());
  replaceExternally(event, { ...original, body: 'Edited from another device' });

  await act(async () => save());
  expect(screen.getByRole('alert').textContent).toBe(strings.targetUnavailable);
  expect(uploadReplacement).not.toHaveBeenCalled();
  expect(mockClient.sendMessage).not.toHaveBeenCalled();
  expect(onDone).not.toHaveBeenCalled();
});

it.each(['in place', 'send then sync', 'sync first'] as const)(
  'saves a caption after the pending edit is acknowledged before Save (%s)',
  async (acknowledgment) => {
    const pending = pendingEdit();
    const { event, onDone } = await setup({ edit: pending });
    await typeCaption('Caption for the replacement');
    if (acknowledgment !== 'sync first') {
      pending.setStatus(EventStatus.SENT);
      pending.replaceLocalEventId('$serverId');
    }
    if (acknowledgment !== 'in place') {
      event.makeReplaced(
        makeEdit(replacement, '$serverId', acknowledgment === 'sync first' ? 'm1' : undefined)
      );
    }

    await act(async () => save());
    expect(screen.queryByRole('alert')).toBeNull();
    expect(onDone).toHaveBeenCalledOnce();
    expect(mockClient.sendMessage).toHaveBeenCalledExactlyOnceWith(
      roomId,
      '$thread',
      expect.objectContaining({
        'm.new_content': expect.objectContaining({
          ...replacement,
          body: 'Caption for the replacement',
        }),
      }),
      'txn-edit'
    );
  }
);

it('saves a replacement when the pending edit is acknowledged during upload', async () => {
  const { event, stage, onDone } = await setup({ edit: pendingEdit() });
  const { promise, resolve } = deferred<IContent>();
  uploadReplacement.mockReturnValueOnce(promise);
  stage(file('next.pdf'));
  await act(async () => save());
  expect(uploadReplacement).toHaveBeenCalledOnce();
  expect(mockClient.sendMessage).not.toHaveBeenCalled();

  event.makeReplaced(makeEdit(replacement, '$serverId', 'm1'));
  await act(async () => resolve({ ...replacement, url: 'mxc://example.org/next' }));
  expect(screen.queryByRole('alert')).toBeNull();
  expect(mockClient.sendMessage).toHaveBeenCalledOnce();
  expect(onDone).toHaveBeenCalledOnce();
});

it('does not apply a caption if a different attachment replaces the pending edit', async () => {
  const { event, onDone } = await setup({ edit: pendingEdit() });
  await typeCaption('Caption for the replacement');
  replaceExternally(event, original);

  await act(async () => save());
  expect(mockClient.sendMessage).not.toHaveBeenCalled();
  expect(screen.getByRole('alert').textContent).toBe(strings.targetUnavailable);
  expect(onDone).not.toHaveBeenCalled();
});

it('closes on an untouched Save even if the revision changed after opening the editor', async () => {
  const { event, onDone } = await setup();
  replaceExternally(event, replacement);

  save();
  expect(onDone).toHaveBeenCalledOnce();
  expect(mockClient.sendMessage).not.toHaveBeenCalled();
  expect(screen.queryByRole('alert')).toBeNull();
});

it.each([false, true])(
  'does not clobber a newer external revision that arrives mid-upload (detached: %s)',
  async (detached) => {
    const { stage, event, showEditor, onDone } = await setup({ retainRow: retainNoop });
    const { promise, resolve } = deferred<IContent>();
    uploadReplacement.mockReturnValueOnce(promise);
    stage(file());
    await act(async () => save());
    if (detached) showEditor();
    replaceExternally(event, { ...original, body: 'Edited from another device' });
    await act(async () => resolve(replacement));
    expect(mockClient.sendMessage).not.toHaveBeenCalled();
    expect(onDone).not.toHaveBeenCalled();
    if (!detached) expect(screen.getByRole('alert').textContent).toBe(strings.targetUnavailable);
  }
);

it.each(['unmounted', 'redacted', 'undecrypted'])(
  'does not dispatch after a target becomes %s during upload',
  async (state) => {
    const { stage, event, unmount, onDone } = await setup();
    const { promise, resolve } = deferred<IContent>();
    uploadReplacement.mockReturnValueOnce(promise);
    stage(file());
    await act(async () => save());
    if (state === 'unmounted') unmount();
    else if (state === 'redacted') {
      event.makeRedacted(
        new MatrixEvent({ type: EventType.RoomRedaction, event_id: '$redaction' }),
        {
          getUnfilteredTimelineSet: () => undefined,
        } as unknown as Room
      );
    } else {
      const pending = new MatrixEvent({
        event_id: '$pending',
        type: EventType.RoomMessageEncrypted,
        sender: mockClient.getUserId(),
        room_id: roomId,
      });
      vi.spyOn(pending, 'isDecryptionFailure').mockReturnValue(true);
      event.makeReplaced(pending);
    }
    await act(async () => resolve(replacement));
    expect(mockClient.sendMessage).not.toHaveBeenCalled();
    expect(onDone).not.toHaveBeenCalled();
    if (state !== 'unmounted')
      expect(screen.getByRole('alert').textContent).toBe(strings.targetUnavailable);
  }
);

it('aborts a replacement upload when the client closes with the editor still mounted', async () => {
  const client = makeMockClient();
  const { matrixClient, stage, onDone } = await setup({ client, retainRow: retainNoop });
  const { promise, resolve } = deferred<IContent>();
  uploadReplacement.mockReturnValueOnce(promise);
  stage(file());
  await act(async () => save());
  expect(uploadReplacement).toHaveBeenCalledOnce();
  const signal = uploadReplacement.mock.calls[0]?.[3].signal;
  expect(signal?.aborted).toBe(false);

  closeClient(matrixClient);
  expect(signal?.aborted).toBe(true);
  await act(async () => resolve(replacement));

  expect(screen.getByLabelText(strings.caption)).toBeDefined();
  expect(client.sendMessage).not.toHaveBeenCalled();
  expect(onDone).not.toHaveBeenCalled();
});

it.each(['replacement', 'caption-only'])(
  'does not start a %s save on a closed client',
  async (kind) => {
    const client = makeMockClient();
    const { matrixClient, stage, onDone } = await setup({ client, retainRow: retainNoop });
    if (kind === 'replacement') stage(file());
    else await typeCaption('New caption');
    closeClient(matrixClient);
    await act(async () => save());

    expect(client.getCrypto).not.toHaveBeenCalled();
    expect(uploadReplacement).not.toHaveBeenCalled();
    expect(client.sendMessage).not.toHaveBeenCalled();
    expect(onDone).not.toHaveBeenCalled();
  }
);

it.each(['before upload', 'before send'])(
  'rejects a newer revision arriving during the crypto check %s',
  async (phase) => {
    const { promise, resolve } = deferred<boolean>();
    const isEncryptionEnabledInRoom = vi.fn().mockResolvedValue(false);
    if (phase === 'before send') isEncryptionEnabledInRoom.mockResolvedValueOnce(false);
    isEncryptionEnabledInRoom.mockReturnValueOnce(promise);
    mockClient.getCrypto.mockReturnValue({ isEncryptionEnabledInRoom });
    const { stage, event, onDone } = await setup();
    stage(file());
    await act(async () => save());
    expect(uploadReplacement).toHaveBeenCalledTimes(phase === 'before upload' ? 0 : 1);

    replaceExternally(event, { ...original, body: 'Newer caption' });
    await act(async () => resolve(false));

    expect((await screen.findByRole('alert')).textContent).toBe(strings.targetUnavailable);
    expect(uploadReplacement).toHaveBeenCalledTimes(phase === 'before upload' ? 0 : 1);
    expect(mockClient.sendMessage).not.toHaveBeenCalled();
    expect(onDone).not.toHaveBeenCalled();
  }
);

it('does not send when the client closes during the final crypto check', async () => {
  const client = makeMockClient();
  const { matrixClient, onDone } = await setup({ client, retainRow: retainNoop });
  const { promise, resolve } = deferred<boolean>();
  const isEncryptionEnabledInRoom = vi
    .fn()
    .mockResolvedValueOnce(false)
    .mockReturnValueOnce(promise);
  client.getCrypto.mockReturnValue({ isEncryptionEnabledInRoom });
  await typeCaption('New caption');
  await act(async () => save());
  expect(isEncryptionEnabledInRoom).toHaveBeenCalledTimes(2);
  expect(client.sendMessage).not.toHaveBeenCalled();

  closeClient(matrixClient);
  await act(async () => resolve(false));

  expect(client.sendMessage).not.toHaveBeenCalled();
  expect(onDone).not.toHaveBeenCalled();
});
