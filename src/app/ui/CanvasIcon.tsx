import type { IconSrc } from 'folds';

/** Canvas easel on folds' 24-unit grid. */
export const CanvasIcon: IconSrc = (filled) => (
  <g
    fill="none"
    stroke="currentColor"
    strokeWidth="1.6"
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    <path d="M12 2v2.3M3 16h18M9 16l-3 5.3M15 16l3 5.3" />
    {filled ? (
      <rect x="3.4" y="3.8" width="17.2" height="12.6" rx="1.7" fill="currentColor" stroke="none" />
    ) : (
      <rect x="4" y="4.5" width="16" height="11.5" rx="1.4" />
    )}
  </g>
);
