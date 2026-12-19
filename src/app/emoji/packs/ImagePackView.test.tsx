// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { createClient, MatrixEvent, Room } from 'matrix-js-sdk';
import { afterEach, expect, it } from 'vitest';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import { AccountDataEvent } from '../../matrix/types/accountData';
import { StateEvent } from '../../matrix/types/room';
import { ImagePackView } from './ImagePackView';

afterEach(cleanup);

it.each([
  ['room', ' \t ', 'Unknown'],
  ['room', 'Party Animals', 'Party Animals'],
  ['personal', ' \t ', 'Personal Pack'],
])('shows the %s pack name %j as %j', (kind, name, expected) => {
  const userId = '@viewer:example.org';
  const client = createClient({ baseUrl: 'https://example.org', userId });
  const address = kind === 'room' ? { roomId: '!room:example.org', stateKey: 'party' } : undefined;
  const content = { pack: { display_name: name } };
  if (address) {
    const room = new Room(address.roomId, client, userId);
    client.store.storeRoom(room);
    room.currentState.setStateEvents([
      new MatrixEvent({
        type: StateEvent.PoniesRoomEmotes,
        room_id: address.roomId,
        state_key: address.stateKey,
        content,
      }),
    ]);
  } else {
    client.store.storeAccountDataEvents([
      new MatrixEvent({ type: AccountDataEvent.PoniesUserEmotes, content }),
    ]);
  }

  render(
    <MatrixClientProvider value={client}>
      <ImagePackView address={address} requestClose={() => undefined} />
    </MatrixClientProvider>
  );
  expect(screen.getByText(expected)).toBeTruthy();
});
