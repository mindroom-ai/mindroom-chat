import { atom } from 'jotai';
import type { PersonalStatus, PersonalStatusInput } from './api';

export type PersonalStatusControl = {
  /** The status that has not ended yet. */
  status: PersonalStatus | null;
  /** Saves a status as the person's own; null clears it. */
  save: (input: PersonalStatusInput | null) => Promise<unknown>;
  refresh: () => void;
  /** Opens the dialog; closing it gives focus back to `opener`. */
  edit: (opener?: HTMLElement) => void;
};

/** Set by `PersonalStatusHost`; undefined while no server is known to have the feature. */
export const personalStatusAtom = atom<PersonalStatusControl | undefined>(undefined);
