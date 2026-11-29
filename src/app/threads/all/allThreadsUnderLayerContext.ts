import { createContext, useContext } from 'react';
import type { LiveThreadBackUnder } from '../../navigation/phonePageSlide';

type AllThreadsUnderLayer = {
  hasWarmAllThreads: () => boolean;
  enterLiveAllThreadsPeek: () => LiveThreadBackUnder | null;
  isAllThreadsSlideOwningThread: () => boolean;
};

// Kept separate from SpaceUnderLayerContext: a Space room can open from app-wide All Threads.
export const AllThreadsUnderLayerContext = createContext<AllThreadsUnderLayer | null>(null);
export const useAllThreadsUnderLayer = () => useContext(AllThreadsUnderLayerContext);

export const HomeIndexHostedContext = createContext(false);
export const useIsHomeIndexHosted = () => useContext(HomeIndexHostedContext);
