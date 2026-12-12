import { MatrixEvent, ReceiptType } from 'matrix-js-sdk';
import { synthesizeReceipt } from 'matrix-js-sdk/lib/models/read-receipt';
import { expect, it } from 'vitest';
import { getEventReadersById, getJoinedEventReaders } from './receiptReaders';
import { AVERY, ME, SAM, SENDER, message, readerRoom } from './test-utils/readerRoom';

const OTHER = '@lee:example.org';

const makeRoom = () => {
  const { room, join } = readerRoom();
  join(SAM);
  join(OTHER);
  return room;
};

it('keeps only other readers at or past the message as receipts advance', async () => {
  const room = makeRoom();
  const before = message('$before', 1);
  const target = message('$target', 2);
  const later = message('$later', 3);
  await room.addLiveEvents([before, target, later], { addToState: false });
  room.addReceipt(synthesizeReceipt(SAM, before, ReceiptType.Read));
  room.addReceipt(synthesizeReceipt(ME, later, ReceiptType.ReadPrivate));
  room.addReceipt(synthesizeReceipt(SENDER, later, ReceiptType.Read));
  room.addReceipt(synthesizeReceipt(AVERY, target, ReceiptType.Read));
  expect(getEventReadersById(room, '$target', ME)).toEqual([AVERY]);

  room.addReceipt(synthesizeReceipt(AVERY, later, ReceiptType.Read));
  expect(getEventReadersById(room, '$target', ME)).toEqual([AVERY]);
});

it('does not advance a public receipt just because the member posted later', async () => {
  const room = makeRoom();
  const before = message('$before', 1);
  const target = message('$target', 2);
  const post = message('$post', 3, undefined, AVERY);
  await room.addLiveEvents([before, target, post], { addToState: false });

  expect(room.hasUserReadEvent(AVERY, '$target')).toBe(true);
  expect(room.getReadReceiptForUserId(AVERY, true)).toBeNull();
  expect(getEventReadersById(room, '$target', ME)).toEqual([]);

  room.addReceipt(synthesizeReceipt(AVERY, before, ReceiptType.Read));
  expect(getEventReadersById(room, '$target', ME)).toEqual([]);
  room.addReceipt(synthesizeReceipt(AVERY, target, ReceiptType.Read));
  expect(getEventReadersById(room, '$target', ME)).toEqual([AVERY]);
});

it('counts receipts at or past a reply in its own thread and unthreaded receipts', async () => {
  const room = makeRoom();
  const root = message('$root', 1);
  const otherRoot = message('$other', 2);
  const before = message('$before', 3, '$root');
  const target = message('$reply', 4, '$root');
  const later = message('$later', 5, '$root', SAM);
  const elsewhere = message('$elsewhere', 6, '$other');
  const main = message('$main', 7);
  await room.addLiveEvents([root, otherRoot, main], { addToState: false });
  room.createThread('$root', root, [before, target, later], false);
  room.createThread('$other', otherRoot, [elsewhere], false);
  room.addReceipt(synthesizeReceipt(OTHER, elsewhere, ReceiptType.Read));
  room.addReceipt(synthesizeReceipt(SAM, before, ReceiptType.Read));
  room.addReceipt(synthesizeReceipt(SAM, main, ReceiptType.Read));
  expect(room.hasUserReadEvent(SAM, '$reply')).toBe(true);
  room.addReceipt(synthesizeReceipt(AVERY, target, ReceiptType.Read));
  expect(getEventReadersById(room, '$reply', ME)).toEqual([AVERY]);

  room.addReceipt(synthesizeReceipt(AVERY, later, ReceiptType.Read));
  expect(getEventReadersById(room, '$reply', ME)).toEqual([AVERY]);

  room.addReceipt(synthesizeReceipt(OTHER, elsewhere, ReceiptType.Read, true));
  expect(getEventReadersById(room, '$reply', ME)).toEqual([AVERY, OTHER]);
});

it('counts unthreaded receipts across timelines at the same timestamp', async () => {
  const room = makeRoom();
  const root = message('$root', 1);
  const main = message('$main', 2);
  const reply = message('$reply', 2, '$root');
  await room.addLiveEvents([root, main], { addToState: false });
  room.createThread('$root', root, [reply], false);

  room.addReceipt(synthesizeReceipt(AVERY, reply, ReceiptType.Read, true));
  expect(room.hasUserReadEvent(AVERY, '$main')).toBe(true);
  expect(getEventReadersById(room, '$main', ME)).toEqual([AVERY]);
});

it('keeps unthreaded and main-only read positions independent as they advance', async () => {
  const room = makeRoom();
  const root = message('$root', 1);
  const reply = message('$reply', 2, '$root');
  const next = message('$next', 3, '$root');
  const main = message('$main', 4);
  await room.addLiveEvents([root, main], { addToState: false });
  room.createThread('$root', root, [reply, next], false);

  room.addReceipt(synthesizeReceipt(AVERY, reply, ReceiptType.Read, true));
  expect(getEventReadersById(room, '$reply', ME)).toEqual([AVERY]);

  room.addReceipt(synthesizeReceipt(AVERY, main, ReceiptType.Read));
  expect(room.getReadReceiptForUserId(AVERY, true)?.eventId).toBe('$main');
  expect(room.hasUserReadEvent(AVERY, '$reply')).toBe(true);
  expect(getEventReadersById(room, '$reply', ME)).toEqual([AVERY]);
  expect(getEventReadersById(room, '$main', ME)).toEqual([AVERY]);

  // A later local echo cannot advance the real unthreaded receipt.
  room.addLocalEchoReceipt(AVERY, next, ReceiptType.Read, true);
  expect(room.hasUserReadEvent(AVERY, '$next')).toBe(true);
  expect(getEventReadersById(room, '$next', ME)).toEqual([]);
  expect(getEventReadersById(room, '$reply', ME)).toEqual([AVERY]);

  // Now a newer unthreaded receipt names a reply before the main message.
  room.addReceipt(
    new MatrixEvent({
      type: 'm.receipt',
      content: { $next: { 'm.read': { [AVERY]: { ts: 5 } } } },
    })
  );
  expect(room.getReadReceiptForUserId(AVERY, true)?.eventId).toBe('$next');
  expect(getEventReadersById(room, '$next', ME)).toEqual([AVERY]);
  expect(getEventReadersById(room, '$main', ME)).toEqual([AVERY]);
});

it('lists nobody for an unknown event or one without an ID', () => {
  const room = makeRoom();
  expect(getEventReadersById(room, '$missing', ME)).toEqual([]);
  expect(getJoinedEventReaders(room, new MatrixEvent({}), ME)).toEqual([]);
});
