import { expect, type Locator } from '@playwright/test';

/** Where the row's icon and name start, from the reading direction's own side of the page. */
const starts = (row: Locator, icon: string) =>
  row.evaluate((element, iconSelector) => {
    const rtl = document.documentElement.dir === 'rtl';
    return [iconSelector, '[data-own-direction]'].map((selector) => {
      const { left, right } = element.querySelector(selector)!.getBoundingClientRect();
      return rtl ? window.innerWidth - right : left;
    }) as [number, number];
  }, icon);

/** A space's heading and the rooms in it share one icon column and one name column. */
export const expectAlignedWithSpace = async (room: Locator, space: Locator) => {
  const [roomIcon, roomName] = await starts(room, ':scope > * > :first-child');
  const [spaceIcon, spaceName] = await starts(space, ':scope > :first-child');
  expect(roomIcon, 'room icon').toBeCloseTo(spaceIcon, 0);
  expect(roomName, 'room name').toBeCloseTo(spaceName, 0);
};
