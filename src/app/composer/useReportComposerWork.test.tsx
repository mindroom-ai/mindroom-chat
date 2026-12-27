// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import type { PropsWithChildren } from 'react';
import { afterEach, expect, it } from 'vitest';
import {
  createUnsavedAnswers,
  hasTransientWork,
  UnsavedAnswersContext,
} from '../navigation/unsavedMessageAnswers';
import { composerReplyDraftAtom, composerUploadItemsAtom } from './roomInputDrafts';
import { useReportComposerWork } from './useReportComposerWork';

afterEach(cleanup);

it.each(['!room:example.org', 'home-draft'])(
  'allows leaving retained board %s without relaxing automatic holds',
  (board) => {
    const store = createStore();
    const work = createUnsavedAnswers();
    const reply = composerReplyDraftAtom('!room:example.org', undefined);
    const files = composerUploadItemsAtom(board, undefined);
    const wrapper = ({ children }: PropsWithChildren) => (
      <Provider store={store}>
        <UnsavedAnswersContext value={work}>{children}</UnsavedAnswersContext>
      </Provider>
    );
    const { rerender } = renderHook(
      (transient: boolean) => useReportComposerWork(reply, files, transient),
      { initialProps: false, wrapper }
    );
    const file = new File(['notes'], 'notes.txt');
    const item = {
      file,
      originalFile: file,
      encInfo: undefined,
      metadata: { markedAsSpoiler: false },
    };
    act(() => store.set(files.pendingStaging, 1));
    expect(hasTransientWork(store.get(work))).toBe(true);
    act(() => {
      store.set(files, { type: 'PUT', item });
      store.set(files.pendingStaging, 0);
    });
    expect(store.get(files)).toContain(item);
    expect(hasTransientWork(store.get(work))).toBe(false);
    expect(store.get(work)).toMatchObject([{ kind: 'automatic' }]);
    rerender(true);
    expect(hasTransientWork(store.get(work))).toBe(true);
  }
);
