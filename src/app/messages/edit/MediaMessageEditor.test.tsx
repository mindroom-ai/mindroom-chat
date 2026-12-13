// @vitest-environment jsdom
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { RelationType, type IContent } from 'matrix-js-sdk';
import { Transforms } from 'slate';
import { describe, expect, it, vi } from 'vitest';
import { createMentionElement } from '../../editor/utils';
import { MEDIA_SPOILER_PROPERTY } from '../../matrix/send/msgContent';
import { mediaEditStrings as strings } from './strings';
import {
  currentEditor,
  deferred,
  file,
  filename,
  makeEdit,
  mockClient,
  original,
  press,
  replacement,
  roomId,
  save,
  setup,
  typeCaption,
  uploadReplacement,
} from './test-utils/mediaMessageEditor';

it('shows sanitized metadata and reverts the staged picture, revoking previews on change and unmount', async () => {
  const { container, stage, onDone, unmount } = await setup({
    content: { ...original, [MEDIA_SPOILER_PROPERTY]: true },
  });
  expect(screen.getByText('scan<U+202E>.png')).toBeDefined();
  expect(screen.getByText(/image\/png.*1.0 KB.*Spoiler/)).toBeDefined();
  expect(screen.getByRole('button', { name: strings.replaceImage })).toBeDefined();
  stage(file('stage.png', 'image/png'));
  expect(screen.getByText(strings.replacement)).toBeDefined();
  expect(screen.getByText('stage.png')).toBeDefined();
  expect(container.querySelector('img')?.getAttribute('src')).toBe('blob:staged');
  stage(file('other.png', 'image/png'));
  expect(URL.revokeObjectURL).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole('button', { name: strings.revert }));
  expect(URL.revokeObjectURL).toHaveBeenCalledTimes(2);
  expect(screen.getByText('scan<U+202E>.png')).toBeDefined();
  save();
  expect(onDone).toHaveBeenCalledOnce();
  expect(mockClient.sendMessage).not.toHaveBeenCalled();
  stage(file('stage.png', 'image/png'));
  unmount();
  expect(URL.revokeObjectURL).toHaveBeenCalledTimes(3);
});

it.each([
  ['', 'A caption'],
  ['Before', ''],
  ['Before', 'Edited'],
])('saves caption %j -> %j to the original event in the thread', async (initial, text) => {
  const { caption, onDone } = await setup({ content: { ...original, body: initial || filename } });
  expect(caption.querySelector('[data-slate-string]')?.textContent ?? '').toBe(initial);
  await typeCaption(text);
  press(caption, 'Enter', 13, { shiftKey: true });
  expect(mockClient.sendMessage).not.toHaveBeenCalled();
  press(caption, 'Enter', 13);
  await waitFor(() => expect(onDone).toHaveBeenCalledOnce());
  expect(mockClient.sendMessage).toHaveBeenCalledExactlyOnceWith(
    roomId,
    '$thread',
    expect.objectContaining({
      'm.relates_to': { rel_type: RelationType.Replace, event_id: '$target' },
      'm.new_content': expect.objectContaining({
        body: text || filename,
        filename,
        url: original.url,
      }),
    }),
    'txn-edit'
  );
});

it('stops idle Escape before the pane and treats edits to an empty caption as a no-op', async () => {
  const { caption, onDone, paneKey } = await setup();
  await typeCaption(filename);
  save();
  expect(onDone).toHaveBeenCalledOnce();
  expect(mockClient.sendMessage).not.toHaveBeenCalled();
  onDone.mockClear();
  press(caption, 'Escape', 27);
  expect(onDone).toHaveBeenCalledOnce();
  expect(paneKey).not.toHaveBeenCalled();
});

it('keeps the old filename when it is typed as a caption for a new attachment', async () => {
  const { stage, onDone } = await setup({
    content: { ...original, filename: 'old.png', body: 'old.png' },
    mediaConfig: { 'm.upload.size': 1024 },
  });
  uploadReplacement.mockResolvedValueOnce({
    ...original,
    url: 'mxc://example.org/replacement',
  });
  const stagedFile = file('new.png', 'image/png');
  stage(stagedFile);
  await typeCaption('old.png');
  save();
  await waitFor(() => expect(onDone).toHaveBeenCalledOnce());
  expect(uploadReplacement).toHaveBeenCalledExactlyOnceWith(
    expect.anything(),
    expect.anything(),
    stagedFile,
    expect.objectContaining({ uploadLimit: 1024 })
  );
  expect(mockClient.sendMessage).toHaveBeenCalledWith(
    roomId,
    '$thread',
    expect.objectContaining({
      'm.new_content': expect.objectContaining({ filename: 'new.png', body: 'old.png' }),
    }),
    'txn-edit'
  );
});

it('replaces the attachment without renotifying mentions from the latest caption', async () => {
  const mentions = { user_ids: ['@ada:example.org'], room: true };
  const previous = { ...original, body: 'For Ada and @room', 'm.mentions': mentions };
  const { stage, onDone } = await setup({ edit: makeEdit(previous) });
  stage(file());
  save();

  await waitFor(() => expect(onDone).toHaveBeenCalledOnce());
  expect(mockClient.sendMessage).toHaveBeenCalledExactlyOnceWith(
    roomId,
    '$thread',
    expect.objectContaining({
      'm.mentions': {},
      'm.new_content': expect.objectContaining({
        ...replacement,
        body: previous.body,
        'm.mentions': mentions,
      }),
    }),
    'txn-edit'
  );
});

it('only notifies new mentions when editing the latest caption', async () => {
  const ada = '@ada:example.org';
  const ben = '@ben:example.org';
  const previous = { ...original, body: 'For Ada', 'm.mentions': { user_ids: [ada] } };
  const { onDone } = await setup({ edit: makeEdit(previous) });
  await typeCaption('For ');
  await act(async () => {
    const editor = currentEditor();
    Transforms.insertNodes(editor, [
      createMentionElement(ada, 'Ada', false),
      { text: ', ' },
      createMentionElement(ben, 'Ben', false),
      { text: ' and ' },
      createMentionElement('@room', '@room', true),
    ]);
  });
  save();

  await waitFor(() => expect(onDone).toHaveBeenCalledOnce());
  expect(mockClient.sendMessage).toHaveBeenCalledExactlyOnceWith(
    roomId,
    '$thread',
    expect.objectContaining({
      'm.mentions': { user_ids: [ben], room: true },
      'm.new_content': expect.objectContaining({
        'm.mentions': { user_ids: [ada, ben], room: true },
      }),
    }),
    'txn-edit'
  );
});

it('disables all actions during upload and send, then keeps the staging and caption for retry', async () => {
  const { caption, stage, onDone, paneKey } = await setup({
    content: {
      ...original,
      body: 'Before',
      format: 'org.matrix.custom.html',
      formatted_body: '<p>Before</p>',
    },
  });
  const { promise: uploading, resolve } = deferred<IContent>();
  const { promise: saving, reject } = deferred<unknown>();
  mockClient.makeTxnId.mockReturnValueOnce('txn-failed-edit').mockReturnValueOnce('txn-retry');
  uploadReplacement.mockReturnValueOnce(uploading);
  mockClient.sendMessage.mockReturnValueOnce(saving);
  stage(file());
  save();
  const assertBusy = () => {
    for (const name of ['Save', 'Cancel', strings.replaceImage, strings.revert]) {
      expect(screen.getByRole<HTMLButtonElement>('button', { name }).disabled).toBe(true);
    }
    expect(caption.getAttribute('contenteditable')).toBe('false');
    press(caption, 'Escape', 27);
    expect(onDone).not.toHaveBeenCalled();
    expect(paneKey).not.toHaveBeenCalled();
  };
  assertBusy();
  save();
  await waitFor(() => expect(uploadReplacement).toHaveBeenCalledOnce());
  expect(mockClient.sendMessage).not.toHaveBeenCalled();
  await act(async () => resolve(replacement));
  assertBusy();
  expect(mockClient.sendMessage).toHaveBeenCalledExactlyOnceWith(
    roomId,
    '$thread',
    expect.anything(),
    'txn-failed-edit'
  );
  await act(async () => reject(new Error('Unexpected server details')));
  expect(screen.getByRole('alert').textContent).toBe(strings.failed);
  expect(screen.getByText(replacement.filename)).toBeDefined();
  expect(caption.textContent).toBe('Before');
  expect(onDone).not.toHaveBeenCalled();
  save();
  await waitFor(() => expect(onDone).toHaveBeenCalledOnce());
  expect(mockClient.sendMessage).toHaveBeenLastCalledWith(
    roomId,
    '$thread',
    expect.objectContaining({
      'm.new_content': expect.objectContaining({
        ...replacement,
        body: 'Before',
        formatted_body: '<p>Before</p>',
      }),
    }),
    'txn-retry'
  );
});

it('refuses to send a replacement without encrypted media in an encrypted room', async () => {
  const { stage, onDone } = await setup({ encrypted: true });
  stage(file());
  save();

  expect((await screen.findByRole('alert')).textContent).toBe(strings.encryptionFailed);
  expect(mockClient.sendMessage).not.toHaveBeenCalled();
  expect(onDone).not.toHaveBeenCalled();
});

describe.each(['replacement', 'caption-only'])('%s media edit', (kind) => {
  it.each([
    'an encrypted original event',
    'an encrypted latest edit',
    'a file in the latest edit',
    'a file in the original content',
  ])('fails closed with %s and no room encryption state', async (evidence) => {
    const encryptedMedia = {
      ...original,
      file: { url: original.url, key: { k: 'attachment-key' } },
    };
    const edit = makeEdit(evidence === 'a file in the latest edit' ? encryptedMedia : original);
    if (evidence === 'an encrypted latest edit')
      vi.spyOn(edit, 'isEncrypted').mockReturnValue(true);
    const { stage, onDone, event } = await setup({
      content: evidence === 'a file in the original content' ? encryptedMedia : original,
      edit,
    });
    if (evidence === 'an encrypted original event')
      vi.spyOn(event, 'isEncrypted').mockReturnValue(true);

    if (kind === 'replacement') stage(file());
    else await typeCaption('New caption');
    save();

    expect((await screen.findByRole('alert')).textContent).toBe(strings.encryptionUnavailable);
    expect(uploadReplacement).not.toHaveBeenCalled();
    expect(mockClient.sendMessage).not.toHaveBeenCalled();
    expect(onDone).not.toHaveBeenCalled();
  });

  it.each(['encrypted', 'unavailable'])(
    'fails closed when the SDK reports room crypto state as %s',
    async (cryptoState) => {
      const isEncryptionEnabledInRoom = vi.fn();
      if (cryptoState === 'encrypted') isEncryptionEnabledInRoom.mockResolvedValue(true);
      else isEncryptionEnabledInRoom.mockRejectedValue(new Error('Crypto store unavailable'));
      mockClient.getCrypto.mockReturnValue({ isEncryptionEnabledInRoom });
      const { stage, onDone } = await setup();
      if (kind === 'replacement') stage(file());
      else await typeCaption('New caption');
      save();

      expect((await screen.findByRole('alert')).textContent).toBe(strings.encryptionUnavailable);
      expect(isEncryptionEnabledInRoom).toHaveBeenCalledExactlyOnceWith(roomId);
      expect(uploadReplacement).not.toHaveBeenCalled();
      expect(mockClient.sendMessage).not.toHaveBeenCalled();
      expect(onDone).not.toHaveBeenCalled();
    }
  );
});

it('rechecks encryption when the latest revision is acknowledged during upload', async () => {
  const { event, stage, onDone } = await setup({ edit: makeEdit(original, '~room:m1', 'm1') });
  const { promise, resolve } = deferred<IContent>();
  uploadReplacement.mockReturnValueOnce(promise);
  stage(file());
  await act(async () => save());
  expect(uploadReplacement).toHaveBeenCalledOnce();

  const latestEdit = makeEdit(original, '$serverId', 'm1');
  vi.spyOn(latestEdit, 'isEncrypted').mockReturnValue(true);
  event.makeReplaced(latestEdit);
  await act(async () => resolve(replacement));

  expect((await screen.findByRole('alert')).textContent).toBe(strings.encryptionUnavailable);
  expect(mockClient.sendMessage).not.toHaveBeenCalled();
  expect(onDone).not.toHaveBeenCalled();
});

it('does not dispatch a replacement if the SDK learns the room is encrypted during upload', async () => {
  const { stage, onDone } = await setup();
  const { promise, resolve } = deferred<IContent>();
  const isEncryptionEnabledInRoom = vi
    .fn()
    .mockResolvedValueOnce(false)
    .mockResolvedValueOnce(true);
  mockClient.getCrypto.mockReturnValue({ isEncryptionEnabledInRoom });
  uploadReplacement.mockReturnValueOnce(promise);
  stage(file());
  await act(async () => save());
  expect(uploadReplacement).toHaveBeenCalledOnce();
  expect(isEncryptionEnabledInRoom).toHaveBeenCalledOnce();

  await act(async () => resolve(replacement));

  expect((await screen.findByRole('alert')).textContent).toBe(strings.encryptionUnavailable);
  expect(isEncryptionEnabledInRoom).toHaveBeenCalledTimes(2);
  expect(mockClient.sendMessage).not.toHaveBeenCalled();
  expect(onDone).not.toHaveBeenCalled();
});
