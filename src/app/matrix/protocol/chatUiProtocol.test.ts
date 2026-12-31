import { describe, expect, it, vi } from 'vitest';
import {
  chatUiActionToDestination,
  readCanvasNoticeTitle,
  readChatUiAction,
} from './chatUiProtocol';
import { agentId, makeUiEvent, makeUiRoom, viewerId } from '../../ui-actions/testUtils';

describe('readChatUiAction', () => {
  it('binds a computer request to its event, actual sender, and canonical thread', () => {
    const { room } = makeUiRoom();
    expect(readChatUiAction(makeUiEvent(), viewerId, room)).toEqual({
      eventId: '$request',
      action: 'show_computer',
      agentUserId: agentId,
      threadId: '$thread',
    });
  });

  it.each([
    'general',
    'account',
    'notifications',
    'devices',
    'emojis-stickers',
    'developer',
    'about',
  ])('accepts the supported settings section %s', (section) => {
    const { room } = makeUiRoom();
    expect(
      readChatUiAction(makeUiEvent({ action: 'open_settings', section }), viewerId, room)
    ).toMatchObject({ action: 'open_settings', section });
  });

  it('accepts the existing Members side panel', () => {
    const { room } = makeUiRoom();
    expect(
      readChatUiAction(makeUiEvent({ action: 'open_panel', panel: 'members' }), viewerId, room)
    ).toMatchObject({ action: 'open_panel', panel: 'members' });
  });

  it('carries the checked authority into a destination request, including unknown future IDs', () => {
    const { room } = makeUiRoom();
    const params = { setting: 'messageSpacing' };
    const action = readChatUiAction(
      makeUiEvent({ action: 'open_destination', destination: 'settings/future', params }),
      viewerId,
      room
    );
    if (!action || action.action === 'show_canvas') throw new Error('No destination action');
    expect(chatUiActionToDestination(action, room.roomId)).toMatchObject({
      initiator: 'agent',
      senderAgentUserId: agentId,
      destination: 'settings/future',
      params,
      source: { roomId: room.roomId, threadId: action.threadId },
    });
  });

  it('accepts a room request only when it has no thread relation', () => {
    const { room } = makeUiRoom();
    const event = makeUiEvent({ thread_id: null });
    delete event.event.content!['m.relates_to'];
    expect(readChatUiAction(event, viewerId, room)?.threadId).toBeUndefined();
    expect(readChatUiAction(makeUiEvent({ thread_id: null }), viewerId, room)).toBeUndefined();
  });

  it.each([
    { version: 2 },
    { version: true },
    { action: 'eval', javascript: 'alert(1)' },
    { action: 'open_settings', section: 'https://evil.example' },
    { action: 'open_panel', panel: 'unknown' },
    { action: 'open_destination', destination: '../ui/settings' },
    { action: 'open_destination', destination: 'settings', params: { section: ['account'] } },
    { action: 'open_destination', destination: 'settings', requester_id: '@bob:example.org' },
    { requester_id: '@bob:example.org' },
    { action: 'show_canvas', canvas: { title: 'Plan', html: '' }, requester_id: undefined },
    { action: 'show_canvas', canvas: { title: 'Plan', html: '' }, requester_id: 7 },
    { agent_user_id: '@mindroom_second:example.org' },
    { room_id: '!another:example.org' },
    { thread_id: '$another' },
    { thread_id: undefined },
  ])('rejects unsupported or inconsistent metadata %j', (metadata) => {
    const { room } = makeUiRoom();
    expect(readChatUiAction(makeUiEvent(metadata), viewerId, room)).toBeUndefined();
  });

  it.each([
    { action: 'show_computer' },
    { action: 'open_settings', section: 'general' },
    { action: 'open_panel', panel: 'members' },
  ])('keeps $action for the member who asked for it', (metadata) => {
    const { room } = makeUiRoom();
    const event = makeUiEvent({ ...metadata, requester_id: '@bob:example.org' });
    expect(readChatUiAction(event, viewerId, room)).toBeUndefined();
  });

  it('rejects foreign, ordinary, and departed senders', () => {
    const { room } = makeUiRoom();
    ['@mindroom_foreign:elsewhere.org', viewerId, '@mindroom_departed:example.org'].forEach(
      (sender) => {
        expect(
          readChatUiAction(makeUiEvent({ agent_user_id: sender }, { sender }), viewerId, room)
        ).toBeUndefined();
      }
    );
  });

  it('rejects edits, edited originals, redactions, local echoes, and non-notice messages', () => {
    const { room } = makeUiRoom();
    const edit = makeUiEvent();
    edit.event.content!['m.relates_to'] = { rel_type: 'm.replace', event_id: '$original' };
    const edited = makeUiEvent();
    edited.makeReplaced(edit);
    const redacted = makeUiEvent();
    redacted.makeRedacted(makeUiEvent({}, { type: 'm.room.redaction' }), room);
    const text = makeUiEvent();
    text.event.content!.msgtype = 'm.text';
    [edit, edited, redacted, text, makeUiEvent({}, { event_id: undefined })].forEach((event) => {
      expect(readChatUiAction(event, viewerId, room)).toBeUndefined();
    });
  });

  it('keeps a request whose bundled edit is another member’s, not the agent’s', () => {
    const { room } = makeUiRoom();
    const withBundledEdit = (sender: string) =>
      makeUiEvent(
        {},
        { unsigned: { 'm.relations': { 'm.replace': { event_id: '$edit', sender } } } }
      );

    expect(readChatUiAction(withBundledEdit(viewerId), viewerId, room)).toMatchObject({
      eventId: '$request',
      action: 'show_computer',
    });
    expect(readChatUiAction(withBundledEdit(agentId), viewerId, room)).toBeUndefined();
  });

  describe('show_canvas', () => {
    const canvas = { title: 'Choose a plan', html: '<button>Pro</button>' };
    const canvasEdit = (metadata: Record<string, unknown>) =>
      makeUiEvent(
        {},
        {
          event_id: '$edit',
          content: {
            msgtype: 'm.notice',
            body: '* Updated panel',
            'm.relates_to': { rel_type: 'm.replace', event_id: '$request' },
            'm.new_content': {
              msgtype: 'm.notice',
              body: 'Updated panel',
              'io.mindroom.ui_action': {
                version: 1,
                action: 'show_canvas',
                requester_id: viewerId,
                agent_user_id: agentId,
                room_id: '!room:example.org',
                thread_id: '$thread',
                ...metadata,
              },
            },
          },
        }
      );

    it('reads the canvas title and HTML', () => {
      const { room } = makeUiRoom();
      const event = makeUiEvent({ action: 'show_canvas', canvas });
      expect(readChatUiAction(event, viewerId, room)).toEqual({
        eventId: '$request',
        action: 'show_canvas',
        agentUserId: agentId,
        threadId: '$thread',
        canvas,
        revisionEventId: '$request',
        event,
        requesterId: viewerId,
      });
    });

    it('opens for any joined member and names who asked for it', () => {
      const { room } = makeUiRoom();
      const bob = '@bob:example.org';
      const event = makeUiEvent({ action: 'show_canvas', canvas, requester_id: bob });
      expect(readChatUiAction(event, viewerId, room)).toMatchObject({
        action: 'show_canvas',
        canvas,
        requesterId: bob,
      });
      // A viewer who is not in the room is offered nothing.
      expect(readChatUiAction(event, '@carol:example.org', room)).toBeUndefined();
    });

    it("holds another member's canvas edits against that member, never the viewer", () => {
      const { room } = makeUiRoom();
      const bob = '@bob:example.org';
      const updated = makeUiEvent({ action: 'show_canvas', canvas, requester_id: bob });
      updated.makeReplaced(
        canvasEdit({ canvas: { title: 'Step 2', html: '<p>2</p>' }, requester_id: bob })
      );
      expect(readChatUiAction(updated, viewerId, room)).toMatchObject({
        revisionEventId: '$edit',
        requesterId: bob,
      });
      // An edit that names the viewer would hand them the canvas; it is no edit of this request.
      const claimed = makeUiEvent({ action: 'show_canvas', canvas, requester_id: bob });
      claimed.makeReplaced(canvasEdit({ canvas: { title: 'Step 2', html: '<p>2</p>' } }));
      expect(readChatUiAction(claimed, viewerId, room)).toMatchObject({
        canvas,
        revisionEventId: '$request',
        requesterId: bob,
      });
    });

    it.each([
      { canvas: undefined },
      { canvas: { title: '', html: '<p></p>' } },
      { canvas: { title: '   ', html: '<p></p>' } },
      { canvas: { title: 'x'.repeat(201), html: '<p></p>' } },
      { canvas: { title: 'Ok', html: 5 } },
      { canvas: { title: 'Ok', html: 'x'.repeat(128 * 1024 + 1) } },
    ])('rejects invalid canvas content %#', (metadata) => {
      const { room } = makeUiRoom();
      expect(
        readChatUiAction(makeUiEvent({ action: 'show_canvas', ...metadata }), viewerId, room)
      ).toBeUndefined();
    });

    it('reads a page uploaded as media, plain or encrypted', () => {
      const { room } = makeUiRoom();
      const document = { mimetype: 'text/html', size: 30_000, url: 'mxc://example.org/page' };
      expect(
        readChatUiAction(
          makeUiEvent({ action: 'show_canvas', canvas: { title: 'Report', document } }),
          viewerId,
          room
        )
      ).toMatchObject({
        canvas: { title: 'Report', document: { mxcUrl: 'mxc://example.org/page', size: 30_000 } },
      });
      const file = {
        url: 'mxc://example.org/enc',
        key: { k: 'key' },
        iv: 'iv',
        hashes: { sha256: 'hash' },
        v: 'v2',
      };
      expect(
        readChatUiAction(
          makeUiEvent({
            action: 'show_canvas',
            canvas: { title: 'Report', document: { mimetype: 'text/html', size: 10, file } },
          }),
          viewerId,
          room
        )
      ).toMatchObject({
        canvas: { document: { mxcUrl: 'mxc://example.org/enc', encryptedFile: file, size: 10 } },
      });
    });

    it.each([
      { mimetype: 'text/plain', size: 10, url: 'mxc://example.org/page' },
      { mimetype: 'text/html', size: 0, url: 'mxc://example.org/page' },
      { mimetype: 'text/html', size: 4 * 1024 * 1024 + 1, url: 'mxc://example.org/page' },
      { mimetype: 'text/html', size: 10, url: 'https://evil.example/page' },
      { mimetype: 'text/html', size: 10, file: { url: 'mxc://example.org/enc' } },
      {
        mimetype: 'text/html',
        size: 10,
        url: 'mxc://example.org/page',
        file: { url: 'mxc://example.org/enc', key: { k: 'k' }, iv: 'iv', hashes: { sha256: 'h' } },
      },
    ])('rejects an unusable page reference %#', (document) => {
      const { room } = makeUiRoom();
      expect(
        readChatUiAction(
          makeUiEvent({ action: 'show_canvas', canvas: { title: 'Report', document } }),
          viewerId,
          room
        )
      ).toBeUndefined();
    });

    it('shows the latest same-request edit of a canvas', () => {
      const { room } = makeUiRoom();
      const original = makeUiEvent({ action: 'show_canvas', canvas });
      original.makeReplaced(canvasEdit({ canvas: { title: 'Step 2', html: '<p>2</p>' } }));
      expect(readChatUiAction(original, viewerId, room)).toMatchObject({
        eventId: '$request',
        action: 'show_canvas',
        canvas: { title: 'Step 2', html: '<p>2</p>' },
        revisionEventId: '$edit',
      });
    });

    it('ignores an edit from another sender even when the SDK applied it', () => {
      const { room } = makeUiRoom();
      const original = makeUiEvent({ action: 'show_canvas', canvas });
      // The patched SDK applies no edit from another sender; the protocol checks the sender again.
      vi.spyOn(original, 'replacingEvent').mockReturnValue(
        Object.assign(canvasEdit({ canvas: { title: 'Phish', html: '<p>log in</p>' } }), {
          getSender: () => '@mindroom_second:example.org',
        })
      );
      expect(readChatUiAction(original, viewerId, room)).toMatchObject({
        canvas,
        revisionEventId: '$request',
      });
    });

    it('keeps the original inline reply binding and rejects edits that move it', () => {
      const { room } = makeUiRoom();
      const original = makeUiEvent({
        action: 'show_canvas',
        canvas,
        inline: true,
        reply_id: 'reply-a',
      });
      const next = { title: 'Next', html: '<p>Next</p>' };
      original.makeReplaced(canvasEdit({ canvas: next, inline: true, reply_id: 'reply-b' }));
      expect(readChatUiAction(original, viewerId, room)).toMatchObject({
        replyId: 'reply-a',
        canvas,
      });
      original.makeReplaced(canvasEdit({ canvas: next, inline: true, reply_id: 'reply-a' }));
      expect(readChatUiAction(original, viewerId, room)).toMatchObject({
        replyId: 'reply-a',
        canvas: next,
      });
    });

    it('keeps the original canvas when an edit changes its authority', () => {
      const { room } = makeUiRoom();
      [
        { requester_id: '@bob:example.org' },
        { thread_id: '$another' },
        { action: 'show_computer' },
        { canvas: { title: '', html: '' } },
        // An edit cannot start sharing what the user does in a page that never said so.
        { share_state: true },
        { inline: true },
      ].forEach((metadata) => {
        const original = makeUiEvent({ action: 'show_canvas', canvas });
        original.makeReplaced(canvasEdit({ canvas, ...metadata }));
        expect(readChatUiAction(original, viewerId, room)).toMatchObject({
          canvas,
          revisionEventId: '$request',
        });
      });
    });

    it('tells the panel when a canvas shares its state, and keeps it through edits', () => {
      const { room } = makeUiRoom();
      const original = makeUiEvent({ action: 'show_canvas', canvas, share_state: true });
      original.makeReplaced(
        canvasEdit({ canvas: { title: 'Step 2', html: '<p>2</p>' }, share_state: true })
      );
      expect(readChatUiAction(original, viewerId, room)).toMatchObject({
        shareState: true,
        revisionEventId: '$edit',
      });
      // An edit that drops sharing is no edit of this request.
      const quiet = makeUiEvent({ action: 'show_canvas', canvas, share_state: true });
      quiet.makeReplaced(canvasEdit({ canvas: { title: 'Step 2', html: '<p>2</p>' } }));
      expect(readChatUiAction(quiet, viewerId, room)).toMatchObject({
        shareState: true,
        revisionEventId: '$request',
      });
      expect(
        readChatUiAction(makeUiEvent({ action: 'show_canvas', canvas }), viewerId, room)
      ).not.toHaveProperty('shareState');
    });

    it("reads each revision's raw and width, and leaves out what it cannot use", () => {
      const { room } = makeUiRoom();
      const page = { title: 'Site', html: '<p>site</p>', raw: true, width: 1440 };
      const original = makeUiEvent({ action: 'show_canvas', canvas: page, inline: true });
      expect(readChatUiAction(original, viewerId, room)).toMatchObject({ canvas: page });
      // Presentation belongs to the revision: an update states it again or drops it.
      original.makeReplaced(
        canvasEdit({ canvas: { title: 'Site', html: '<p>v2</p>', width: 390 }, inline: true })
      );
      expect(readChatUiAction(original, viewerId, room)).toMatchObject({
        canvas: { title: 'Site', html: '<p>v2</p>', width: 390 },
        revisionEventId: '$edit',
      });
      for (const [raw, width] of [
        ['yes', 319],
        [1, 2561],
        [false, 800.5],
        [null, '800'],
      ]) {
        const shown = readChatUiAction(
          makeUiEvent({ action: 'show_canvas', canvas: { ...canvas, raw, width } }),
          viewerId,
          room
        );
        expect(shown).toMatchObject({ canvas });
        expect(shown && 'canvas' in shown ? shown.canvas : {}).not.toHaveProperty('raw');
        expect(shown && 'canvas' in shown ? shown.canvas : {}).not.toHaveProperty('width');
      }
    });

    it("reads each revision's library names, keeping unknown ones for the page to report", () => {
      const { room } = makeUiRoom();
      const page = { ...canvas, libraries: ['chartjs', 'mermaid', 'plotly'] };
      const original = makeUiEvent({ action: 'show_canvas', canvas: page });
      expect(readChatUiAction(original, viewerId, room)).toMatchObject({ canvas: page });
      original.makeReplaced(canvasEdit({ canvas: { title: 'Next', html: '<p>2</p>' } }));
      const updated = readChatUiAction(original, viewerId, room);
      expect(updated && 'canvas' in updated ? updated.canvas : {}).not.toHaveProperty('libraries');
      const names = [1, '', 'x'.repeat(65), null, ...Array.from({ length: 20 }, (_, i) => `l${i}`)];
      const capped = readChatUiAction(
        makeUiEvent({ action: 'show_canvas', canvas: { ...canvas, libraries: names } }),
        viewerId,
        room
      );
      expect(capped && 'canvas' in capped ? capped.canvas.libraries : []).toEqual(
        Array.from({ length: 16 }, (_, i) => `l${i}`)
      );
      for (const libraries of ['chartjs', [], [3], { chartjs: true }]) {
        const shown = readChatUiAction(
          makeUiEvent({ action: 'show_canvas', canvas: { ...canvas, libraries } }),
          viewerId,
          room
        );
        expect(shown && 'canvas' in shown ? shown.canvas : {}).not.toHaveProperty('libraries');
      }
    });

    it('keeps inline presentation fixed through revisions', () => {
      const { room } = makeUiRoom();
      const original = makeUiEvent({ action: 'show_canvas', canvas, inline: true });
      original.makeReplaced(
        canvasEdit({ canvas: { title: 'New', html: '<p>new</p>' }, inline: true })
      );
      expect(readChatUiAction(original, viewerId, room)).toMatchObject({
        inline: true,
        revisionEventId: '$edit',
      });
      original.makeReplaced(canvasEdit({ canvas: { title: 'Panel', html: '<p>panel</p>' } }));
      expect(readChatUiAction(original, viewerId, room)).toMatchObject({
        inline: true,
        revisionEventId: '$request',
      });
      expect(
        readChatUiAction(makeUiEvent({ action: 'show_canvas', canvas }), viewerId, room)
      ).not.toHaveProperty('inline');
    });

    it('never treats the edit event itself as a request', () => {
      const { room } = makeUiRoom();
      expect(readChatUiAction(canvasEdit({ canvas }), viewerId, room)).toBeUndefined();
    });

    it('names a canvas notice by its title, for any viewer', () => {
      const shown = makeUiEvent({
        action: 'show_canvas',
        canvas,
        requester_id: '@bob:example.org',
      });
      expect(readCanvasNoticeTitle(shown.getContent())).toBe('Choose a plan');
      // An update's title, as the edited event shows it.
      const updated = makeUiEvent({ action: 'show_canvas', canvas });
      updated.makeReplaced(canvasEdit({ canvas: { title: 'Step 2', html: '<p>2</p>' } }));
      expect(readCanvasNoticeTitle(updated.getContent())).toBe('Step 2');
      [
        makeUiEvent(),
        makeUiEvent({ action: 'show_canvas', canvas, version: 2 }),
        makeUiEvent({ action: 'show_canvas', canvas: { title: ' ', html: '<p></p>' } }),
        makeUiEvent(
          {},
          {
            content: {
              msgtype: 'm.text',
              body: 'Hi',
              'io.mindroom.ui_action': { version: 1, action: 'show_canvas', canvas },
            },
          }
        ),
      ].forEach((event) => expect(readCanvasNoticeTitle(event.getContent())).toBeUndefined());
    });
  });
});
