import { atom } from 'jotai';
import type { DestinationError } from '../destinations/destinationRegistry';

export const destinationNoticeAtom = atom<DestinationError | undefined>(undefined);
