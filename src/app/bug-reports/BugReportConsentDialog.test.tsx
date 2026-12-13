// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ActionDialog } from '../ui/ActionDialog';
import { Button } from '../ui/kit/Button.css';
import { ActionsStacked } from '../ui/kit/PropertyList.css';
import { BugReportConsentDialog } from './BugReportConsentDialog';

vi.mock('../ui/ActionDialog', { spy: true });

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.restoreAllMocks();
});

function show() {
  const onSend = vi.fn();
  const onClose = vi.fn();
  render(<BugReportConsentDialog encrypted onSend={onSend} onClose={onClose} />);
  const dialog = screen.getByRole('dialog', { name: 'Send a bug report?' });
  const send = within(dialog).getByRole('button', { name: 'Send report' });
  const cancel = within(dialog).getByRole('button', { name: 'Cancel' });
  return { dialog, send, cancel, onSend, onClose };
}

describe('BugReportConsentDialog', () => {
  it('starts focus on the dialog rather than either action', async () => {
    vi.spyOn(HTMLElement.prototype, 'getClientRects').mockReturnValue([
      new DOMRect(),
    ] as unknown as DOMRectList);
    const { dialog } = show();
    const initialFocus = vi.mocked(ActionDialog).mock.lastCall?.[0].initialFocus;
    expect(typeof initialFocus === 'function' && initialFocus()).toBe(dialog);
    await waitFor(() => expect(document.activeElement).toBe(dialog));
  });

  it('stacks the primary Send action before the neutral Cancel action', () => {
    const { dialog, send, cancel } = show();
    expect(within(dialog).getAllByRole('button')).toEqual([send, cancel]);
    expect(send.parentElement).toBe(cancel.parentElement);
    expect(send.parentElement?.classList.contains(ActionsStacked)).toBe(true);
    expect(send.classList.contains(Button.classNames.variants.tone.primary)).toBe(true);
    expect(cancel.classList.contains(Button.classNames.variants.tone.neutral)).toBe(true);
  });

  it('sends without message text until opted in, and closes on Cancel', () => {
    const { dialog, send, cancel, onSend, onClose } = show();
    fireEvent.click(send);
    expect(onSend).toHaveBeenNthCalledWith(1, false);

    fireEvent.click(within(dialog).getByRole('checkbox', { name: 'Include message text' }));
    fireEvent.click(send);
    expect(onSend).toHaveBeenNthCalledWith(2, true);
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.click(cancel);
    expect(onClose).toHaveBeenCalledOnce();
    expect(onSend).toHaveBeenCalledTimes(2);
  });
});
