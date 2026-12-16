import { createContext, useContext } from 'react';

export const PersonalCodexUsageAvailable = createContext(false);
export const useHasPersonalCodexUsage = () => useContext(PersonalCodexUsageAvailable);
