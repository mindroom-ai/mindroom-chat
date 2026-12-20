import { hasOpenOverlay } from '../lib/openOverlay';
import { markOverlayDismissed } from '../lib/overlayFocus';
import { mainContentFocusTarget } from '../ui/page/mainContentFocus';
import { PAGE_MAIN_ID } from '../ui/page/Page';

/** If a shortcut left no reachable opener, return to the same page after the overlay exits. */
export const markMembersKeyboardDismissed = (from: HTMLElement | null): void => {
  if (!from) return;
  const doc = from.ownerDocument;
  const href = doc.location.href;
  const main = doc.getElementById(PAGE_MAIN_ID);
  markOverlayDismissed(from, () => {
    if (
      !main ||
      main !== doc.getElementById(PAGE_MAIN_ID) ||
      doc.location.href !== href ||
      doc.activeElement !== doc.body ||
      hasOpenOverlay()
    )
      return undefined;
    const heading = mainContentFocusTarget(doc);
    return heading?.tagName === 'H1' && main.contains(heading) && !heading.isContentEditable
      ? heading
      : undefined;
  });
};
