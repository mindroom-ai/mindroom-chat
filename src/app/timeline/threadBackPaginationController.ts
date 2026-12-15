import { useState } from 'react';
import type { ThreadPaginationRequest } from '../threads/open/threadSessionTypes';

/** Owns the backward request lock. */
export const useThreadBackPaginationController = () => {
  const [controller] = useState(() => {
    let owner: ThreadPaginationRequest | undefined;
    return {
      reset: () => {
        owner = undefined;
      },
      begin: (request: ThreadPaginationRequest) => {
        if (owner) return false;
        owner = request;
        return true;
      },
      owns: (request: ThreadPaginationRequest) => owner === request,
      finish: (request: ThreadPaginationRequest) => {
        if (owner === request) owner = undefined;
      },
    };
  });
  return controller;
};
export type ThreadBackPaginationController = ReturnType<typeof useThreadBackPaginationController>;
