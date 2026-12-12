import type { ReactNode } from 'react';

// The real focus trap and glass frame are exercised in Playwright.
export const RoomDialogOverlay = ({ children }: { children: ReactNode }) => children;

export const RoomDialogFrame = ({ children, title }: { children: ReactNode; title: string }) => (
  <div role="dialog" aria-label={title}>
    {children}
  </div>
);
