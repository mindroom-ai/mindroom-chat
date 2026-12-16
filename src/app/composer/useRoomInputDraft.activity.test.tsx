// @vitest-environment jsdom
import { act, render } from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import { Activity } from 'react';
import { createEditor, Node, Transforms, type Editor } from 'slate';
import { withHistory } from 'slate-history';
import { Editable, Slate, withReact } from 'slate-react';
import { expect, it } from 'vitest';
import {
  ALL_THREADS_SCOPE_KEY,
  getSpaceThreadsDraftKey,
  roomIdToMsgDraftAtomFamily,
} from './roomInputDrafts';
import { useRoomInputDraft } from './useRoomInputDraft';

const draftKey = getSpaceThreadsDraftKey('@draft-user:example.org', ALL_THREADS_SCOPE_KEY);

function Composer({ editor }: { editor: Editor }) {
  const { initialValue, saveDraft } = useRoomInputDraft(editor, draftKey);
  return (
    <Slate editor={editor} initialValue={initialValue} onChange={saveDraft}>
      <Editable aria-label="Message" />
    </Slate>
  );
}

it('restores dictation finished while the untouched Threads composer was hidden', async () => {
  const editor = withReact(withHistory(createEditor()));
  const store = createStore();
  const draftAtom = roomIdToMsgDraftAtomFamily(draftKey);
  const tree = (mode: 'visible' | 'hidden') => (
    <Provider store={store}>
      <Activity mode={mode}>
        <Composer editor={editor} />
      </Activity>
    </Provider>
  );
  const view = render(tree('visible'));
  view.rerender(tree('hidden'));
  store.set(draftAtom, [{ type: 'paragraph', children: [{ text: 'Dictated text' }] }]);
  expect(Node.string(editor)).toBe('');

  await act(async () => view.rerender(tree('visible')));
  expect(view.getByLabelText('Message').textContent).toBe('Dictated text');
  await act(async () => Transforms.insertText(editor, ' continued'));
  expect(store.get(draftAtom)).toEqual([
    { type: 'paragraph', children: [{ text: 'Dictated text continued' }] },
  ]);
});
