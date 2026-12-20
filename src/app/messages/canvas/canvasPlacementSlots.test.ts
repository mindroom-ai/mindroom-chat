// @vitest-environment jsdom
import { expect, it } from 'vitest';
import { createCanvasPlacementSlots, type CanvasSlot } from './canvasPlacementSlots';

const ID = '$canvas';
const slot = (kind: CanvasSlot['kind']): CanvasSlot => ({
  kind,
  node: document.createElement('div'),
});
const mounted = () => false;

it('honors an in-use standalone destination and leaves other answer destinations as links', () => {
  const slots = createCanvasPlacementSlots();
  const notice = slot('notice');
  const firstAnswer = slot('answer');
  const secondAnswer = slot('answer');
  slots.register(ID, notice, mounted);
  slots.protect(ID, () => false);
  slots.register(ID, firstAnswer, mounted);
  slots.register(ID, secondAnswer, mounted);
  expect(slots.locationOf(ID)).toBe(notice);
  expect(slots.getPlacedCanvases().has(ID)).toBe(false);
});

it('lets an untouched notice yield and returns to it when the chosen answer is removed', () => {
  const slots = createCanvasPlacementSlots();
  const notice = slot('notice');
  const answer = slot('answer');
  const removeNotice = slots.register(ID, notice, mounted);
  const removeAnswer = slots.register(ID, answer, mounted);
  removeNotice();
  expect(slots.locationOf(ID)).toBe(answer);
  expect(slots.getPlacedCanvases().has(ID)).toBe(true);

  removeAnswer();
  expect(slots.locationOf(ID)).toBe('returning');
  expect(slots.getPlacedCanvases().has(ID)).toBe(false);
  slots.register(ID, notice, mounted);
  expect(slots.locationOf(ID)).toBe(notice);
});

it('keeps geometry but not a destination after virtual eviction, until the reply is reconciled', () => {
  const slots = createCanvasPlacementSlots();
  const answer = slot('answer');
  const remove = slots.register(ID, answer, () => true);
  slots.reportTitle(ID, answer, 'Displayed title', true);
  expect(slots.getPlacedCanvases().get(ID)).toEqual(['Displayed title', true]);
  remove();
  slots.reportTitle(ID, answer, 'An obsolete destination', true);
  expect(slots.locationOf(ID)).toBe('offscreen');
  expect(slots.getPlacedCanvases().has(ID)).toBe(true);
  expect(slots.getPlacedCanvases().get(ID)).toBeUndefined();
  slots.reconcile([ID]);
  expect(slots.locationOf(ID)).toBeUndefined();
  expect(slots.getPlacedCanvases().has(ID)).toBe(false);
});
