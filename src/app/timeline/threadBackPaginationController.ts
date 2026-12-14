import { requestBottomPin, type ScrollToBottomState } from './bottomFollowOwner';
import { useState, type MutableRefObject } from 'react';
import type { ThreadPaginationRequest } from '../threads/open/threadSessionTypes';

/** Owns the backward request lock and opening-pin suppression. */
export const useThreadBackPaginationController = () => {
  const [controller] = useState(() => {
    let owner: ThreadPaginationRequest | undefined;
    let suppressed = false;
    return {
      reset: () => {
        owner = undefined;
        suppressed = false;
      },
      // A reader who asks for older history takes over from the opening pin.
      begin: (request: ThreadPaginationRequest) => {
        if (owner) return false;
        owner = request;
        suppressed = true;
        return true;
      },
      owns: (request: ThreadPaginationRequest) => owner === request,
      finish: (request: ThreadPaginationRequest) => {
        if (owner === request) owner = undefined;
      },
      isOpenBottomPinSuppressed: () => suppressed,
      suppressOpenBottomPin: () => {
        suppressed = true;
      },
      requestOpenBottomPin: (scrollToBottomRef: MutableRefObject<ScrollToBottomState>) => {
        if (suppressed) return false;
        requestBottomPin(scrollToBottomRef);
        return true;
      },
    };
  });
  return controller;
};
export type ThreadBackPaginationController = ReturnType<typeof useThreadBackPaginationController>;
