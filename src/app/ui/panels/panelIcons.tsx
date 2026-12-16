import type { IconSrc } from 'folds';

export const ExpandIcon: IconSrc = () => (
  <path
    d="M4 9V4h5M15 4h5v5M20 15v5h-5M9 20H4v-5"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    strokeLinecap="round"
    strokeLinejoin="round"
  />
);
export const ShrinkIcon: IconSrc = () => (
  <path
    d="M9 4v5H4M20 9h-5V4M15 20v-5h5M4 15h5v5"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    strokeLinecap="round"
    strokeLinejoin="round"
  />
);

export const SplitIcon: IconSrc = () => (
  <path
    d="M3 5h18v14H3zM14 5v14"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    strokeLinejoin="round"
  />
);
export const SwapIcon: IconSrc = () => (
  <path
    d="M3 8h17l-4-4m5 12H4l4 4"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    strokeLinecap="round"
    strokeLinejoin="round"
  />
);
