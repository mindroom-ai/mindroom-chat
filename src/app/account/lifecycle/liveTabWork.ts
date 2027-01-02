const hasOpenModal = () =>
  [...document.querySelectorAll(':is(dialog:modal, [aria-modal="true"], [data-modal-sheet])')].some(
    (modal) =>
      !modal.closest('[hidden], [inert], [aria-hidden="true"]') &&
      modal.getClientRects().length > 0 &&
      getComputedStyle(modal).visibility === 'visible'
  );

const checks = new Set<() => boolean>();

export const liveTabWouldLoseWork = () => [...checks].some((check) => check()) || hasOpenModal();

export const watchLiveTabWork = (check: () => boolean) => {
  checks.add(check);
  return () => void checks.delete(check);
};
