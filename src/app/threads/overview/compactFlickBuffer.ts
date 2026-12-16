/** Keep real cards ready on both sides before the next native scroll event arrives. */
export const compactFlickBuffer = (viewportHeight: number): number => 2 * viewportHeight;
