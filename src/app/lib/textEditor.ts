const NON_TEXT_INPUT_TYPES = new Set([
  'button',
  'checkbox',
  'color',
  'file',
  'hidden',
  'image',
  'radio',
  'range',
  'reset',
  'submit',
]);

export const isTextEditor = (element: Element | null | undefined): boolean => {
  if (!element) return false;

  const nodeName = element.nodeName.toUpperCase();
  if (nodeName === 'TEXTAREA') return true;
  if (nodeName === 'INPUT') {
    const inputType = element.getAttribute('type')?.toLowerCase() ?? 'text';
    return !NON_TEXT_INPUT_TYPES.has(inputType);
  }

  const contentEditable = element.getAttribute('contenteditable')?.toLowerCase();
  return (
    contentEditable === '' ||
    contentEditable === 'true' ||
    contentEditable === 'plaintext-only' ||
    (element as HTMLElement).isContentEditable === true
  );
};
