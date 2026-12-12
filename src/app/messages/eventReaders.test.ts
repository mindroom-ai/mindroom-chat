import { MatrixEvent, ReceiptType } from 'matrix-js-sdk';
import { synthesizeReceipt } from 'matrix-js-sdk/lib/models/read-receipt';
import { expect, it } from 'vitest';
import { getEventReadersById, getJoinedEventReaders } from './eventReaders.ts';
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

it('counts receipts at or past a reply in its own thread and unthreaded receipts', async () => {
  const room = makeRoom();
  const root = message('$root', 1);
  const otherRoot = message('$other', 2);
  const before = message('$before', 3, '$root');
  const target = message('$reply', 4, '$root');
  const later = message('$later', 5, '$root');
  const elsewhere = message('$elsewhere', 6, '$other');
  await room.addLiveEvents([root, otherRoot], { addToState: false });
  room.createThread('$root', root, [before, target, later], false);
  room.createThread('$other', otherRoot, [elsewhere], false);
  room.addReceipt(synthesizeReceipt(OTHER, elsewhere, ReceiptType.Read));
  room.addReceipt(synthesizeReceipt(SAM, before, ReceiptType.Read));
  room.addReceipt(synthesizeReceipt(AVERY, target, ReceiptType.Read));
  expect(getEventReadersById(room, '$reply', ME)).toEqual([AVERY]);

  room.addReceipt(synthesizeReceipt(AVERY, later, ReceiptType.Read));
  expect(getEventReadersById(room, '$reply', ME)).toEqual([AVERY]);

  room.addReceipt(synthesizeReceipt(OTHER, elsewhere, ReceiptType.Read, true));
  expect(getEventReadersById(room, '$reply', ME)).toEqual([AVERY, OTHER]);
});

it('lists nobody for an unknown event or one without an ID', () => {
  const room = makeRoom();
  expect(getEventReadersById(room, '$missing', ME)).toEqual([]);
  expect(getJoinedEventReaders(room, new MatrixEvent({}), ME)).toEqual([]);
});
