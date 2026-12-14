import { useState } from 'react';
import { Box, toRem } from 'folds';
import { createClient } from 'matrix-js-sdk';
import { SecretRequestCard } from '../../src/app/approvals/SecretRequestCard';
import { ComposerAiEdit } from '../../src/app/composer/aiEdit/ComposerAiEdit';
import { ClientConfigProvider } from '../../src/app/config/useClientConfig';
import { MatrixClientProvider } from '../../src/app/matrix/hooks/useMatrixClient';

export function TouchFamilies() {
  const userId = '@gardener:example.invalid';
  const [client] = useState(() => createClient({ baseUrl: location.origin, userId }));
  const noop = () => undefined;
  const ai = {
    selection: null,
    showButton: true,
    showVoice: true,
    open: () => true,
    close: noop,
    clear: noop,
    onChange: noop,
    onKeyDown: noop,
    submit: noop,
    speak: noop,
    applyVoice: noop,
    retry: noop,
    undo: noop,
  };
  return (
    <Box direction="Column" gap="400" style={{ inlineSize: toRem(280), padding: toRem(8) }}>
      <ComposerAiEdit phone ai={{ ...ai, panel: { kind: 'prompt', selection: false } }} />
      <ComposerAiEdit
        phone
        ai={{
          ...ai,
          panel: { kind: 'error', problem: 'rewriteError', retry: 'rewrite', floating: false },
        }}
      />
      <MatrixClientProvider value={client}>
        <ClientConfigProvider
          value={{ mindroom: { computers: { apiUrl: 'https://example.invalid' } } }}
        >
          <SecretRequestCard
            request={{
              kind: 'temporary',
              status: 'pending',
              requestId: 'test-request',
              requesterId: userId,
              reason: 'Inspect the orchard map.',
              expiresAt: Date.now() + 60_000,
              env: 'EXAMPLE_TOKEN',
              keep: { memory: 300, disk: 3600 },
              kept: null,
            }}
            roomId="!orchard:example.invalid"
            agentUserId="@mindroom_writer:example.invalid"
          />
        </ClientConfigProvider>
      </MatrixClientProvider>
    </Box>
  );
}
