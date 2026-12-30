const coarsePointer = '(pointer: coarse)';
const finePointer = '(any-pointer: fine)';

export const touchOnly = `${coarsePointer} and (not ${finePointer})`;
export const mouseOrHybrid = `not all and ${coarsePointer}, ${finePointer}`;
