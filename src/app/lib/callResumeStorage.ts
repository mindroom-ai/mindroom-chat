import { removeStorageItemSafe } from './safeLocalStorage';

export const CALL_RESUME_KEY = 'mindroom.call.resume';

export const callResumeStorage = (): Storage | undefined => {
  try {
    return typeof sessionStorage === 'undefined' ? undefined : sessionStorage;
  } catch {
    return undefined;
  }
};

export const forgetCallResume = () => removeStorageItemSafe(callResumeStorage(), CALL_RESUME_KEY);
