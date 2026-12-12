import { ScreenSize, useScreenSizeContext } from '../../lib/hooks/useScreenSize';
import { MessageLayout } from '../../preferences/settings';

/** Only Modern uses the full-width body and keeps its asides aligned on phones. */
export const usePhoneReadingLayout = (layout: MessageLayout): boolean =>
  useScreenSizeContext() === ScreenSize.Mobile && layout === MessageLayout.Modern;
