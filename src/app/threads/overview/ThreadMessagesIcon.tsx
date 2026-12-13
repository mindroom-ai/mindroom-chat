import type { IconSrc } from 'folds';

/** Two complete bubbles on folds' 24-unit grid, spaced to move independently. */
export const ThreadMessagesIcon: IconSrc = () => (
  <g
    fill="none"
    stroke="currentColor"
    strokeWidth="1.8"
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    <path d="M21 11.5l-2.5 -2.5h-7.5a1 1 0 0 1 -1 -1v-5a1 1 0 0 1 1 -1h9a1 1 0 0 1 1 1z" />
    <path d="M3 22l2.5 -2.5h7.5a1 1 0 0 0 1 -1v-5a1 1 0 0 0 -1 -1h-9a1 1 0 0 0 -1 1z" />
  </g>
);
