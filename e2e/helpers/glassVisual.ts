import { expect, type Locator, type Page } from '@playwright/test';
import { expectScrollbarBounds } from './insetScrollbar';

export type Rgba = [number, number, number, number];

const composite = (foreground: Rgba, background: Rgba): Rgba => {
  const alpha = foreground[3] + background[3] * (1 - foreground[3]);
  if (alpha === 0) return [0, 0, 0, 0];
  return [
    (foreground[0] * foreground[3] + background[0] * background[3] * (1 - foreground[3])) / alpha,
    (foreground[1] * foreground[3] + background[1] * background[3] * (1 - foreground[3])) / alpha,
    (foreground[2] * foreground[3] + background[2] * background[3] * (1 - foreground[3])) / alpha,
    alpha,
  ];
};

const luminance = ([red, green, blue]: Rgba) => {
  const linear = [red, green, blue].map((channel) => {
    const value = channel / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * linear[0]! + 0.7152 * linear[1]! + 0.0722 * linear[2]!;
};

export const contrastRatio = (foreground: Rgba, background: Rgba) => {
  const foregroundLuminance = luminance(composite(foreground, background));
  const backgroundLuminance = luminance(background);
  return (
    (Math.max(foregroundLuminance, backgroundLuminance) + 0.05) /
    (Math.min(foregroundLuminance, backgroundLuminance) + 0.05)
  );
};

export const pixelDifference = (first: Rgba, second: Rgba) =>
  first
    .slice(0, 3)
    .reduce((total, channel, index) => total + Math.abs(channel - second[index]!), 0);

// Points are document CSS coordinates even when sampling device pixels.
export const sampleScreenshot = async (
  page: Page,
  points: Array<{ x: number; y: number }>,
  scale: 'css' | 'device' = 'css'
): Promise<Rgba[]> => {
  const screenshot = await page.screenshot({ fullPage: true, scale });
  return page.evaluate(
    async ({ source, samplePoints, devicePixels }) => {
      const image = new Image();
      image.src = source;
      await image.decode();
      const canvas = document.createElement('canvas');
      canvas.width = image.naturalWidth;
      canvas.height = image.naturalHeight;
      const context = canvas.getContext('2d', { willReadFrequently: true });
      if (!context) throw new Error('Canvas context unavailable');
      context.drawImage(image, 0, 0);
      const factor = devicePixels ? window.devicePixelRatio : 1;
      return samplePoints.map(({ x, y }) => {
        const pixel = context.getImageData(
          Math.min(canvas.width - 1, Math.max(0, Math.floor(x * factor))),
          Math.min(canvas.height - 1, Math.max(0, Math.floor(y * factor))),
          1,
          1
        ).data;
        return [pixel[0], pixel[1], pixel[2], pixel[3]! / 255] as Rgba;
      });
    },
    {
      source: `data:image/png;base64,${screenshot.toString('base64')}`,
      samplePoints: points,
      devicePixels: scale === 'device',
    }
  );
};

// Observe the rendered rim: top/bottom catch the light and both sides recede.
// A diagonal highlight, missing rim, or uniform outline must fail this check.
export const expectVerticalGlassRim = async (page: Page, surface: Locator) => {
  const box = (await surface.boundingBox())!;
  // boundingBox is viewport-relative; full-page screenshots use document coordinates.
  const scroll = await page.evaluate(() => ({ x: window.scrollX, y: window.scrollY }));
  box.x += scroll.x;
  box.y += scroll.y;
  const points = [
    // Sum adjacent pixels to account for fractional one-pixel rim coverage.
    { x: box.x + box.width / 2, y: Math.floor(box.y) },
    { x: box.x + box.width / 2, y: Math.floor(box.y) + 1 },
    { x: box.x + box.width / 2, y: Math.ceil(box.y + box.height) - 2 },
    { x: box.x + box.width / 2, y: Math.ceil(box.y + box.height) - 1 },
    { x: Math.floor(box.x), y: box.y + box.height / 2 },
    { x: Math.floor(box.x) + 1, y: box.y + box.height / 2 },
    { x: Math.ceil(box.x + box.width) - 2, y: box.y + box.height / 2 },
    { x: Math.ceil(box.x + box.width) - 1, y: box.y + box.height / 2 },
    { x: box.x + box.width / 2, y: box.y + box.height - 6 },
  ];
  const painted = await sampleScreenshot(page, points);
  await surface.evaluate((element) => element.setAttribute('data-glass-rim-probe', ''));
  const hideRim = await page.addStyleTag({
    content: '[data-glass-rim-probe]::before { display: none !important; }',
  });
  let plain: Rgba[];
  try {
    plain = await sampleScreenshot(page, points);
  } finally {
    await hideRim.evaluate((element) => (element as HTMLStyleElement).remove());
    await surface.evaluate((element) => element.removeAttribute('data-glass-rim-probe'));
  }
  const brightness = (pixel: Rgba) => (pixel[0] + pixel[1] + pixel[2]) / 3;
  // Compare only the rim's added light, independent of underlying fills.
  const contribution = (a: number, b: number) =>
    brightness(painted[a]!) -
    brightness(plain[a]!) +
    brightness(painted[b]!) -
    brightness(plain[b]!);
  // WebKit can clip away part of a fractional outer edge; use the more
  // completely painted side as the reference, in either light or dark themes.
  const left = contribution(4, 5);
  const right = contribution(6, 7);
  const side = Math.abs(left) >= Math.abs(right) ? left : right;
  expect.soft(contribution(0, 1) - side, `${surface}: top catches the light`).toBeGreaterThan(6);
  expect
    .soft(contribution(2, 3) - side, `${surface}: bottom reflects the light`)
    .toBeGreaterThan(2);
  expect.soft(painted[8], `${surface}: rim leaves the interior clear`).toEqual(plain[8]);
};

// Runs in the page: keep the color parser inside this callback for Playwright serialization.
function readNavHeader(element: Element, matchRail: boolean) {
  const fill = (node: Element) => {
    const background = getComputedStyle(node).backgroundColor;
    if (background === 'transparent') return { rgb: [0, 0, 0], alpha: 0 };
    const match = /^(?:(rgba?)\(|color\(srgb )(.+)\)$/.exec(background);
    const values =
      match?.[2]
        ?.trim()
        .split(/[\s,/]+/)
        .map(Number) ?? [];
    if (values.length < 3 || values.length > 4 || !values.every(Number.isFinite)) {
      throw new Error(`Unexpected background color: ${background}`);
    }
    const scale = match?.[1] ? 1 : 255;
    return {
      rgb: values.slice(0, 3).map((value) => Math.round(value * scale)),
      alpha: values[3] ?? 1,
    };
  };
  const viewport = element.closest('[data-y-scrollbar-width]')!;
  const css = getComputedStyle(element);
  const rect = element.getBoundingClientRect();
  const viewportRect = viewport.getBoundingClientRect();
  // PageNav is transparent; find the nearest painted ancestor starting at the column itself.
  let panel = matchRail ? element.closest('nav') : element.parentElement;
  while (panel && fill(panel).alpha === 0) panel = panel.parentElement;

  return {
    offset: rect.top - viewportRect.top,
    edges: [rect.left - viewportRect.left, viewportRect.right - rect.right],
    border: [css.borderTopWidth, css.borderRightWidth, css.borderBottomWidth, css.borderLeftWidth],
    shadow: css.boxShadow,
    highlight: css.backgroundImage,
    filter: css.backdropFilter,
    scrolled: viewport.scrollTop > 0,
    titleTint: fill(element),
    panelFill: panel ? fill(panel) : null,
    railFill: matchRail ? fill(document.querySelector('nav[aria-label="Main"]')!) : null,
    controlsTint: matchRail ? fill(element.nextElementSibling!) : null,
    controlsFilter: matchRail ? getComputedStyle(element.nextElementSibling!).backdropFilter : null,
  };
}

export async function expectRoomListToMatchRail(header: Locator, opaqueAtRest = false) {
  await expect(header).toBeVisible();
  const { panelFill, railFill, titleTint, controlsTint, controlsFilter } = await header.evaluate(
    readNavHeader,
    true
  );
  expect(railFill?.alpha).toBe(1);
  expect(panelFill, 'Room list background').toEqual(railFill);
  if (opaqueAtRest) {
    // Inset from the edges but outside the title, buttons and controls.
    const points = await header.evaluate((element) => {
      const rail = document.querySelector('nav[aria-label="Main"]')!.getBoundingClientRect();
      const title = element.getBoundingClientRect();
      const controls = element.nextElementSibling!.getBoundingClientRect();
      return [
        { x: rail.left + 4, y: title.top + title.height / 2 },
        { x: title.right - 5, y: title.top + title.height / 2 },
        { x: controls.right - 5, y: controls.top + controls.height / 2 },
      ];
    });
    const [rail, title, controls] = await sampleScreenshot(header.page(), points);
    expect([title, controls], 'Rendered title and controls match the rail').toEqual([rail, rail]);
    expect(controlsFilter, 'Controls backdrop at rest').toBe('none');
  } else {
    expect(controlsFilter).toContain('blur(');
    expect(controlsFilter).not.toContain('url(');
  }
  for (const [label, tint] of [
    ['Title glass', titleTint],
    ['Controls glass', controlsTint!],
  ] as const) {
    expect(tint.rgb, label).toEqual(railFill?.rgb);
    if (opaqueAtRest) expect(tint.alpha, label).toBe(1);
    else {
      expect(tint.alpha, label).toBeGreaterThanOrEqual(0.9);
      expect(tint.alpha, label).toBeLessThan(1);
    }
  }
}

// Catch a header outside its scrolling viewport, a strip of the list showing beside
// it, a mismatched material, or raised edges reappearing between navigation sections.
export async function expectFloatingNavHeader(
  header: Locator,
  { inheritsPanelTint = false, opaqueAtRest = false, solidOnScroll = false } = {}
) {
  await expect(header).toBeVisible();
  const scroll = header.locator('xpath=ancestor::*[@data-y-scrollbar-width][1]');
  await expect(scroll).toHaveCount(1);
  const geometry = () => header.evaluate(readNavHeader, false);
  await expect.poll(async () => (await geometry()).offset).toBeCloseTo(0, 0);
  // A nested title's tint follows the scroll event, which comes after a scroll.
  if (inheritsPanelTint || solidOnScroll) {
    await expect
      .poll(async () => {
        const {
          scrolled,
          titleTint: { alpha },
        } = await geometry();
        if (!scrolled) return alpha === 0;
        return solidOnScroll ? alpha === 1 : alpha >= 0.9;
      })
      .toBe(true);
  }
  // After a programmatic scroll, the geometry can settle before the scroll event restores blur.
  if (!opaqueAtRest)
    await expect(header).toHaveCSS('backdrop-filter', solidOnScroll ? 'none' : /blur\(/);
  const material = await geometry();
  material.edges.forEach((edge) => expect(Math.abs(edge)).toBeLessThan(0.5));
  expect(material.border).toEqual(['0px', '0px', '0px', '0px']);
  expect(material.shadow).toBe('none');
  expect(material.highlight).toBe('none');
  if (opaqueAtRest) {
    expect(material.scrolled).toBe(false);
    expect(material.filter).toBe('none');
  }
  expect(material.filter).not.toContain('url(');
  // Content scrolling beneath a title takes the dense tint (94%, 90% in dark themes) under it. A
  // title inside a panel has the panel's color, and no tint of its own until its list scrolls.
  const { titleTint, panelFill } = material;
  if (solidOnScroll) expect(titleTint.alpha).toBe(material.scrolled ? 1 : 0);
  else if (opaqueAtRest) expect(titleTint.alpha).toBe(1);
  else if (!inheritsPanelTint) expect(titleTint.alpha).toBeGreaterThanOrEqual(0.9);
  else if (!material.scrolled) expect(titleTint.alpha).toBe(0);
  else {
    expect(titleTint.alpha).toBeGreaterThanOrEqual(0.9);
    expect(titleTint.rgb).toEqual(panelFill?.rgb);
  }
  if (!opaqueAtRest && !solidOnScroll) expect(titleTint.alpha).toBeLessThan(1);
  const scrollbar = scroll.getByRole('scrollbar', { includeHidden: true });
  await expect(scrollbar).toHaveCount(1);
  expect(await scroll.evaluate((el) => getComputedStyle(el).scrollbarWidth)).toBe('none');
  if (await scroll.evaluate((el) => el.scrollHeight > el.clientHeight)) {
    await expectScrollbarBounds(scroll, header);
  } else {
    await expect(scrollbar).toBeHidden();
  }
  return scroll;
}
