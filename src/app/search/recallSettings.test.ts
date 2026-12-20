// @vitest-environment jsdom
import { expect, it } from 'vitest';
import { getSessionScopedStorageKey } from '../matrix/session/sessions';
import {
  clearRecallSettings,
  getRecallSettings,
  setRecallSettings,
  type RecallApproval,
} from './recallSettings';

it('isolates approval per account, validates reloaded destinations, and resets on logout', () => {
  const destination = 'https://embeddings.example/v1/embeddings';
  const approval: RecallApproval = {
    kind: 'custom',
    destination,
    signature: 'fixture',
    dimensions: 2,
    model: 'fixture',
    provider: 'OpenAI-compatible',
    tags: [],
    settings: {
      endpoint: destination,
      model: 'fixture',
      queryPrefix: 'question:',
      documentPrefix: 'passage:',
      needsKey: true,
    },
  };
  const session = 'recall-account-one';
  const storageKey = getSessionScopedStorageKey(session, 'history-search-v1');
  expect(getRecallSettings(session)).toEqual({ mode: 'off' });
  setRecallSettings(session, { mode: 'meaning', approval });
  expect(getRecallSettings(session)).toEqual({ mode: 'meaning', approval });
  expect(getRecallSettings('recall-account-two')).toEqual({ mode: 'off' });
  localStorage.setItem(
    storageKey,
    JSON.stringify({
      mode: 'meaning',
      approval: { ...approval, destination: 'https://changed.example' },
    })
  );
  expect(getRecallSettings(session)).toEqual({ mode: 'keywords' });
  setRecallSettings(session, { mode: 'keywords', review: true });
  expect(getRecallSettings(session)).toEqual({ mode: 'keywords', review: true });
  expect(localStorage.getItem(storageKey)).not.toContain('embeddings.example');
  clearRecallSettings(session);
  expect(localStorage.getItem(storageKey)).toBeNull();
  expect(getRecallSettings(session)).toEqual({ mode: 'off' });
});
