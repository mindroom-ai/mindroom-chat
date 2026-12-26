import { createContext, useContext } from 'react';
import type {
  DestinationError,
  DestinationRequest,
  DestinationId,
  DestinationSource,
  ResolvedDestination,
} from './destinationRegistry';

export type RoomDestinationHost = {
  roomId: string;
  threadId?: string;
  controlling: boolean;
  controlledAgent?: string;
  evaluate: (
    target: ResolvedDestination,
    request: DestinationRequest
  ) => DestinationError | undefined;
  open: (target: ResolvedDestination, request: DestinationRequest) => void;
};

export type DestinationNavigator = {
  open: (request: DestinationRequest) => void;
  openHref: (href: string, source?: DestinationSource, ingress?: boolean) => void;
  evaluate: (request: DestinationRequest) => DestinationError | undefined;
  registerRoom: (host: RoomDestinationHost) => () => void;
};
export const DestinationNavigatorContext = createContext<DestinationNavigator | undefined>(
  undefined
);
const noop = () => undefined;
const inactive: DestinationNavigator = {
  open: noop,
  openHref: noop,
  evaluate: noop,
  registerRoom: () => noop,
};
export const useDestinationNavigator = () => useContext(DestinationNavigatorContext) ?? inactive;
/** Trusted chrome cannot introduce a destination ID without declaring it. */
export const useOpenDestination = (): ((
  request: DestinationRequest & { destination: DestinationId }
) => void) => useDestinationNavigator().open;
