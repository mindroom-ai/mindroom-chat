import React, { useState } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { MatrixEvent } from 'matrix-js-sdk';
import { describe, expect, it, vi } from 'vitest';
import type { AiRunInfo } from '../matrix/protocol/aiRun';
import { setKnownMindroomAgents } from '../matrix/protocol/agentTrustStore';
import {
  AiRunControls,
  AiRunMenuItem,
  useMessageControls,
  type AiRunControlsRenderProps,
} from './MessageControls';
import { RunStatsIcon } from './RunStatsIcon';

vi.mock('../ui/ModalLayer', () => ({
  ModalLayer: ({ open = true, children }: { open?: boolean; children?: React.ReactNode }) =>
    open ? <div data-modal="">{children}</div> : null,
}));
vi.mock('../matrix/hooks/useMatrixClient', () => ({
  useMatrixClient: () => ({ getUserId: () => '@viewer:example.org' }),
}));
vi.mock('../ui/MenuEntry', () => ({
  MenuEntry: (props: Record<string, unknown>) => <div data-menu-entry="" {...props} />,
}));

/** A row with state of its own, as an open tool-call list is. */
function Row({ controls }: { controls: AiRunControlsRenderProps | undefined }) {
  const [opened, setOpened] = useState(false);
  return (
    <button type="button" data-opened={opened} onClick={() => setOpened(true)}>
      {controls ? 'with details' : 'without details'}
    </button>
  );
}

const render = (info: AiRunInfo | undefined) => (
  <AiRunControls info={info}>{(controls) => <Row controls={controls} />}</AiRunControls>
);

describe('AiRunControls', () => {
  it('shows a lower bound from the stream status without thread history', () => {
    const content = {
      msgtype: 'm.text',
      body: 'Stopped.',
      'io.mindroom.stream_status': 'cancelled',
      'io.mindroom.ai_run': { version: 1, cost: { workflows_usd: '0.255' } },
    };
    const event = new MatrixEvent({
      type: 'm.room.message',
      sender: '@mindroom_code:example.org',
      content,
    });
    function Probe() {
      const { aiRunInfo } = useMessageControls(content, false, event);
      return (
        <AiRunControls info={aiRunInfo} content={content}>
          {(controls) => (
            <button type="button" onClick={() => controls?.openDetails()}>
              Open
            </button>
          )}
        </AiRunControls>
      );
    }
    let renderer!: ReactTestRenderer;
    act(() => {
      renderer = create(<Probe />);
    });
    act(() => {
      renderer.root.findByType('button').props.onClick();
    });

    const card = renderer.root.findByProps({ 'aria-label': 'Cost' });
    expect(card.findAllByType('span').map((span) => span.props.children)).toContain('≥ $0.25');
    renderer.unmount();
  });

  it('keeps the row and its state when the run details arrive with a later edit', () => {
    let renderer!: ReactTestRenderer;
    act(() => {
      renderer = create(render(undefined));
    });
    const row = () => renderer.root.findByType('button');
    expect(row().props.children).toBe('without details');
    act(() => {
      row().props.onClick();
    });
    expect(row().props['data-opened']).toBe(true);

    act(() => renderer.update(render({ status: 'completed', modelDisplayName: 'Gemini 4 Neon' })));
    expect(row().props.children).toBe('with details');
    expect(row().props['data-opened']).toBe(true);

    act(() => renderer.update(render(undefined)));
    expect(row().props['data-opened']).toBe(true);
    renderer.unmount();
  });

  it('hides controls for bare status-only completed runs and shows them for early model or flagged runs', () => {
    let renderer!: ReactTestRenderer;
    act(() => {
      renderer = create(render({ status: 'completed' }));
    });
    const row = () => renderer.root.findByType('button');
    expect(row().props.children).toBe('without details');

    act(() => renderer.update(render({ modelDisplayName: 'Gemini 4 Neon' })));
    expect(row().props.children).toBe('with details');

    act(() => renderer.update(render({ status: 'cancelled' })));
    expect(row().props.children).toBe('with details');

    act(() => renderer.update(render({ status: 'error' })));
    expect(row().props.children).toBe('with details');

    renderer.unmount();
  });

  it('resets dialog open state when details stop being renderable so it does not reopen later', () => {
    let latestControls: AiRunControlsRenderProps | undefined;
    const renderWithCapture = (info: AiRunInfo | undefined) => (
      <AiRunControls info={info}>
        {(controls) => {
          latestControls = controls;
          return <Row controls={controls} />;
        }}
      </AiRunControls>
    );

    let renderer!: ReactTestRenderer;
    act(() => {
      renderer = create(renderWithCapture({ modelDisplayName: 'Gemini 4 Neon' }));
    });
    expect(latestControls?.open).toBe(false);

    act(() => {
      latestControls?.openDetails();
    });
    expect(latestControls?.open).toBe(true);
    expect(renderer.root.findAllByProps({ 'data-modal': '' })).toHaveLength(1);

    // An edit with bare status-only completed hides the dialog and resets open to false.
    act(() => renderer.update(renderWithCapture({ status: 'completed' })));
    expect(latestControls).toBeUndefined();
    expect(renderer.root.findAllByProps({ 'data-modal': '' })).toHaveLength(0);

    // If renderable metadata later returns, the dialog must stay closed.
    act(() =>
      renderer.update(renderWithCapture({ status: 'completed', modelDisplayName: 'Gemini 4 Neon' }))
    );
    expect(latestControls?.open).toBe(false);
    expect(renderer.root.findAllByProps({ 'data-modal': '' })).toHaveLength(0);

    renderer.unmount();
  });
});

describe('useMessageControls', () => {
  const content = {
    msgtype: 'm.text',
    body: 'Reviewed.',
    'io.mindroom.ai_run': {
      version: 1,
      status: 'completed',
      cost: { usd: '0.0125', subagents_usd: '0.375', workflows_usd: '0.01' },
      cost_unknown: true,
    },
  };
  const infoFrom = (sender: string, runContent: Record<string, unknown> = content) => {
    let info: AiRunInfo | undefined;
    function Probe() {
      info = useMessageControls(
        runContent,
        false,
        new MatrixEvent({ type: 'm.room.message', sender, content: runContent })
      ).aiRunInfo;
      return null;
    }
    let renderer!: ReactTestRenderer;
    act(() => {
      renderer = create(<Probe />);
    });
    renderer.unmount();
    return info;
  };

  it("keeps a MindRoom agent's costs", () => {
    const info = infoFrom('@mindroom_code:example.org');
    expect(info?.costUsd).toBe(0.0125);
    expect(info?.subagentsCostUsd).toBe(0.375);
    expect(info?.workflowsCostUsd).toBe(0.01);
    expect(info?.costUnknown).toBe(true);
  });

  it('restores and withdraws all cost fields as discovery trust changes', () => {
    const viewer = '@viewer:example.org';
    const sender = '@custom:example.org';
    const event = new MatrixEvent({ type: 'm.room.message', sender, content });
    let info: AiRunInfo | undefined;
    function Probe() {
      info = useMessageControls(content, false, event).aiRunInfo;
      return null;
    }
    let renderer!: ReactTestRenderer;
    act(() => {
      renderer = create(<Probe />);
    });
    try {
      expect(info?.costUsd).toBeUndefined();
      act(() => setKnownMindroomAgents(viewer, new Set([sender])));
      expect(info).toMatchObject({
        costUsd: 0.0125,
        subagentsCostUsd: 0.375,
        workflowsCostUsd: 0.01,
        costUnknown: true,
      });
      act(() => setKnownMindroomAgents(viewer, new Set()));
      expect(info).toEqual({ status: 'completed' });
    } finally {
      act(() => renderer.unmount());
      setKnownMindroomAgents(viewer, new Set());
    }
  });

  it('drops all costs from anyone else, a subagents cost alone included', () => {
    const info = infoFrom('@someone:example.org');
    expect(info?.costUsd).toBeUndefined();
    expect(info?.subagentsCostUsd).toBeUndefined();
    expect(info?.workflowsCostUsd).toBeUndefined();
    expect(info?.costUnknown).toBeUndefined();
    const subagentsOnly = {
      ...content,
      'io.mindroom.ai_run': { version: 1, status: 'completed', cost: { subagents_usd: '0.375' } },
    };
    expect(infoFrom('@someone:example.org', subagentsOnly)?.subagentsCostUsd).toBeUndefined();
  });

  it.each([{ cost: { workflows_usd: '0.01' } }, { cost_unknown: true }, { cost_unknown: false }])(
    'strips standalone cost metadata %j from a remote agent',
    (amounts) => {
      const info = infoFrom('@mindroom_code:elsewhere.example.org', {
        ...content,
        'io.mindroom.ai_run': { version: 1, status: 'completed', ...amounts },
      });
      expect(info?.status).toBe('completed');
      expect(info?.workflowsCostUsd).toBeUndefined();
      expect(info?.costUnknown).toBeUndefined();
    }
  );
});

describe('AiRunMenuItem', () => {
  it('uses RunStatsIcon in the message menu', () => {
    let renderer!: ReactTestRenderer;
    act(() => {
      renderer = create(<AiRunMenuItem onOpen={vi.fn()} />);
    });
    const entry = renderer.root.findByProps({ 'data-menu-entry': '' });
    expect(entry.props.icon).toBe(RunStatsIcon);
    expect(entry.props['aria-haspopup']).toBe('dialog');
    renderer.unmount();
  });
});
