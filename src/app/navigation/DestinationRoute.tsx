import { useEffect, useRef } from 'react';
import { useLocation } from 'react-router-dom';
import { useDestinationNavigator } from './destinationContext';

/** Ingress, not a page: replace it or restore the preceding page for an overlay. */
export function DestinationRoute() {
  const { key, pathname, search } = useLocation();
  const { openHref } = useDestinationNavigator();
  const handled = useRef<string>(undefined);
  useEffect(() => {
    if (handled.current === key) return;
    handled.current = key;
    openHref(`${pathname}${search}`, undefined, true);
  }, [key, pathname, search, openHref]);
  return null;
}
