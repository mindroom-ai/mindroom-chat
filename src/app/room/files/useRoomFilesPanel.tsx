import { createContext, useCallback, useContext, type ComponentProps } from 'react';
import { atom, useAtomValue, useStore } from 'jotai';
import { Button, Text } from 'folds';
import { lazyPart, type PartLoadRetry } from '../../lib/lazyPart';
import { PartUnavailable } from '../../ui/PartUnavailable';
import type { RoomFilesPanel } from './RoomFilesPanel';
import { filesText as s } from './strings';

const filesRoomAtom = atom<string>();

// The header is also used without the Room panel host. A generic panel toggle alone does
// not say that this room has the native files slot registered.
export const RoomFilesHost = createContext<string | undefined>(undefined);

export const useRoomFilesPanelMounted = (roomId: string) => useContext(RoomFilesHost) === roomId;

export function useRoomFilesPanel(roomId: string) {
  const store = useStore();
  const open = useAtomValue(filesRoomAtom) === roomId;
  const show = useCallback(() => store.set(filesRoomAtom, roomId), [roomId, store]);
  const close = useCallback(() => {
    if (store.get(filesRoomAtom) === roomId) store.set(filesRoomAtom, undefined);
  }, [roomId, store]);
  return { open, show, close };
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
