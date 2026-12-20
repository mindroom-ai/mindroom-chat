// @vitest-environment jsdom
import { createClient } from 'matrix-js-sdk';
import { createElement } from 'react';
import { act, create } from 'react-test-renderer';
import { expect, it, vi } from 'vitest';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import { rememberRecallProvider } from '../../search/RecallFeature';
import {
  recallSessionId,
  setRecallSettings,
  type RecallApproval,
} from '../../search/recallSettings';
import { RecallSettings } from './RecallSettings';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

it('asks for the key only when the exact approval has no retained provider offline', () => {
  const offline = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
  const mx = createClient({ baseUrl: 'https://matrix.example', userId: '@reader:example.org' });
  const session = recallSessionId(mx)!;
  const info = {
    destination: 'https://provider.example',
    model: 'test',
    provider: 'custom',
    tags: [],
    signature: 'v1',
    dimensions: 2,
  };
  const approval: RecallApproval = {
    ...info,
    kind: 'custom',
    settings: {
      endpoint: info.destination,
      model: info.model,
      queryPrefix: '',
      documentPrefix: '',
      needsKey: true,
    },
  };
  setRecallSettings(session, { mode: 'meaning', approval });
  const view = () =>
    createElement(MatrixClientProvider, { value: mx }, createElement(RecallSettings));
  let rendered!: ReturnType<typeof create>;
  act(() => {
    rendered = create(view());
  });
  const hasHint = () => JSON.stringify(rendered.toJSON()).includes('recall.keyExpired');
  try {
    expect(hasHint()).toBe(true);
    rememberRecallProvider(mx, approval, { ...info, maxBatch: 1, embed: vi.fn() });
    act(() => rendered.update(view()));
    expect(hasHint()).toBe(false);
    act(() => setRecallSettings(session, { mode: 'meaning', approval: { ...approval } }));
    expect(hasHint()).toBe(true);
  } finally {
    act(() => rendered.unmount());
    setRecallSettings(session, { mode: 'off' });
    offline.mockRestore();
  }
});
