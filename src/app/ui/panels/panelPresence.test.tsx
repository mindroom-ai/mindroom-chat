// @vitest-environment jsdom
import { createContext, type ReactElement, useContext, useLayoutEffect, useState } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { describe, expect, it, vi } from 'vitest';
import { panelEnter, panelExit } from './panelPresence.css';
import {
  animatePanel,
  type PanelPresence,
  type PanelRegistration,
  usePanelForm,
  usePanelPresence,
  usePanelSlot,
} from './panelPresence';

const WIDTH = '--mr-panel-from-width';
const expanded = { width: 320, gap: 8 };
const collapsed = { width: 0, gap: 0 };

const cssAnimation = (animationName: string) => {
  let finish = () => {};
  let reject = (_reason: Error) => {};
  const animation = {
    animationName,
    cancel: vi.fn(),
    finished: new Promise<void>((resolve, fail) => {
      finish = resolve;
      reject = fail;
    }),
  };
  return { animation, finish: () => finish(), reject: () => reject(new Error('cancelled')) };
};

const expectNoMotion = (panel: HTMLElement) => {
  expect(panel.dataset.panelMotion).toBeUndefined();
  expect(panel.style.cssText).toBe('');
};

describe('animatePanel', () => {
  it('returns the named entry animation and clears its styles on completion', async () => {
    const panel = document.createElement('div');
    const enter = cssAnimation(panelEnter);
    const other = cssAnimation('other');
    Object.defineProperty(panel, 'getAnimations', {
      value: () => [other.animation, enter.animation],
    });

    expect(animatePanel(panel, collapsed, expanded, false)).toBe(enter.animation);
    expect(panel.dataset.panelMotion).toBe('enter');
    expect(panel.style.getPropertyValue(WIDTH)).toBe('0px');
    enter.finish();
    await enter.animation.finished;
    expectNoMotion(panel);
  });

  it('holds a finished exit until cancel clears it and calls the original method', async () => {
    const panel = document.createElement('div');
    const exit = cssAnimation(panelExit);
    const nativeCancel = exit.animation.cancel.mockImplementation(function (this: unknown) {
      expect(this).toBe(exit.animation);
      expectNoMotion(panel);
    });
    Object.defineProperty(panel, 'getAnimations', { value: () => [exit.animation] });

    const motion = animatePanel(panel, expanded, collapsed, true);
    expect(motion).toBe(exit.animation);
    expect(panel.dataset.panelMotion).toBe('exit');
    expect(panel.style.getPropertyValue(WIDTH)).toBe('320px');
    expect(panel.style.getPropertyValue('--mr-panel-to-width')).toBe('0px');
    expect(panel.style.getPropertyValue('--mr-panel-from-margin')).toBe('-8px');
    expect(panel.style.getPropertyValue('--mr-panel-to-margin')).toBe('0px');
    exit.finish();
    await exit.animation.finished;
    expect(panel.dataset.panelMotion).toBe('exit');

    motion?.cancel();
    expect(nativeCancel).toHaveBeenCalledOnce();
    expectNoMotion(panel);
  });

  it('clears rejected motion without letting a stale rejection clear its replacement', async () => {
    const panel = document.createElement('div');
    const enter = cssAnimation(panelEnter);
    const exit = cssAnimation(panelExit);
    const getAnimations = vi
      .fn()
      .mockReturnValueOnce([enter.animation])
      .mockReturnValueOnce([exit.animation]);
    Object.defineProperty(panel, 'getAnimations', { value: getAnimations });

    animatePanel(panel, collapsed, expanded, false);
    animatePanel(panel, expanded, collapsed, true);
    enter.reject();
    await expect(enter.animation.finished).rejects.toThrow('cancelled');
    expect(panel.dataset.panelMotion).toBe('exit');
    exit.reject();
    await expect(exit.animation.finished).rejects.toThrow('cancelled');
    expectNoMotion(panel);
  });

  it('clears immediately when the browser has no matching CSS animation', () => {
    const panel = document.createElement('div');
    const other = cssAnimation('other');
    Object.defineProperty(panel, 'getAnimations', { value: () => [other.animation] });

    expect(animatePanel(panel, expanded, collapsed, true)).toBeUndefined();
    expectNoMotion(panel);
  });
});

let presence: PanelPresence | undefined;
/** Each moving panel's registration, by name, as it last registered. */
const registrations: Record<string, PanelRegistration | undefined> = {};

/** A panel that moves: it registers with its slot and reports the slot's phase. */
function Mover({ name }: { name: string }) {
  presence = usePanelPresence();
  const register = presence?.register;
  useLayoutEffect(() => {
    const own = register?.();
    registrations[name] = own;
    return own;
  }, [name, register]);
  return <span data-panel={name} />;
}

let slotRenders = 0;
let slotCommits = 0;

function Slot({ panel }: { panel?: ReactElement }) {
  slotRenders += 1;
  useLayoutEffect(() => {
    slotCommits += 1;
  });
  return <>{usePanelSlot(panel)}</>;
}

const shown = (renderer: ReactTestRenderer) =>
  renderer.root.findAll((node) => node.type === 'span').map((node) => node.props['data-panel']);

const renderSlot = (panel?: ReactElement) => {
  let renderer: ReactTestRenderer;
  act(() => {
    renderer = create(<Slot panel={panel} />);
  });
  const update = (next?: ReactElement) => act(() => renderer.update(<Slot panel={next} />));
  return { renderer: renderer!, update };
};

describe('usePanelSlot', () => {
  it('shows a panel that is there from the start without moving it in', () => {
    const { renderer } = renderSlot(<Mover key="members" name="members" />);
    expect(shown(renderer)).toEqual(['members']);
    expect(presence?.phase).toBe('shown');
  });

  it('opens, keeps a closing panel until it is done, and then removes it', () => {
    const { renderer, update } = renderSlot();
    expect(shown(renderer)).toEqual([]);
    update(<Mover key="members" name="members" />);
    expect(presence?.phase).toBe('enter');
    update(undefined);
    expect(shown(renderer)).toEqual(['members']);
    expect(presence?.phase).toBe('exit');
    act(() => presence?.done());
    expect(shown(renderer)).toEqual([]);
  });

  it('turns a closing panel around when it is asked for again', () => {
    const { renderer, update } = renderSlot(<Mover key="members" name="members" />);
    update(undefined);
    update(<Mover key="members" name="members" />);
    expect(presence?.phase).toBe('enter');
    act(() => presence?.done());
    expect(shown(renderer)).toEqual(['members']);
  });

  it('swaps one panel for another without closing first', () => {
    const { renderer, update } = renderSlot(<Mover key="members" name="members" />);
    update(<Mover key="computer" name="computer" />);
    expect(shown(renderer)).toEqual(['computer']);
    expect(presence?.phase).toBe('swap');
  });

  it('removes content that does not move at once', () => {
    const { renderer, update } = renderSlot(<span key="plain" data-panel="plain" />);
    update(undefined);
    expect(shown(renderer)).toEqual([]);
  });

  it("ends a panel's exit with its registration's done, also one it kept from before it closed", () => {
    const { renderer, update } = renderSlot(<Mover key="members" name="members" />);
    const kept = registrations.members?.done;
    update(undefined);
    act(() => kept?.());
    expect(shown(renderer)).toEqual([]);
  });

  it('ends no later exit with the done of a moving panel that has gone', () => {
    const { renderer, update } = renderSlot(<Mover key="members" name="members" />);
    update(undefined);
    const gone = registrations.members?.done;
    // Another panel takes the closing one's place and closes too, before the first one's motion ends.
    update(<Mover key="computer" name="computer" />);
    update(undefined);
    act(() => gone?.());
    expect(shown(renderer)).toEqual(['computer']);
    act(() => registrations.computer?.done());
    expect(shown(renderer)).toEqual([]);
  });

  it('ends no later exit with a done that a finished motion queued before its panel went', async () => {
    const { renderer, update } = renderSlot(<Mover key="members" name="members" />);
    update(undefined);
    const finished = Promise.resolve();
    void finished.then(registrations.members?.done);
    update(<Mover key="computer" name="computer" />);
    update(undefined);
    await act(async () => {
      await finished;
    });
    expect(shown(renderer)).toEqual(['computer']);
  });

  it('ends no exit of the same panel opened anew with the done of its earlier moving panel', () => {
    const { renderer, update } = renderSlot(<Mover key="members" name="members" />);
    const kept = registrations.members?.done;
    update(<Mover key="computer" name="computer" />);
    update(<Mover key="members" name="members" />);
    update(undefined);
    act(() => kept?.());
    expect(shown(renderer)).toEqual(['members']);
  });

  it('ends no exit with the done of a moving panel that another took the place of in the same panel', () => {
    const { renderer, update } = renderSlot(<Remounting key="card" />);
    const kept = registrations.card?.done;
    act(() => remount?.());
    update(undefined);
    act(() => kept?.());
    expect(shown(renderer)).toEqual(['card']);
    act(() => registrations.card?.done());
    expect(shown(renderer)).toEqual([]);
  });

  it('ends the exit when its moving panel goes before it is done, such as for a failure', () => {
    const { renderer, update } = renderSlot();
    update(<Failing key="card" />);
    update(undefined);
    expect(presence?.phase).toBe('exit');
    act(() => fail?.());
    expect(shown(renderer)).toEqual([]);
  });

  it('keeps an open panel whose moving panel goes', () => {
    const { renderer, update } = renderSlot();
    update(<Failing key="card" />);
    act(() => fail?.());
    expect(shown(renderer)).toEqual(['failed']);
  });

  it('waits for a moving panel that registers again as it starts to close', () => {
    const { renderer, update } = renderSlot();
    update(<PhaseMover key="card" />);
    update(undefined);
    expect(shown(renderer)).toEqual(['card']);
    act(() => presence?.done());
    expect(shown(renderer)).toEqual([]);
  });

  it('renders once as its moving panel finishes closing', () => {
    const { update } = renderSlot();
    update(<Mover key="members" name="members" />);
    update(undefined);
    slotRenders = 0;
    act(() => presence?.done());
    expect(slotRenders).toBe(1);
  });

  it('changes only as it closes and as it is done, when its moving panel stays still', () => {
    const { renderer, update } = renderSlot(<StillMover key="members" />);
    slotCommits = 0;
    update(undefined);
    expect(shown(renderer)).toEqual([]);
    expect(slotCommits).toBe(2);
  });
});

/** A moving panel that stays still (such as one that fills the room): done as soon as it closes. */
function StillMover() {
  const own = usePanelPresence();
  const register = own?.register;
  useLayoutEffect(() => register?.(), [register]);
  const closing = own?.phase === 'exit';
  const done = own?.done;
  useLayoutEffect(() => {
    if (closing) done?.();
  }, [closing, done]);
  return <span data-panel="still" />;
}

/** A moving panel that registers anew with each phase it gets. */
function PhaseMover() {
  const own = usePanelPresence();
  presence = own;
  useLayoutEffect(() => own?.register(), [own]);
  return <span data-panel="card" />;
}

let fail: (() => void) | undefined;
let remount: (() => void) | undefined;

/** A panel whose moving part is mounted anew (as after a failure it recovered from). */
function Remounting() {
  const [mounts, setMounts] = useState(0);
  remount = () => setMounts((count) => count + 1);
  return <Mover key={mounts} name="card" />;
}

/** A moving panel that something else (a failure) can take the place of while it shows. */
function Failing() {
  const [failed, setFailed] = useState(false);
  fail = () => setFailed(true);
  return failed ? <span data-panel="failed" /> : <Mover name="card" />;
}

/** The form the layout asks panels for: beside the content or over it. */
const LayoutForm = createContext<'beside' | 'over'>('beside');

/** Every form a FormedMover was committed in, in order. */
let committedForms: string[] = [];

/** A moving panel that shows in the form the layout asks for, and reports the form it took. */
function FormedMover({ name }: { name: string }) {
  presence = usePanelPresence();
  const form = usePanelForm(useContext(LayoutForm));
  const register = presence?.register;
  useLayoutEffect(() => register?.(), [register]);
  useLayoutEffect(() => {
    committedForms.push(form);
  });
  return <span data-panel={name} data-form={form} />;
}

const forms = (renderer: ReactTestRenderer) =>
  renderer.root.findAll((node) => node.type === 'span').map((node) => node.props['data-form']);

const renderFormedSlot = (form: 'beside' | 'over', open: boolean) => {
  const tree = (nextForm: 'beside' | 'over', nextOpen: boolean) => (
    <LayoutForm value={nextForm}>
      <Slot panel={nextOpen ? <FormedMover key="members" name="members" /> : undefined} />
    </LayoutForm>
  );
  committedForms = [];
  let renderer: ReactTestRenderer;
  act(() => {
    renderer = create(tree(form, open));
  });
  const update = (nextForm: 'beside' | 'over', nextOpen: boolean) =>
    act(() => renderer.update(tree(nextForm, nextOpen)));
  return { renderer: renderer!, update };
};

describe('usePanelForm', () => {
  it('follows the layout while the panel is open', () => {
    const { renderer, update } = renderFormedSlot('beside', true);
    expect(forms(renderer)).toEqual(['beside']);
    update('over', true);
    expect(forms(renderer)).toEqual(['over']);
  });

  it('lets a closing panel move out in the form it had', () => {
    const { renderer, update } = renderFormedSlot('over', true);
    update('over', false);
    expect(presence?.phase).toBe('exit');
    expect(forms(renderer)).toEqual(['over']);
    act(() => presence?.done());
    expect(forms(renderer)).toEqual([]);
  });

  it('removes a closing panel at once, in the form it had, when the layout changes', () => {
    const { renderer, update } = renderFormedSlot('beside', true);
    // The window narrows: the layout asks for the over form and closes the panel together.
    update('over', false);
    expect(forms(renderer)).toEqual([]);
    expect(committedForms).not.toContain('over');
  });

  it('removes a panel at once when the layout changes while it closes', () => {
    const { renderer, update } = renderFormedSlot('beside', true);
    update('beside', false);
    expect(forms(renderer)).toEqual(['beside']);
    update('over', false);
    expect(forms(renderer)).toEqual([]);
    expect(committedForms).not.toContain('over');
  });
});
