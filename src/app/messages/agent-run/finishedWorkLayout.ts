import { createContext, type RefObject } from 'react';

/** Lets an active seam retain the whole reply in the layout pass before it would fold. */
export const RetainWholeReplyContext = createContext<RefObject<boolean> | undefined>(undefined);
