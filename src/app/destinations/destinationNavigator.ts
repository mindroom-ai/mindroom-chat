import { createContext, useContext, type MouseEvent } from 'react';
import { APP_PAGE_DESTINATIONS } from './destinationDefinitions';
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
  /** True once the ingress was handled, false while its room data loads. */
  openHref: (href: string, source?: DestinationSource, ingress?: boolean) => boolean;
  evaluate: (request: DestinationRequest) => DestinationError | undefined;
  registerRoom: (host: RoomDestinationHost) => () => void;
};
export const DestinationNavigatorContext = createContext<DestinationNavigator | undefined>(
  undefined
);
const noop = () => undefined;
const inactive: DestinationNavigator = {
  open: noop,
  openHref: () => true,
  evaluate: noop,
  registerRoom: () => noop,
};
export const useDestinationNavigator = () => useContext(DestinationNavigatorContext) ?? inactive;
/** Trusted chrome cannot introduce a destination ID without declaring it. */
export const useOpenDestination = (): ((
  request: DestinationRequest & { destination: DestinationId }
) => void) => useDestinationNavigator().open;

/** An ordinary app anchor: keep its real href for modified clicks and link copying. */
export const useDestinationPageLink = (destination: keyof typeof APP_PAGE_DESTINATIONS) => {
  const open = useOpenDestination();
  return {
    to: APP_PAGE_DESTINATIONS[destination].path,
    onClick: (event: MouseEvent<HTMLAnchorElement>) => {
      if (
        event.defaultPrevented ||
        event.button !== 0 ||
        event.ctrlKey ||
        event.metaKey ||
        event.shiftKey ||
        event.altKey
      )
        return;
      event.preventDefault();
      open({ destination });
    },
  };
};
