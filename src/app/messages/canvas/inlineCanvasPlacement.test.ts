import { ClientEvent, MatrixEvent } from 'matrix-js-sdk';
import { describe, expect, it } from 'vitest';
import { agentId, makeUiEvent, makeUiRoom, roomId, viewerId } from '../../ui-actions/testUtils';
import { keepSyncedEdits } from '../../matrix/client/syncedEdits';
import { sanitizeCustomHtml } from '../../rich-text/sanitize';
import { getReplySlot, parseRenderedHtml, prepareAgentReplyDom } from '../agent-run/replyDom';
import { indexCanvasPlacements, projectCanvasPlacements } from './inlineCanvasPlacement';

const replyId = '0123456789abcdef0123456789abcdef';
const bindingKey = 'io.mindroom.reply_id';
const streamKey = 'io.mindroom.stream_status';
const thread = { rel_type: 'm.thread', event_id: '$thread' };
const activeRuns = [{ agentId, threadId: '$thread' }];
const reply = (content: Record<string, unknown> = {}, overrides: Record<string, unknown> = {}) =>
  new MatrixEvent({
    event_id: '$reply',
    room_id: roomId,
    type: 'm.room.message',
    sender: agentId,
    content: {
      msgtype: 'm.text',
      body: 'Answer',
      [bindingKey]: replyId,
      'm.relates_to': thread,
      ...content,
    },
    ...overrides,
  });
const canvas = (metadata: Record<string, unknown> = {}, overrides: Record<string, unknown> = {}) =>
  makeUiEvent(
    {
      action: 'show_canvas',
      inline: true,
      reply_id: replyId,
      canvas: { title: 'Choice', html: '<p>Choice</p>' },
      ...metadata,
    },
    overrides
  );
const project = (
  events: MatrixEvent[],
  overrides: Partial<Parameters<typeof projectCanvasPlacements>[0]> = {}
) => {
  const { room } = makeUiRoom();
  return projectCanvasPlacements({
    index: indexCanvasPlacements(events, roomId),
    room,
    viewerId,
    activeRuns,
    ignored: new Set(),
    revealed: new Set(),
    blocked: () => false,
    timelineSetFor: () => room.getUnfilteredTimelineSet(),
    ...overrides,
  });
};

const replace = (event: MatrixEvent, content: Record<string, unknown>) =>
  event.makeReplaced(
    new MatrixEvent({
      type: 'm.room.message',
      room_id: roomId,
      event_id: '$edit',
      origin_server_ts: 200_000,
      sender: event.getSender(),
      content: {
        'm.relates_to': { rel_type: 'm.replace', event_id: event.getId() },
        'm.new_content': content,
      },
    })
  );

describe('inline Canvas projection', () => {
  it('nominates an accepted notice only for its unique immutable primary', () => {
    const owner = reply();
    const notice = canvas();
    const duplicateCopy = reply();
    const ordered = project([notice, duplicateCopy, owner]);
    expect(ordered.byReply.get('$reply')?.get('$request')).toBe(notice);
    expect(ordered.parked.size).toBe(0);
    expect(project([owner, notice, reply({}, { event_id: '$second' })]).byReply.size).toBe(0);
  });

  it('requires trusted originals, the same sender and exact room and thread, and the requester', () => {
    const second = '@mindroom_second:example.org';
    const untrusted = '@random:example.org';
    const deck = [
      [reply(), canvas({ reply_id: undefined })],
      [reply({ [bindingKey]: undefined }), canvas()],
      [reply({ [bindingKey]: 'another reply' }), canvas()],
      [reply({ 'm.relates_to': { ...thread, event_id: '$different' } }), canvas()],
      [reply({ 'm.relates_to': undefined }), canvas()],
      [reply({ 'm.relates_to': { ...thread, rel_type: 'm.replace' } }), canvas()],
      [reply({}, { room_id: '!elsewhere:example.org' }), canvas()],
      [reply({}, { sender: second }), canvas()],
      [
        reply({}, { sender: untrusted }),
        canvas({ agent_user_id: untrusted }, { sender: untrusted }),
      ],
      [reply(), canvas({ requester_id: second })],
      [reply(), canvas({ inline: false })],
    ];
    for (const events of deck) expect(project(events).byReply.size).toBe(0);
    const original = reply({ [bindingKey]: undefined });
    replace(original, { msgtype: 'm.text', body: 'Anchor added in edit', [bindingKey]: replyId });
    expect(project([original, canvas()]).byReply.size).toBe(0);
  });

  it('requires a live writer as well as a live latest reply to park the notice', () => {
    const owner = reply({ [streamKey]: 'streaming' });
    const notice = canvas();
    const reopened = project([owner, notice], { activeRuns: [] });
    expect(reopened.byReply.get('$reply')?.has('$request')).toBe(true);
    expect(reopened.parked.size).toBe(0);
    expect(
      project([owner, notice], { activeRuns: [{ agentId, threadId: null }] }).parked.size
    ).toBe(0);
    expect(project([owner, notice]).parked).toEqual(new Set(['$request']));
    expect(project([owner, notice], { revealed: new Set(['$request']) }).byReply.size).toBe(0);
    expect(project([owner, notice], { blocked: (event) => event === owner }).byReply.size).toBe(0);
    replace(owner, { msgtype: 'm.text', body: 'Stopped', [streamKey]: 'stopped' });
    expect(project([owner, notice]).parked.size).toBe(0);
    expect(project([owner, notice]).byReply.get('$reply')?.has('$request')).toBe(true);
    replace(owner, { msgtype: 'm.text', body: 'Edit has no own live phase' });
    expect(project([owner, notice]).parked.size).toBe(0);
    replace(notice, { msgtype: 'm.text', body: 'No longer a notice' });
    expect(project([owner, notice]).byReply.size).toBe(0);
  });

  it.each(['m.text', 'm.notice'])(
    'parks notices through progress edits of a %s primary',
    (msgtype) => {
      const owner = reply({ msgtype, [streamKey]: 'streaming' });
      const notice = canvas();
      expect(project([owner, notice]).parked).toEqual(new Set(['$request']));
      replace(owner, { msgtype: 'm.notice', body: 'Progress', [streamKey]: 'streaming' });
      expect(project([owner, notice]).parked).toEqual(new Set(['$request']));
      expect(project([owner, notice]).byReply.get('$reply')?.get('$request')).toBe(notice);
      replace(owner, { msgtype: 'm.text', body: 'Finished', [streamKey]: 'completed' });
      expect(project([owner, notice]).parked.size).toBe(0);
      expect(project([owner, notice]).byReply.get('$reply')?.get('$request')).toBe(notice);
    }
  );

  it('does not treat an action-bearing notice as an original or revised reply body', () => {
    const actionNotice = {
      msgtype: 'm.notice',
      body: 'An action rather than a reply',
      'io.mindroom.ui_action': { action: 'open_panel' },
      [streamKey]: 'streaming',
    };
    const notice = canvas();
    expect(project([reply(actionNotice), notice]).byReply.size).toBe(0);
    const owner = reply();
    replace(owner, actionNotice);
    expect(project([owner, notice]).byReply.size).toBe(0);
  });

  it('releases parking when a newer encrypted finish has not applied to the reply yet', () => {
    const owner = reply({ [streamKey]: 'streaming' }, { event_id: '$sealed-reply' });
    const notice = canvas();
    const { mx } = makeUiRoom();
    const unbind = keepSyncedEdits(mx);
    try {
      expect(project([owner, notice]).parked.has('$request')).toBe(true);
      mx.emit(
        ClientEvent.Event,
        new MatrixEvent({
          type: 'm.room.encrypted',
          event_id: '$sealed-finish',
          sender: agentId,
          room_id: roomId,
          content: {
            'm.relates_to': { rel_type: 'm.replace', event_id: owner.getId() },
            [streamKey]: 'stopped',
          },
        })
      );
      expect(project([owner, notice]).parked.has('$request')).toBe(false);
    } finally {
      unbind();
    }
  });

  it('uses only the first sole-link paragraph per event, never surrounding prose, quotes or code', () => {
    const link =
      '<a href="https://matrix.to/#/%21room%3Aexample.org/%24request">Canvas: Choice</a>';
    const otherRoom = link.replace('room%3Aexample', 'elsewhere%3Aexample');
    const html = [
      `<blockquote><p>${link}</p></blockquote>`,
      `<pre><code>${link}</code></pre>`,
      `<p>Example: ${link}</p>`,
      `<p>${link} and ${link}</p>`,
      `<p>${otherRoom}</p>`,
      `<p> ${link} </p>`,
      `<p>${link}</p>`,
    ].join('');
    const dom = parseRenderedHtml(sanitizeCustomHtml(html), {});
    const args = { canonicalDom: dom, runErrorEnabled: false };
    const placed = prepareAgentReplyDom({
      ...args,
      canvases: { roomId, ids: new Map([['$request', canvas()]]) },
    });
    expect(placed.nodes.map(getReplySlot)).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { kind: 'canvas', eventId: '$request', label: 'Canvas: Choice' },
      undefined,
    ]);
    expect(dom.every((node) => !getReplySlot(node))).toBe(true);
    expect(prepareAgentReplyDom(args).canvasPlaced).toBe(false);
  });
});
