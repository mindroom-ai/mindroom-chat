import { createContext, useCallback, useContext, useState, type ComponentProps } from 'react';
import { atom, useAtom } from 'jotai';
import { Button, Text } from 'folds';
import { lazyPart, type PartLoadRetry } from '../../lib/lazyPart';
import { PartUnavailable } from '../../ui/PartUnavailable';
import type { RoomFilesPanel } from './RoomFilesPanel';
import { filesText as s } from './strings';

// The header is also used without the Room panel host. A generic panel toggle alone does
// not say that this room has the native files slot registered.
export const RoomFilesHost = createContext<string | undefined>(undefined);

export const useRoomFilesPanelMounted = (roomId: string) => useContext(RoomFilesHost) === roomId;

export function useRoomFilesPanel(roomId: string) {
  // Keep the atom local to the Room host, which remounts with the keyed client session.
  const [filesRoomAtom] = useState(() => atom<string>());
  const [openRoom, setOpenRoom] = useAtom(filesRoomAtom);
  const show = useCallback(() => setOpenRoom(roomId), [roomId, setOpenRoom]);
  const close = useCallback(
    () => setOpenRoom((current) => (current === roomId ? undefined : current)),
    [roomId, setOpenRoom]
  );
  return { open: openRoom === roomId, show, close };
}

function FilesUnavailable({
  onClose,
  retryLoad,
}: ComponentProps<typeof RoomFilesPanel> & PartLoadRetry) {
  return (
    <PartUnavailable retryLoad={retryLoad}>
      <Button type="button" onClick={onClose}>
        <Text>{s.close}</Text>
      </Button>
    </PartUnavailable>
  );
}

export const RoomFilesPanelPart = lazyPart(
  () => import('./RoomFilesPanel').then(({ RoomFilesPanel: Panel }) => ({ default: Panel })),
  FilesUnavailable
);
