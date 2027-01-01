// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { getSessionScopedStorageKey } from '../matrix/session/sessions';
import {
  getRecallKeywordGeneration,
  getRecallSettings,
  recallKeywordConsent,
  recallUnchosen,
  setRecallSettings,
  subscribeRecallSettings,
  useRecallSettings,
  type RecallSettingsValue,
  type RecallApproval,
} from './recallSettings';
import { clearRecallSettings } from './recallSettingsStorage';

it.each([null, '{"mode":"keywords","unchosen":true}'])(
  'starts off without recording a choice for %s',
  (raw) => {
    const session = 'recall-unchosen';
    const key = getSessionScopedStorageKey(session, 'history-search-v1');
    if (raw !== null) localStorage.setItem(key, raw);
    try {
      const settings = getRecallSettings(session);
      expect(settings).toEqual({ mode: 'off' });
      expect(recallUnchosen(session)).toBe(true);
      expect(localStorage.getItem(key)).toBe(raw);

      setRecallSettings(session, settings);
      expect(getRecallSettings(session)).toEqual({ mode: 'off' });
      expect(recallUnchosen(session)).toBe(false);
      expect(localStorage.getItem(key)).toBe('{"mode":"off"}');
    } finally {
      clearRecallSettings(session);
    }
  }
);

it.each([
  ['{"mode":"off"}', { mode: 'off' }],
  ['{"mode":"keywords"}', { mode: 'keywords' }],
  ['{"mode":"keywords","review":true}', { mode: 'keywords', review: true }],
  ['{"mode":"keywords", "unchosen":true}', { mode: 'keywords' }],
])('keeps %s as a saved choice', (raw, settings) => {
  const session = 'recall-saved';
  localStorage.setItem(getSessionScopedStorageKey(session, 'history-search-v1'), raw);
  try {
    expect(getRecallSettings(session)).toEqual(settings);
    expect(recallUnchosen(session)).toBe(false);
  } finally {
    clearRecallSettings(session);
  }
});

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
  expect(recallUnchosen(session)).toBe(false);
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

it('notifies live subscribers on clear and never reuses consent after an identical cross-tab save', () => {
  const session = 'recall-live-settings';
  const otherSession = 'recall-live-other-settings';
  const key = getSessionScopedStorageKey(session, 'history-search-v1');
  const consent: RecallSettingsValue = {
    mode: 'meaning',
    approval: {
      kind: 'mindroom',
      signature: 'fixture',
      dimensions: 2,
      destination: 'https://chat.example',
      model: 'fixture',
      provider: 'fixture',
      tags: [],
    },
  };
  setRecallSettings(session, consent);
  setRecallSettings(otherSession, consent);
  const stored = localStorage.getItem(key)!;
  const { result, unmount } = renderHook(() => useRecallSettings(session));
  try {
    expect(result.current).toBe(consent);
    act(() => clearRecallSettings(session));
    expect(result.current).toEqual({ mode: 'off' });
    expect(getRecallSettings(otherSession)).toBe(consent);
    act(() => {
      localStorage.setItem(key, stored);
      window.dispatchEvent(new StorageEvent('storage', { key, newValue: stored }));
    });
    expect(result.current).toEqual(expect.objectContaining({ mode: 'meaning' }));
    expect(result.current).not.toBe(consent);
    expect(result.current.mode === 'meaning' && result.current.approval).not.toBe(consent.approval);
    expect(result.current).toBe(getRecallSettings(session));
  } finally {
    unmount();
    clearRecallSettings(session);
    clearRecallSettings(otherSession);
  }
});

it('retires a suspended tab’s approval even when another tab restores identical settings', () => {
  const session = 'recall-suspended';
  const other = 'recall-independent';
  const key = getSessionScopedStorageKey(session, 'history-search-v1');
  const consent: RecallSettingsValue = {
    mode: 'meaning',
    approval: {
      kind: 'custom',
      destination: 'https://embeddings.example/v1',
      signature: 'fixture',
      dimensions: 2,
      model: 'fixture',
      provider: 'fixture',
      tags: [],
      settings: {
        endpoint: 'https://embeddings.example/v1',
        model: 'fixture',
        queryPrefix: '',
        documentPrefix: '',
        needsKey: true,
      },
    },
  };
  setRecallSettings(session, consent);
  setRecallSettings(other, consent);
  const raw = localStorage.getItem(key)!;
  const { result, unmount } = renderHook(
    () =>
      [useRecallSettings(session), useRecallSettings(session), useRecallSettings(other)] as const
  );
  const reads: RecallSettingsValue[] = [];
  const observe = () => reads.push(getRecallSettings(session));
  const unsubscribe = [
    subscribeRecallSettings(session, () => observe()),
    subscribeRecallSettings(session, () => observe()),
  ];
  try {
    expect(result.current.every((snapshot) => snapshot === consent)).toBe(true);
    act(() => {
      // The suspended tab reads only the final value when the first event is delivered.
      localStorage.removeItem(key);
      localStorage.setItem(key, raw);
      window.dispatchEvent(
        new StorageEvent('storage', { key, oldValue: raw, storageArea: localStorage })
      );
    });
    const [first, second, independent] = result.current;
    expect(first).toEqual(consent);
    expect(first.mode === 'meaning' && first.approval).not.toBe(consent.approval);
    expect(first).toBe(second);
    expect(reads).toHaveLength(2);
    expect(reads[0]).toBe(first);
    expect(reads[1]).toBe(first);
    expect(first).toBe(getRecallSettings(session));
    expect(independent).toBe(consent);
    expect(localStorage.getItem(key)).toBe(raw);

    act(() => {
      localStorage.removeItem(key);
      // The other account was restored before this tab handled the clear.
      const otherKey = getSessionScopedStorageKey(other, 'history-search-v1');
      localStorage.removeItem(otherKey);
      localStorage.setItem(otherKey, raw);
      window.dispatchEvent(new StorageEvent('storage', { storageArea: localStorage }));
    });
    expect(result.current.slice(0, 2)).toEqual([{ mode: 'off' }, { mode: 'off' }]);
    expect(result.current[2]).toEqual(consent);
    expect(result.current[2]).not.toBe(consent);
  } finally {
    unsubscribe.forEach((stop) => stop());
    unmount();
    clearRecallSettings(session);
    clearRecallSettings(other);
  }
});

it.each(['saved here', 'made in another tab'] as const)(
  'keeps a refused Off through a remount until a Keywords choice is %s',
  (source) => {
    const session = 'recall-refusal';
    const key = getSessionScopedStorageKey(session, 'history-search-v1');
    const keywords = '{"mode":"keywords"}';
    localStorage.setItem(key, keywords);
    const hook = () => renderHook(() => useRecallSettings(session));
    let view = hook();
    const write = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('Storage full', 'QuotaExceededError');
    });
    try {
      act(() => expect(() => setRecallSettings(session, { mode: 'off' })).toThrow('Storage full'));
      expect(view.result.current).toEqual({ mode: 'off' });
      expect(recallUnchosen(session)).toBe(false);
      write.mockRestore();
      view.unmount();
      view = hook();
      expect(view.result.current).toEqual({ mode: 'off' });
      expect(localStorage.getItem(key)).toBe(keywords);
      act(() => {
        if (source === 'saved here') setRecallSettings(session, { mode: 'keywords' });
        else {
          // Another tab cleared and restored Keywords before this tab received the event.
          localStorage.removeItem(key);
          localStorage.setItem(key, keywords);
          window.dispatchEvent(new StorageEvent('storage', { key, storageArea: localStorage }));
        }
      });
      expect(view.result.current).toEqual({ mode: 'keywords' });
    } finally {
      write.mockRestore();
      view.unmount();
      clearRecallSettings(session);
    }
  }
);

it('does not make a refused meaning approval current', () => {
  const session = 'recall-refused-approval';
  const prior = getRecallSettings(session);
  const write = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new DOMException('Storage full', 'QuotaExceededError');
  });
  try {
    expect(() =>
      setRecallSettings(session, {
        mode: 'meaning',
        approval: {
          kind: 'mindroom',
          destination: 'https://search.example.test',
          model: 'fixture',
          signature: 'v1',
          provider: 'fixture',
          dimensions: 2,
          tags: [],
        },
      })
    ).toThrow('Storage full');
    expect(getRecallSettings(session)).toBe(prior);
    expect(recallUnchosen(session)).toBe(true);
  } finally {
    write.mockRestore();
    clearRecallSettings(session);
  }
});

it('stays off when settings storage throws', () => {
  const read = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
    throw new Error('Storage not allowed');
  });
  try {
    expect(getRecallSettings('recall-blocked')).toEqual({ mode: 'off' });
    expect(recallUnchosen('recall-blocked')).toBe(false);
  } finally {
    read.mockRestore();
  }
});

it.each(['{', 'null', '[]'])(
  'does not treat corrupt storage (%s) as an unset preference',
  (raw) => {
    const session = 'recall-corrupt';
    localStorage.setItem(getSessionScopedStorageKey(session, 'history-search-v1'), raw);
    expect(getRecallSettings(session)).toEqual({ mode: 'off' });
    expect(recallUnchosen(session)).toBe(false);
    clearRecallSettings(session);
  }
);

it('requires a durable choice rather than the default or a refused Keywords save to reopen a cache gate', () => {
  const session = 'recall-durable-keywords';
  try {
    expect(recallKeywordConsent(session)).toBeUndefined();
    const key = getSessionScopedStorageKey(session, 'history-search-v1');
    localStorage.setItem(key, '{"mode":"keywords","unchosen":true}');
    expect(recallKeywordConsent(session)).toBeUndefined();
    setRecallSettings(session, { mode: 'off' });
    const refused = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('Storage full', 'QuotaExceededError');
    });
    try {
      expect(() => setRecallSettings(session, { mode: 'keywords' })).toThrow('Storage full');
      expect(getRecallSettings(session).mode).toBe('keywords');
      expect(recallKeywordConsent(session)).toBeUndefined();
    } finally {
      refused.mockRestore();
    }
    setRecallSettings(session, { mode: 'keywords' });
    expect(recallKeywordConsent(session)).toEqual(expect.any(String));
    clearRecallSettings(session);
    expect(recallKeywordConsent(session)).toBeUndefined();
  } finally {
    clearRecallSettings(session);
  }
});

it('persists one keyword generation across enabled choices and keeps Off compact', () => {
  const session = 'recall-keyword-generation';
  const key = getSessionScopedStorageKey(session, 'history-search-v1');
  const meaning: RecallSettingsValue = {
    mode: 'meaning',
    approval: {
      kind: 'mindroom',
      destination: 'https://search.example.test',
      model: 'fixture',
      signature: 'v1',
      provider: 'fixture',
      dimensions: 2,
      tags: [],
    },
  };
  try {
    localStorage.setItem(key, '{"mode":"keywords"}');
    setRecallSettings(session, { mode: 'keywords' });
    expect(localStorage.getItem(key)).toBe('{"mode":"keywords"}');
    expect(recallKeywordConsent(session)).toBe(true);
    setRecallSettings(session, { mode: 'off' });
    expect(localStorage.getItem(key)).toBe('{"mode":"off"}');
    setRecallSettings(session, { mode: 'keywords' });
    const generation = recallKeywordConsent(session);
    expect(generation).toEqual(expect.stringMatching(/^[a-f0-9-]{36}$/));
    for (const choice of [
      meaning,
      { mode: 'keywords', review: true },
      { mode: 'keywords' },
    ] as const) {
      setRecallSettings(session, choice);
      window.dispatchEvent(new StorageEvent('storage', { key, storageArea: localStorage }));
      expect(recallKeywordConsent(session)).toBe(generation);
      expect(getRecallKeywordGeneration(session)).toBe(generation);
    }
    setRecallSettings(session, { mode: 'off' });
    expect(localStorage.getItem(key)).toBe('{"mode":"off"}');
    setRecallSettings(session, meaning);
    expect(recallKeywordConsent(session)).toEqual(expect.any(String));
    expect(recallKeywordConsent(session)).not.toBe(generation);
  } finally {
    clearRecallSettings(session);
  }
});

it('does not authorize a refused exit from cached Off with previously stored consent', () => {
  const session = 'recall-keyword-cached-off';
  const write = vi.spyOn(Storage.prototype, 'setItem');
  try {
    setRecallSettings(session, { mode: 'off' });
    setRecallSettings(session, { mode: 'keywords' });
    const before = recallKeywordConsent(session);
    expect(before).toEqual(expect.any(String));
    write.mockImplementation(() => {
      throw new DOMException('Storage full', 'QuotaExceededError');
    });
    expect(() => setRecallSettings(session, { mode: 'off' })).toThrow('Storage full');
    expect(getRecallKeywordGeneration(session)).toBeNull();
    expect(() => setRecallSettings(session, { mode: 'keywords' })).toThrow('Storage full');
    expect(recallKeywordConsent(session)).toBe(before);
    expect(getRecallKeywordGeneration(session)).not.toBe(before);
    write.mockRestore();
    setRecallSettings(session, { mode: 'keywords' });
    expect(recallKeywordConsent(session)).toEqual(expect.any(String));
    expect(recallKeywordConsent(session)).not.toBe(before);
    expect(recallKeywordConsent(session)).toBe(getRecallKeywordGeneration(session));
  } finally {
    write.mockRestore();
    clearRecallSettings(session);
  }
});
