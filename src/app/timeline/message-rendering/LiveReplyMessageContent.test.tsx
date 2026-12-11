import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { MatrixEvent, type IContent, type MatrixClient } from 'matrix-js-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import { getLiveReplyStore } from '../../messages/live/liveReplyStore';
import { LiveReplyMessageContent } from './LiveReplyMessageContent';

vi.mock('../../messages/content/RenderMessageContent', async () => {
  const ReactImport = await import('react');
  return {
    RenderMessageContent: (props: Record<string, unknown>) =>
      ReactImport.createElement('render-message-content', props),
  };
});

const ROOM = '!room:example';
const REPLY = '$reply';
const AGENT = '@mindroom_agent:example';

const reply = new MatrixEvent({
  type: 'm.room.message',
  room_id: ROOM,
  event_id: REPLY,
  sender: AGENT,
  origin_server_ts: 1,
  content: { msgtype: 'm.text', body: 'Thinking...' },
});
const durable = (status: string): IContent => ({
  msgtype: 'm.text',
  body: 'See https://example.org/docs',
  'io.mindroom.stream_status': status,
});

describe('LiveReplyMessageContent', () => {
  const mx = { getUserId: () => '@viewer:example', getRoom: () => null } as unknown as MatrixClient;
  let renderer: ReactTestRenderer | undefined;

  afterEach(() => {
    act(() => renderer?.unmount());
    renderer = undefined;
    getLiveReplyStore(mx).clear();
  });

  const renderedUrlPreview = (content: IContent) => {
    act(() => {
      renderer = create(
        <MatrixClientProvider value={mx}>
          <LiveReplyMessageContent
            mEvent={reply}
            displayName="Agent"
            msgType="m.text"
            ts={1}
            getContent={(() => content) as never}
            urlPreview
            htmlReactParserOptions={{}}
            linkifyOpts={{}}
          />
        </MatrixClientProvider>
      );
    });
    return renderer?.root.findByType('render-message-content' as never).props.urlPreview;
  };

  it('holds URL previews while live frames show over the reply', () => {
    act(() =>
      getLiveReplyStore(mx).ingest(
        ROOM,
        AGENT,
        {
          reply: REPLY,
          sid: '1761858000123-0a1b2c3d',
          seq: 0,
          snapshot: {
            md: 'See https://exa',
            reasoning: '',
            tools: [],
            status: 'streaming',
            activity: '',
            segments: [],
          },
        },
        Date.now()
      )
    );

    expect(renderedUrlPreview(durable('streaming'))).toBe(false);
  });

  it('shows URL previews of the final edit', () => {
    expect(renderedUrlPreview(durable('completed'))).toBe(true);
  });

  it('passes msgType="m.text" when a live frame overlays an m.file long-text checkpoint', () => {
    act(() =>
      getLiveReplyStore(mx).ingest(
        ROOM,
        AGENT,
        {
          reply: REPLY,
          sid: '1761858000123-0a1b2c3d',
          seq: 1,
          snapshot: {
            md: 'Live reply text',
            reasoning: '',
            tools: [],
            status: 'streaming',
            activity: '',
            segments: [],
          },
        },
        Date.now()
      )
    );
    const sidecarCheckpoint: IContent = {
      msgtype: 'm.file',
      body: 'Preview',
      url: 'mxc://example/sidecar',
      'io.mindroom.stream_status': 'streaming',
      'io.mindroom.long_text': { version: 2, encoding: 'matrix_event_content_json' },
    };
    act(() => {
      renderer = create(
        <MatrixClientProvider value={mx}>
          <LiveReplyMessageContent
            mEvent={reply}
            displayName="Agent"
            msgType="m.file"
            ts={1}
            getContent={(() => sidecarCheckpoint) as never}
            urlPreview
            htmlReactParserOptions={{}}
            linkifyOpts={{}}
          />
        </MatrixClientProvider>
      );
    });
    const renderedProps = renderer!.root.findByType('render-message-content' as never).props;
    expect(renderedProps.msgType).toBe('m.text');
    expect(renderedProps.getContent().msgtype).toBe('m.text');
  });
});
