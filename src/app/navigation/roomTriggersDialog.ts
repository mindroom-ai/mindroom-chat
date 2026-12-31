import { useLocalRoomAction } from './destinationContext';

/** A historical notice can show the unavailable trigger in its own room. */
export function useOpenRoomTriggers() {
  const open = useLocalRoomAction();
  return (roomId: string, opener?: HTMLButtonElement, triggerId?: string) =>
    open({ id: 'triggers', roomId, request: triggerId, opener });
}
