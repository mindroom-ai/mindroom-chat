import { createInstance } from 'i18next';
import { I18nextProvider } from 'react-i18next';
import { act, create, ReactTestRenderer } from 'react-test-renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import en from '../i18n/locales/en.json';
import { ApprovalArgumentFields } from './ApprovalArgumentFields';
import { ApprovalArguments } from './ApprovalArguments';
import { toToolArgumentFields } from './argumentFields';
import { parseToolApprovalContent } from '../matrix/protocol/toolApproval';

const mocks = vi.hoisted(() => ({ download: vi.fn(), mx: {} }));
vi.mock('../matrix/hooks/useMatrixClient', () => ({ useMatrixClient: () => mocks.mx }));
vi.mock('../event-store/cache/sidecarDownload', () => ({ downloadSidecarBlob: mocks.download }));
vi.mock('./ApprovalArgumentFields.css', () => ({
  Arguments: 'Arguments',
  Expanded: 'Expanded',
  Fields: 'Fields',
  Key: 'Key',
  Value: 'Value',
  Literal: 'Literal',
  Clamped: 'Clamped',
  Scalar: 'Scalar',
  Code: 'Code',
  Toggle: 'Toggle',
  Count: 'Count',
  Retry: 'Retry',
}));
const approval = parseToolApprovalContent('io.mindroom.tool_approval', {
  approval_id: 'one',
  tool_name: 'invite',
  agent_name: 'assistant',
  status: 'approved',
  arguments: { preview: 'truncated' },
  arguments_truncated: true,
  full_arguments_url: 'mxc://example.org/args',
  requested_at: '2026-09-12T12:00:00Z',
  expires_at: '2026-09-12T12:30:00Z',
})!;
let renderer: ReactTestRenderer;
afterEach(() => {
  act(() => renderer?.unmount());
  mocks.download.mockReset();
});
const toggle = async (open: boolean) => {
  const button = renderer.root.find((node) => node.props['aria-expanded'] !== undefined);
  if (button.props['aria-expanded'] === open) return;
  await act(async () => {
    button.props.onClick();
  });
};
const rendered = () => JSON.stringify(renderer.toJSON());

const keyEdit = {
  approval_id: 'key-rule',
  tool_name: 'edit_egress_service',
  agent_name: 'research',
  status: 'pending',
  requested_at: '2026-09-12T12:00:00Z',
  expires_at: '2026-09-12T12:30:00Z',
  explicit_confirmation: true,
  approval_target: 'background_script',
  background_run_id: 'tool-job:key-rule',
};

it('shows the entire literal Agent Keys edit above decisions without a disclosure', () => {
  const host = 'partner-regional-documentation.integration.delivery.example.org';
  const path = '/v1/customer-managed-integrations/partner-api/long-exact-path/';
  const auth = 'header "X-Partner-Integration-Authorization" (key as-is)';
  const argumentsForReview = {
    target: 'Shared key store (anyone using this agent); service "partner-api" on agent "research"',
    rule: `Update rule 2: "${host}", any port, path prefix "/" → "${host}", port 8443, path prefix "${path}"; ${auth}`,
    effect: '  {"shared":  true,\n  "note": "Key stays saved"}  ',
  };
  const edit = parseToolApprovalContent('io.mindroom.tool_approval', {
    ...keyEdit,
    arguments: argumentsForReview,
  })!;
  act(() => {
    renderer = create(
      <ApprovalArguments
        approval={edit}
        actions={
          <>
            <button type="button">Deny</button>
            <button type="button">Approve</button>
          </>
        }
      />
    );
  });

  const keys = renderer.root.findAllByType('dt').map((node) => node.children.join(''));
  const values = renderer.root.findAllByType('dd');
  expect([...keys].sort()).toEqual(Object.keys(argumentsForReview).sort());
  for (const [key, value] of Object.entries(argumentsForReview)) {
    const field = values[keys.indexOf(key)]!;
    expect(field.props.className).toBe('Value Literal');
    expect(field.findByType('span').children).toEqual([value]);
    expect(field.findByType('span').props.className).not.toContain('Clamped');
  }
  expect(renderer.root.findAllByType('button').map((node) => node.children)).toEqual([
    ['Deny'],
    ['Approve'],
  ]);
  expect(rendered().indexOf(JSON.stringify(argumentsForReview.rule))).toBeLessThan(
    rendered().indexOf('"Deny"')
  );
});

it.each([
  ['a policy approval', { explicit_confirmation: undefined }],
  ['a resolved receipt', { status: 'approved' }],
  ['a partial preview', { arguments_truncated: true }],
  ['an attachment', { full_arguments_url: 'mxc://example.org/key-edit' }],
])('keeps the normal disclosure for %s of the key edit', (_kind, fields) => {
  const edit = parseToolApprovalContent('io.mindroom.tool_approval', {
    ...keyEdit,
    ...fields,
    arguments: { service: 'partner-api', edit_service: { description: 'New description' } },
  })!;
  act(() => {
    renderer = create(<ApprovalArguments approval={edit} />);
  });
  expect(rendered()).toContain('Show all arguments');
  expect(renderer.root.findByType('button').props['aria-expanded']).toBe(false);
  expect(mocks.download).not.toHaveBeenCalled();
});

describe('exact approval arguments', () => {
  it('loads on expansion, retries a failure, and retains the complete result after collapse', async () => {
    mocks.download
      .mockRejectedValueOnce(new Error('Offline'))
      .mockResolvedValueOnce(new Blob([JSON.stringify({ user: 'Jamie', room: 'Project' })]));
    act(() => {
      renderer = create(<ApprovalArguments approval={approval} />);
    });
    expect(mocks.download).not.toHaveBeenCalled();
    await toggle(true);
    expect(JSON.stringify(renderer.toJSON())).toContain('Could not load complete arguments.');
    await act(async () => {
      renderer.root
        .findAll((node) => node.type === 'button' && node.children.includes('Retry'))[0]!
        .props.onClick();
    });
    expect(rendered()).toContain('Jamie');
    await toggle(false);
    await toggle(true);
    expect(mocks.download).toHaveBeenCalledTimes(2);
    expect(rendered()).toContain('Jamie');
  });
  it('does not expose another call’s loaded arguments while its attachment is pending', async () => {
    mocks.download
      .mockResolvedValueOnce(new Blob([JSON.stringify({ user: 'Jamie' })]))
      .mockImplementationOnce(() => new Promise(() => {}));
    act(() => {
      renderer = create(<ApprovalArguments approval={approval} />);
    });
    await toggle(true);
    await act(async () => {
      renderer.update(
        <ApprovalArguments
          approval={{ ...approval, argumentSource: { mxcUri: 'mxc://example.org/other' } }}
        />
      );
    });
    expect(rendered()).not.toContain('Jamie');
    expect(JSON.stringify(renderer.toJSON())).toContain('Loading complete arguments');
  });
});

it('renders actions when no arguments are small enough to preview', () => {
  act(() => {
    renderer = create(
      <ApprovalArguments
        approval={{ ...approval, arguments: {}, argumentSource: null }}
        actions={<button type="button">Deny</button>}
      />
    );
  });
  expect(rendered()).toContain('The arguments are too large to preview.');
  expect(renderer.root.findByType('button').children).toEqual(['Deny']);
});

it('keeps one in-flight download when the same attachment is reparsed during chat updates', async () => {
  let finish!: (blob: Blob) => void;
  mocks.download.mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      })
  );
  act(() => {
    renderer = create(<ApprovalArguments approval={approval} />);
  });
  await toggle(true);
  await act(async () => {
    renderer.update(
      <ApprovalArguments
        approval={{ ...approval, argumentSource: { ...approval.argumentSource! } }}
      />
    );
  });
  expect(mocks.download).toHaveBeenCalledTimes(1);
  await act(async () => {
    finish(new Blob([JSON.stringify({ user: 'Jamie' })]));
  });
  expect(rendered()).toContain('Jamie');
});

it('translates a retained failure without downloading again on language changes', async () => {
  const language = createInstance();
  await language.init({
    lng: 'en',
    fallbackLng: 'en',
    resources: {
      en: { translation: en },
      de: {
        translation: {
          mindroomUi: {
            messages: {
              approvalArguments: {
                loadFailed: 'Vollständige Argumente konnten nicht geladen werden.',
              },
            },
          },
        },
      },
    },
  });
  mocks.download.mockRejectedValueOnce(new Error('Offline'));
  act(() => {
    renderer = create(
      <I18nextProvider i18n={language}>
        <ApprovalArguments approval={approval} />
      </I18nextProvider>
    );
  });
  await toggle(true);
  expect(JSON.stringify(renderer.toJSON())).toContain('Could not load complete arguments.');
  await act(async () => {
    await language.changeLanguage('de');
  });
  expect(JSON.stringify(renderer.toJSON())).toContain(
    'Vollständige Argumente konnten nicht geladen werden.'
  );
  expect(mocks.download).toHaveBeenCalledTimes(1);
});

it('previews the key filled-in arguments and reveals all in the same order', async () => {
  // Matrix canonical JSON sorts keys, so events arrive with body before to.
  const body = 'Hi Grace,\n\nHere is what changed between the releases.';
  const email = parseToolApprovalContent('io.mindroom.tool_approval', {
    approval_id: 'email',
    tool_name: 'send_email',
    agent_name: 'research',
    status: 'pending',
    arguments: { body, cc: [], subject: 'Notes', to: 'grace@example.org' },
    requested_at: '2026-09-12T12:00:00Z',
    expires_at: '2026-09-12T12:30:00Z',
  })!;
  act(() => {
    renderer = create(<ApprovalArguments approval={email} />);
  });
  const keys = () => renderer.root.findAllByType('dt').map((node) => node.children.join(''));
  expect(keys()).toEqual(['to', 'subject', 'body']);
  expect(rendered()).toContain('Hi Grace, Here is what changed between the releases.');
  expect(rendered()).toContain('Show all arguments');
  expect(rendered()).toContain('"4"');
  await toggle(true);
  // The full list keeps the preview's order, so the recipient stays above the long body.
  expect(keys()).toEqual(['to', 'cc', 'subject', 'body']);
  expect(rendered()).toContain(JSON.stringify(body).slice(1, -1));
  expect(rendered()).toContain('Hide arguments');
  expect(mocks.download).not.toHaveBeenCalled();
});

it('strips only leading blank lines from a command preview', async () => {
  const body = '  printf "%s\\n" "sample  release"\n\n  printf "%s\\n" "ready"';
  const command = `\n \t\r\n${body}`;
  act(() => {
    renderer = create(
      <ApprovalArguments
        approval={{
          ...approval,
          toolName: 'shell',
          arguments: { command, timeout: 3 },
          argumentsTruncated: false,
          argumentSource: null,
        }}
      />
    );
  });
  const code = () => renderer.root.findByType('pre');
  expect(code().children).toEqual([body]);
  expect(code().props.className).toBe('Code Clamped');
  expect(code().props['data-own-direction']).toBeUndefined();
  await toggle(true);
  expect(code().children).toEqual([command]);
  expect(code().props.className).toBe('Code');
});

it('keeps indented tool-call JSON out of interface-direction text alignment', () => {
  const steps = [{ name: 'مراجعة' }, { name: 'Publish' }];
  act(() => {
    renderer = create(
      <ApprovalArgumentFields
        value={`steps=${JSON.stringify(steps)}`}
        parse={toToolArgumentFields}
      />
    );
  });
  const code = renderer.root.findByType('pre');
  expect(code.children).toEqual([JSON.stringify(steps, null, 2)]);
  expect(code.props['data-own-direction']).toBeUndefined();
});

it('expands JSON objects into nested fields for non-contact tools', async () => {
  act(() => {
    renderer = create(
      <ApprovalArguments
        approval={{
          ...approval,
          arguments: { payload: '{"room":"Project"}', options: { retries: 2 } },
          argumentsTruncated: false,
          argumentSource: null,
        }}
      />
    );
  });
  await toggle(true);
  expect(renderer.root.findAllByType('dt').map((node) => node.children.join(''))).toEqual([
    'payload',
    'room',
    'options',
    'retries',
  ]);
});

it.each([false, true])(
  'uses a resolved contact name only in the preview (full: %s)',
  async (full) => {
    const target = '@mindroom_harbor:example.org';
    const args = {
      action: 'request',
      party: 'me',
      reason: 'Compare  notes.',
      rules: 'Ask before sharing.',
      target,
    };
    const reason = full ? '  {"topic": "Tuesday"}  ' : args.reason;
    act(() => {
      renderer = create(
        <ApprovalArguments
          approval={{
            ...approval,
            toolName: 'contacts_write',
            arguments: args,
            argumentLabels: { target: 'Harbor Desk' },
            argumentsTruncated: full,
            fullArguments: full ? { ...args, reason } : null,
            argumentSource: null,
          }}
        />
      );
    });
    const keys = () => renderer.root.findAllByType('dt').map((node) => node.children.join(''));
    expect(keys()).toEqual(['Contact', 'Request as', 'Reason']);
    expect(rendered()).toContain('Harbor Desk');
    expect(rendered()).not.toContain(target);
    await toggle(true);
    expect(keys().sort()).toEqual(['action', 'party', 'reason', 'rules', 'target']);
    expect(rendered()).toContain(JSON.stringify(reason));
    expect(rendered()).toContain(target);
    expect(rendered()).not.toContain('Harbor Desk');
  }
);
