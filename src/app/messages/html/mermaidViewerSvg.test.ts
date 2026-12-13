// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { buildMermaidViewerSrc } from './mermaidViewerSvg';

const decodeSvg = (src: string | undefined) => {
  expect(src).toMatch(/^data:image\/svg\+xml;base64,/);
  const bytes = Uint8Array.from(atob(src!.split(',')[1]!), (char) => char.charCodeAt(0));
  return new DOMParser()
    .parseFromString(new TextDecoder().decode(bytes), 'image/svg+xml')
    .querySelector('svg')!;
};

describe('buildMermaidViewerSrc', () => {
  it('uses the fractional viewBox size, preserving its origin and the inline diagram', () => {
    const inline = document.createElement('div');
    inline.innerHTML = `<svg width="100%" viewBox="-5.25 -10 2400.5 119.75"
      style="max-width: 2400px; height: 100%; max-height: 20px; width: 100%" />`;
    const original = inline.innerHTML;
    const root = decodeSvg(buildMermaidViewerSrc(original, undefined, { width: 300, height: 15 }));
    expect(root.namespaceURI).toBe('http://www.w3.org/2000/svg');
    expect(root.getAttribute('viewBox')).toBe('-5.25 -10 2400.5 119.75');
    expect(root.getAttribute('width')).toBe('2400.5');
    expect(root.getAttribute('height')).toBe('119.75');
    expect(root.hasAttribute('style')).toBe(false);
    expect(inline.innerHTML).toBe(original);
  });

  it.each(['width="240.5px"', 'width="100%" style="max-width: 240.5px;"'])(
    'synthesizes a viewBox from %s and numeric height, keeping Unicode and color',
    (width) => {
      const svg = `<svg ${width} height="50"><text>開始 → 終了 🚀</text></svg>`;
      const root = decodeSvg(buildMermaidViewerSrc(svg, '#eee', { width: 120, height: 25 }));
      expect(root.getAttribute('viewBox')).toBe('0 0 240.5 50');
      expect(root.querySelector('text')?.namespaceURI).toBe('http://www.w3.org/2000/svg');
      expect(root.textContent).toBe('開始 → 終了 🚀');
      expect(root.style.color).toBe('rgb(238, 238, 238)');
    }
  );

  it.each(['<svg>', '<div/>', '<svg width="50%" height="10"/>', '<svg viewBox="0 0 10 0"/>'])(
    'rejects unusable markup: %s',
    (svg) => expect(buildMermaidViewerSrc(svg)).toBeUndefined()
  );
});
