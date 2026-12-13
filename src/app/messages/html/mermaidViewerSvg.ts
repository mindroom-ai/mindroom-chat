import { encodeBase64 } from '../../matrix/matrixHttpEncoding';

const SVG_NS = 'http://www.w3.org/2000/svg';
const XMLNS_NS = 'http://www.w3.org/2000/xmlns/';
const NUMBER = String.raw`[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?`;
const VIEW_BOX_NUMBER = new RegExp(`^${NUMBER}$`, 'i');
const PIXEL_SIZE = new RegExp(`^(${NUMBER})(?:px)?$`, 'i');

const positive = (value: number | undefined): value is number =>
  value !== undefined && Number.isFinite(value) && value > 0;

const pixelSize = (value: string | null): number | undefined => {
  const size = Number(PIXEL_SIZE.exec(value?.trim() ?? '')?.[1]);
  return positive(size) ? size : undefined;
};

const viewBoxSize = (value: string | null) => {
  const parts = value?.trim().split(/\s*,\s*|\s+/);
  if (parts?.length !== 4 || !parts.every((part) => VIEW_BOX_NUMBER.test(part))) return undefined;
  const dimensions = parts.map(Number);
  const [, , width, height] = dimensions;
  return dimensions.every(Number.isFinite) && positive(width) && positive(height)
    ? { width, height }
    : undefined;
};

/** Builds a standalone image from the already-sanitized SVG, without changing the inline diagram. */
export function buildMermaidViewerSrc(
  sanitizedSvg: string,
  textColor?: string,
  viewport?: { width: number; height: number }
): string | undefined {
  const parsed = new DOMParser().parseFromString(sanitizedSvg, 'image/svg+xml');
  const root: Element = parsed.documentElement;
  if (!root || root.tagName.toLowerCase() !== 'svg' || parsed.querySelector('parsererror')) {
    return undefined;
  }

  // Adding xmlns alone would not give a namespace-less XML element SVG behavior or a style API.
  const svg = root instanceof SVGSVGElement ? root : parsed.createElementNS(SVG_NS, 'svg');
  if (svg !== root) {
    for (const attr of root.attributes) {
      if (attr.name !== 'xmlns') svg.setAttributeNS(attr.namespaceURI, attr.name, attr.value);
    }
    svg.innerHTML = root.innerHTML;
  }
  svg.setAttributeNS(XMLNS_NS, 'xmlns', SVG_NS);

  const size = viewBoxSize(svg.getAttribute('viewBox'));
  let width = size?.width ?? pixelSize(svg.getAttribute('width')) ?? pixelSize(svg.style.maxWidth);
  let height = size?.height ?? pixelSize(svg.getAttribute('height'));
  if ((width === undefined || height === undefined) && viewport) {
    // Use both viewport dimensions to preserve inline coordinates (e.g. Mermaid `info`).
    ({ width, height } = viewport);
  }
  if (!positive(width) || !positive(height)) return undefined;
  if (!size) svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
  svg.setAttribute('width', String(width));
  svg.setAttribute('height', String(height));

  for (const property of ['width', 'height', 'max-width', 'max-height']) {
    svg.style.removeProperty(property);
  }
  if (textColor && !svg.style.color) svg.style.color = textColor;
  if (svg.style.length === 0) svg.removeAttribute('style');

  const xml = new XMLSerializer().serializeToString(svg);
  return `data:image/svg+xml;base64,${encodeBase64(new TextEncoder().encode(xml))}`;
}
