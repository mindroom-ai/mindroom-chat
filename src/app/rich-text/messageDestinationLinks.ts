import { createContext } from 'react';
import type { DestinationSource } from '../destinations/destinationRegistry';
import type { DestinationAddressing } from '../destinations/destinationUrl';

export const OpenDestinationLinkContext = createContext<
  | {
      open: (href: string, source?: DestinationSource) => void;
      addressing?: DestinationAddressing;
    }
  | undefined
>(undefined);
export const MessageDestinationSourceContext = createContext<DestinationSource | undefined>(
  undefined
);
