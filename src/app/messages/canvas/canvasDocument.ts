import { openableHref } from '../../lib/externalUrl';
import type { CanvasMediaUsage } from '../../diagnostics/mediaMemory';
import { CANVAS_LIBRARY_NAMES, canvasLibraries } from './canvasLibraries';
import { canvasThemeCss, FALLBACK_CANVAS_THEMES, type CanvasTheme } from './canvasTheme';
import { MAX_HTML_PREVIEW_BYTES } from '../content/fileTextPreview';

export { canvasFrameWindow } from '../../diagnostics/mediaMemory';

export const CANVAS_SUBMIT_MESSAGE = 'mindroom.canvas.submit';
export const CANVAS_LINK_MESSAGE = 'mindroom.canvas.link';
export const CANVAS_ESCAPE_MESSAGE = 'mindroom.canvas.escaped';
export const HTML_ATTACHMENT_READY_MESSAGE = 'mindroom.htmlAttachment.ready';
export const HTML_ATTACHMENT_CLOSE_MESSAGE = 'mindroom.htmlAttachment.close';
export const CANVAS_ERROR_MESSAGE = 'mindroom.canvas.error';
export const CANVAS_STATE_MESSAGE = 'mindroom.canvas.state';
export const CANVAS_SIZE_MESSAGE = 'mindroom.canvas.size';
export const CANVAS_MEDIA_MESSAGE = 'mindroom.canvas.media';

const ABSOLUTE_HTTP_LINK = /^https?:\/\//i;

/** Read a link intent only after the host has checked its wrapper source and origin. */
export const readCanvasLinkRequest = (message: unknown): string | undefined => {
  if (!message || typeof message !== 'object') return undefined;
  const { version, userGesture, href } = message as Record<string, unknown>;
  if (
    version !== 1 ||
    userGesture !== true ||
    typeof href !== 'string' ||
    !ABSOLUTE_HTTP_LINK.test(href.trim())
  ) {
    return undefined;
  }
  return openableHref(href);
};

/** Only the opaque page inside this host may resize its frame. */
export const readCanvasSize = (
  event: MessageEvent,
  frame: Window | null | undefined
): number | undefined => {
  if (!frame || event.source !== frame || event.origin !== 'null') return undefined;
  const data: unknown = event.data;
  if (
    !data ||
    typeof data !== 'object' ||
    !('type' in data) ||
    data.type !== CANVAS_SIZE_MESSAGE ||
    !('version' in data) ||
    data.version !== 1 ||
    !('height' in data) ||
    typeof data.height !== 'number' ||
    !Number.isFinite(data.height) ||
    data.height <= 0
  )
    return undefined;
  return data.height;
};

const isMediaCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0;

/** Accept canvas totals only from the host's own opaque inner frame. */
export const readCanvasMedia = (
  event: MessageEvent,
  frame: Window | null
): CanvasMediaUsage | null => {
  if (!frame || event.source !== frame || event.origin !== 'null') return null;
  const data: unknown = event.data;
  if (
    !data ||
    typeof data !== 'object' ||
    !('type' in data) ||
    data.type !== CANVAS_MEDIA_MESSAGE ||
    !('version' in data) ||
    data.version !== 1 ||
    !('canvases' in data) ||
    !isMediaCount(data.canvases) ||
    !('canvasPixels' in data) ||
    !isMediaCount(data.canvasPixels)
  )
    return null;
  return {
    canvases: Math.min(Number.MAX_SAFE_INTEGER, Math.floor(data.canvases)),
    canvasPixels: Math.min(Number.MAX_SAFE_INTEGER, Math.floor(data.canvasPixels)),
  };
};

export const clampInlineCanvasHeight = (height: number): number =>
  Math.min(20000, Math.max(80, Math.ceil(height)));

/**
 * The most a page shown as a website preview (`raw` or `width`) may take, for a page laid out this
 * many pixels wide: a 16:10 browser window, at least an iPhone SE's 568 and at most a 1080 desktop.
 */
export const inlineCanvasWindowHeight = (width: number): number =>
  Math.min(1080, Math.max(568, Math.round((width * 10) / 16)));

/** The JSON a page may save as its state, in characters. */
export const CANVAS_STATE_MAX_LENGTH = 256 * 1024;

/**
 * What a canvas keeps on this device, as JSON text: the state its pages save with
 * `mindroom.saveState`, and the values of its form controls, which Chat keeps itself.
 */
export type CanvasSaved = { json?: string; inputs?: string };

/** A control value longer than this, in characters of JSON, is not kept; pages can save it with `saveState`. */
export const CANVAS_INPUT_MAX_LENGTH = CANVAS_STATE_MAX_LENGTH / 8;

/** The canvas frame gets an opaque origin: no Chat storage, cookies, DOM, popups, or top navigation. */
export const CANVAS_SANDBOX = 'allow-scripts allow-forms';

/**
 * The panel's frame holds only a wrapper document around the canvas frame. The embedder's
 * `frame-src` decides where a frame may navigate, and Chat's own policy must allow its origin
 * (for calls) and reCAPTCHA; the wrapper's `frame-src 'none'` instead stops every navigation
 * of the canvas frame before a request leaves. The wrapper runs only its own script. A nested
 * frame keeps every restriction of its parent, so the wrapper allows forms for the canvas's forms.
 */
export const CANVAS_WRAPPER_SANDBOX = 'allow-scripts allow-forms';

/** Any npm package at a version; the only outside source a deployment can let canvases load libraries from. */
export const CANVAS_LIBRARY_SOURCE = 'https://cdn.jsdelivr.net/npm/';

/**
 * Agent HTML may run inline code but cannot connect anywhere or load external images. With
 * libraries on, it may also load scripts, styles, and fonts from the library source; the CDN then
 * sees which files a viewer loads, and a page can put data in those addresses, so deployments opt in.
 * With remote assets on, it may load scripts, styles, fonts, images, and media from any https:
 * address, for previews that use a site's real assets; the same exposure, to any host, so that is
 * a separate opt-in. Connections, frames, workers, and form submissions stay blocked either way.
 * A page that names libraries Chat serves itself may load scripts and styles from their directory
 * (`pinned`, their exact addresses by type), which involves no third party.
 */
export const canvasPolicy = (
  libraries: boolean,
  remote = false,
  pinned: { scripts: readonly string[]; styles: readonly string[] } = { scripts: [], styles: [] }
): string => {
  const https = remote ? ' https:' : '';
  const source = `${libraries ? ` ${CANVAS_LIBRARY_SOURCE}` : ''}${https}`;
  const own = (urls: readonly string[]) => urls.map((url) => ` ${url}`).join('');
  return [
    "default-src 'none'",
    `script-src 'unsafe-inline'${own(pinned.scripts)}${source}`,
    `style-src 'unsafe-inline'${own(pinned.styles)}${source}`,
    `img-src data: blob:${https}`,
    `font-src data:${source}`,
    `media-src data: blob:${https}`,
    "connect-src 'none'",
    "form-action 'none'",
    "frame-src 'none'",
    "worker-src 'none'",
    "base-uri 'none'",
  ].join('; ');
};

export const CANVAS_CSP = canvasPolicy(false);

export type CanvasColorScheme = 'light' | 'dark';

/** Explicit denials for powerful features; this does not cover WebRTC, which has no policy. */
export const CANVAS_PERMISSIONS = [
  'camera',
  'microphone',
  'geolocation',
  'display-capture',
  'clipboard-read',
  'clipboard-write',
  'payment',
  'usb',
  'serial',
  'hid',
  'bluetooth',
  'fullscreen',
]
  .map((feature) => `${feature} 'none'`)
  .join('; ');

// A JSON string is a valid script literal once "<" cannot close the script element.
const scriptLiteral = (value: string): string => JSON.stringify(value).replace(/</g, '\\u003c');

// Parsing the saved JSON, rather than writing it out as code, restores exactly the value saved
// (an object literal treats a "__proto__" key differently).
const stateLiteral = (state: string | undefined): string =>
  state === undefined ? 'undefined' : `JSON.parse(${scriptLiteral(state)})`;

// Controls with an id or name keep their values, shared by every version of the canvas and matched
// by that key; a radio group keeps its checked value under its name. Once a page's scripts and
// DOMContentLoaded handlers have run, the bridge sets the kept values, fires input and change so the
// page redraws, and from then on keeps each value that changes, merged into those kept before.
// Only changed values are kept, so a control the user never touched cannot replace a value kept
// in another version, and nothing is kept before the restore, so a page's own startup events cannot.
// A control that appears later gets its kept value when the bridge first sees it.
const inputsScript = (inputs: string | undefined): string => `
  const inputs = Object.assign(Object.create(null), ${stateLiteral(inputs)});
  const unsaved = ['password', 'file', 'hidden', 'submit', 'button', 'reset', 'image'];
  // A field that was a password once is never kept, even after the page reveals it.
  const secret = new WeakSet();
  const revealed = (records) => records.forEach((record) => {
    if ((record.oldValue || '').toLowerCase() === 'password') secret.add(record.target);
  });
  const types = new MutationObserver(revealed);
  types.observe(document, { subtree: true, attributeFilter: ['type'], attributeOldValue: true });
  const declines = (control) => unsaved.includes(control.type) || secret.has(control)
    || (control.getAttribute('autocomplete') || (control.form && control.form.getAttribute('autocomplete')) || '')
      .toLowerCase().split(/\\s+/).some((token) => token === 'off' || token.endsWith('password'));
  const controls = () => {
    // Records still queued, so a field revealed in this same task counts too.
    revealed(types.takeRecords());
    const groups = new Set();
    return [...document.querySelectorAll('input, select, textarea')].flatMap((control) => {
      if (declines(control)) return [];
      if (control.type === 'radio') {
        if (!control.name || groups.has(control.name)) return [];
        groups.add(control.name);
        return group(control).some(declines) ? [] : [{ key: control.name, control }];
      }
      const key = control.id ? '#' + control.id : control.name && (control.type === 'checkbox' ? control.name + '=' + control.value : control.name);
      return key ? [{ key, control }] : [];
    });
  };
  const group = (radio) => [...document.getElementsByName(radio.name)].filter((item) => item.type === 'radio');
  const valueOf = ({ control }) => control.type === 'radio' ? (group(control).find((item) => item.checked) || {}).value
    : control.type === 'checkbox' ? control.checked
    : control.type === 'select-multiple' ? [...control.selectedOptions].map((option) => option.value)
    : control.value;
  // The native setter, so a framework that tracks the value (React) sees the change.
  const assign = (control, property, value) =>
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(control), property).set.call(control, value);
  let seen;
  let restoring = false;
  const restore = (keys) => {
    restoring = true;
    let live = new Map(controls().map((entry) => [entry.key, entry]));
    keys.forEach((key) => {
      const value = inputs[key];
      if (value === undefined) return;
      let entry = live.get(key);
      // A page may replace its controls when one changes (a list rebuilt from its own state).
      if (entry && !entry.control.isConnected) {
        live = new Map(controls().map((item) => [item.key, item]));
        entry = live.get(key);
      }
      if (!entry || JSON.stringify(value) === JSON.stringify(valueOf(entry))) return;
      const { control } = entry;
      // One control at a time, set and then told, since a page may redraw the others when one changes.
      if (control.type === 'radio' || control.type === 'checkbox') {
        const target = control.type === 'radio' ? group(control).find((item) => item.value === value) : control;
        // A click is what frameworks (React) listen to for these, and a dispatched one also reaches a disabled control.
        if (target && (control.type === 'radio' || typeof value === 'boolean')) {
          target.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
        }
        return;
      }
      if (control.type === 'select-multiple') {
        [...control.options].forEach((option) => { option.selected = [].concat(value).includes(option.value); });
      } else if (control.type === 'select-one' && ![...control.options].some((option) => option.value === value)) {
        return;
      } else assign(control, 'value', String(value));
      control.dispatchEvent(new Event('input', { bubbles: true }));
      control.dispatchEvent(new Event('change', { bubbles: true }));
    });
    const restored = new Set(keys);
    controls().forEach((entry) => { if (restored.has(entry.key)) seen[entry.key] = JSON.stringify(valueOf(entry)); });
    restoring = false;
    // Controls the restore itself made the page draw (a field a kept checkbox reveals) get their values next.
    later(new Event('restored'));
  };
  const saveInputs = (events) => {
    if (!seen) return;
    // A control the page drew later, such as the next step of a form, gets its kept value first,
    // unless the user just changed it (events a page fires itself are not trusted).
    const targets = events.filter((event) => event.isTrusted).map((event) => event.target);
    const changedNow = ({ key, control }) =>
      targets.some((target) => target === control || (control.type === 'radio' && target.type === 'radio' && target.name === key));
    const late = controls().filter((entry) => !(entry.key in seen) && !changedNow(entry));
    if (late.length) restore(late.map((entry) => entry.key));
    let changed = false;
    controls().forEach((entry) => {
      // A control the restore just made the page draw is restored by the next batch, not kept as it is.
      if (!(entry.key in seen) && !changedNow(entry)) return;
      const text = JSON.stringify(valueOf(entry));
      if (seen[entry.key] === text) return;
      seen[entry.key] = text;
      changed = true;
      // A long text is left to saveState, so it cannot crowd out every other value.
      if (text === undefined || text.length > ${CANVAS_INPUT_MAX_LENGTH}) delete inputs[entry.key];
      else inputs[entry.key] = JSON.parse(text);
    });
    if (!changed) return;
    let json = JSON.stringify(inputs);
    // Past what Chat keeps, the longest values go first, so the others are still kept.
    while (json.length > ${CANVAS_STATE_MAX_LENGTH}) {
      const longest = Object.keys(inputs).reduce((a, b) => (JSON.stringify(inputs[a]).length >= JSON.stringify(inputs[b]).length ? a : b));
      delete inputs[longest];
      json = JSON.stringify(inputs);
    }
    parent.parent.postMessage({ type: '${CANVAS_STATE_MESSAGE}', version: 1, inputs: json, user: userActive() }, '*');
  };
  // Changes are kept a task later, once the page has handled them, so a restore cannot undo them;
  // buttons such as Reset change values without input events, so clicks count too.
  let queued;
  const later = (event) => {
    if (restoring) return;
    if (!queued) {
      queued = [];
      setTimeout(() => {
        const events = queued;
        queued = undefined;
        saveInputs(events);
      });
    }
    queued.push(event);
  };
  ['input', 'change', 'click'].forEach((type) => document.addEventListener(type, later, true));
  document.addEventListener('DOMContentLoaded', () => setTimeout(() => {
    seen = Object.create(null);
    restore(controls().map((entry) => entry.key));
  }));`;

/** Only inline pages report their height: their host fits the frame to it. */
const sizeScript = `
  let lastHeight;
  let sizeQueued = false;
  // The body's own extent: it follows the content down and up, and the frame's height never enters it,
  // so a page cannot grow by being given room. Inline pages make the body the containing block, so
  // absolutely positioned content counts too; raw pages keep the browser's defaults, so for them
  // content positioned against the viewport does not count.
  const reportSize = () => {
    sizeQueued = false;
    const body = document.body;
    if (!body) return;
    const box = body.getBoundingClientRect();
    const height = Math.ceil(Math.max(
      box.top + scrollY + Math.max(body.scrollHeight, box.height)
        + (parseFloat(getComputedStyle(body).marginBottom) || 0),
      document.documentElement.getBoundingClientRect().height
    ));
    if (height === lastHeight) return;
    lastHeight = height;
    parent.parent.postMessage({ type: '${CANVAS_SIZE_MESSAGE}', version: 1, height }, '*');
  };
  // Content outside the body's flow can change without resizing the body.
  const queueSize = () => {
    if (sizeQueued) return;
    sizeQueued = true;
    requestAnimationFrame(reportSize);
  };
  document.addEventListener('DOMContentLoaded', () => {
    new ResizeObserver(queueSize).observe(document.body);
    new MutationObserver(queueSize).observe(document.body, {
      subtree: true, childList: true, attributes: true, characterData: true,
    });
    reportSize();
  });
  // A transition, an animation or an image can change positioned content after the change that started it.
  ['transitionend', 'animationend', 'load'].forEach((type) => document.addEventListener(type, queueSize, true));
  addEventListener('load', reportSize);
`;

/** Canvas backing sizes are not visible across the sandbox boundary. */
const mediaScript = `
  let mediaQueued = false;
  let lastCanvases, lastCanvasPixels;
  const dimension = (value) => Math.max(0, Math.floor(Number(value) || 0));
  const queueMedia = () => {
    if (mediaQueued || typeof requestAnimationFrame !== 'function') return;
    mediaQueued = true;
    requestAnimationFrame(() => {
      mediaQueued = false;
      const list = document.querySelectorAll('canvas');
      const canvases = list.length;
      let canvasPixels = 0;
      list.forEach((canvas) => { canvasPixels += dimension(canvas.width) * dimension(canvas.height); });
      if (canvases === lastCanvases && canvasPixels === lastCanvasPixels) return;
      lastCanvases = canvases;
      lastCanvasPixels = canvasPixels;
      // Skip the wrapper, as size reports do, so Chat can verify the source is this canvas frame.
      parent.parent.postMessage({ type: '${CANVAS_MEDIA_MESSAGE}', version: 1, canvases, canvasPixels }, '*');
    });
  };
  document.addEventListener('DOMContentLoaded', () => {
    // Raw pages can replace their body. Keep observing the new canvases too.
    new MutationObserver(queueMedia).observe(document, {
      childList: true, subtree: true, attributes: true, attributeFilter: ['width', 'height'],
    });
    if (document.body && typeof ResizeObserver !== 'undefined') new ResizeObserver(queueMedia).observe(document.body);
    queueMedia();
  });
  addEventListener('load', queueMedia);
`;

/** Run before untrusted scripts. CSP cannot block WebRTC's STUN traffic. */
export const WEBRTC_LOCKDOWN_SCRIPT = `
  ['RTCPeerConnection', 'webkitRTCPeerConnection', 'RTCDataChannel', 'RTCIceCandidate'].forEach((name) => {
    try { delete window[name]; } catch {}
    try { Object.defineProperty(window, name, { value: undefined, configurable: false }); } catch {}
  });
`;

// The browser also dispatches click for Enter on an anchor.
const linkScript = `
  const httpHref = (link) => {
    if (link.isContentEditable || link.hasAttribute('download')) return;
    const href = link instanceof SVGAElement ? link.href.animVal : link.getAttribute('href');
    if (href && ${ABSOLUTE_HTTP_LINK}.test(href.trim())) return href;
  };
  const listenForLink = (event) => {
    if (!event.isTrusted || !event.cancelable || event.altKey ||
        event.button !== (event.type === 'click' ? 0 : 1)) return;
    const path = event.composedPath();
    const link = path.find((node) => node instanceof HTMLAnchorElement || node instanceof SVGAElement);
    if (!link) return;
    const listeners = new AbortController();
    const finish = (next) => {
      if (next !== event || (!next.cancelBubble && next.currentTarget !== window)) return;
      listeners.abort();
      if (event.defaultPrevented) return;
      const href = httpHref(link);
      if (!href) return;
      event.preventDefault();
      parent.postMessage({ type: '${CANVAS_LINK_MESSAGE}', version: 1, href }, '*');
    };
    // Finish after the page's handlers on window, or on the node that stopped propagation.
    for (const node of path) {
      node.addEventListener(event.type, finish, { signal: listeners.signal });
      if (node !== window) node.addEventListener(event.type, finish, { capture: true, signal: listeners.signal });
    }
    // A handler can stop all remaining listeners with stopImmediatePropagation().
    setTimeout(() => listeners.abort(), 0);
  };
  addEventListener('click', listenForLink, true);
  addEventListener('auxclick', listenForLink, true);
`;

// Runs before any agent script. Forms are captured here because the sandbox
// cannot submit them anywhere; everything else calls window.mindroom.submit,
// which only offers a snapshot to the host. The host decides whether to send it.
// Errors, failed loads, and loads the policy blocks are reported so the user can pass them on.
const bridgeScript = (
  colorScheme: CanvasColorScheme,
  lineOffset: number,
  saved: CanvasSaved,
  inline: boolean,
  unknownLibraries: string[],
  externalLinks: boolean
): string => `(() => {
  // Whether the user has clicked or typed in this page, which no script can fake; undefined where unknown.
  const userActive = () => navigator.userActivation ? navigator.userActivation.hasBeenActive : undefined;
${WEBRTC_LOCKDOWN_SCRIPT}${inline ? sizeScript : ''}${mediaScript}  const post = (data, options) => {
    const label = options && typeof options.label === 'string' ? options.label : undefined;
    // Submissions go through the host-owned wrapper frame, which attests user activation.
    parent.postMessage({ type: '${CANVAS_SUBMIT_MESSAGE}', version: 1, data, label }, '*');
  };
  const formValues = (form, submitter) => {
    let entries;
    try {
      entries = new FormData(form, submitter || undefined);
    } catch (error) {
      entries = new FormData(form);
    }
    const values = {};
    entries.forEach((value, key) => {
      const text = typeof value === 'string' ? value : value.name;
      values[key] = key in values ? [].concat(values[key], text) : text;
    });
    return values;
  };
  const report = (message) => {
    parent.parent.postMessage({ type: '${CANVAS_ERROR_MESSAGE}', version: 1, message: String(message) }, '*');
  };
  const blocked = new Set();
  addEventListener('error', (event) => {
    const target = event.target;
    // An SVG image's href is an object holding the address in baseVal.
    const href = target && typeof target.href === 'object' && target.href ? target.href.baseVal : target && target.href;
    const url = target && target !== window && (target.src || href);
    if (url) {
      // A load the policy blocked fails too; it is reported once, as blocked.
      setTimeout(() => {
        if (!blocked.has(url)) report('Could not load ' + url);
      });
      return;
    }
    // Lines count from the start of the agent's markup, after Chat's own.
    const inPage = !event.filename || event.filename === location.href;
    const where = !event.lineno ? '' : inPage
      ? ' (line ' + (event.lineno - ${lineOffset}) + ')'
      : ' (' + event.filename + ' line ' + event.lineno + ')';
    report((event.message || 'Script error') + where);
  }, true);
  addEventListener('unhandledrejection', (event) => {
    const reason = event.reason;
    report('Unhandled rejection: ' + (reason && reason.message ? reason.message : String(reason)));
  });
  document.addEventListener('securitypolicyviolation', (event) => {
    blocked.add(event.blockedURI);
    report('Blocked ' + (event.blockedURI || 'inline code') + ' (' + event.effectiveDirective + ')');
  });
${unknownLibraries
  .map(
    (name) =>
      `  report(${scriptLiteral(
        `Unknown library "${name}"; Chat serves ${CANVAS_LIBRARY_NAMES.join(', ')}`
      )});\n`
  )
  .join('')}  const saveState = (value) => {
    const json = JSON.stringify(value);
    if (json === undefined) throw new TypeError('mindroom.saveState needs a JSON value.');
    if (json.length > ${CANVAS_STATE_MAX_LENGTH}) {
      throw new RangeError('mindroom.saveState holds at most ${CANVAS_STATE_MAX_LENGTH} characters of JSON.');
    }
    parent.parent.postMessage({ type: '${CANVAS_STATE_MESSAGE}', version: 1, json, user: userActive() }, '*');
  };
  Object.defineProperty(window, 'mindroom', {
    value: Object.freeze({
      submit: (data, options) => post(data, options),
      colorScheme: ${JSON.stringify(colorScheme)},
      state: ${stateLiteral(saved.json)},
      saveState,
    }),
  });${inputsScript(saved.inputs)}${externalLinks ? linkScript : ''}
  document.addEventListener(
    'submit',
    (event) => {
      event.preventDefault();
      const form = event.target;
      if (!(form instanceof HTMLFormElement)) return;
      const submitter = event.submitter;
      const label = form.dataset.mindroomLabel || (submitter && submitter.textContent ? submitter.textContent.trim() : '');
      post(formValues(form, submitter), { label: label || undefined });
    },
    true
  );
})();`;

// Agent styles come later in the document and override these defaults.
const BASE_STYLE =
  'body{margin:0;padding:16px;background:var(--mr-bg);color:var(--mr-text);font:14px/1.5 var(--mr-font)}';

/**
 * How a page is shown: in the thread (`inline`), fitted to its height unless it is a website preview
 * (`raw`, or laid out at its own viewport `width`); exactly as written, with no theme variables, base
 * style, or color scheme from Chat (`raw`); with remote assets (`remote`); and with the libraries
 * Chat serves that its revision names (`pinned`, from `canvas.libraries`).
 */
export type CanvasDisplay = {
  inline?: boolean;
  /** Keep the inset for a read-only inline page without turning it into a preview. */
  readOnly?: boolean;
  raw?: boolean;
  width?: number;
  remote?: boolean;
  pinned?: readonly string[];
  /** Only the interactive host can ask to open an external link. */
  externalLinks?: boolean;
};

/** A frame with both schemes uses the browser's preferred one, whatever Chat's theme is. */
export const RAW_COLOR_SCHEME = 'light dark';

const pageStyle = (
  theme: CanvasTheme,
  inline: boolean,
  width: number | undefined,
  readOnly: boolean
): string => {
  const fitted = inline && !readOnly && width === undefined;
  // Contain margins without overriding native hiding or author display rules. A hidden body
  // has no box, so leave a positive height on the root for the existing size reporter.
  const flow = fitted
    ? '@layer{body:where(:not([hidden])){display:flow-root}html:where(:has(body[hidden])){min-height:1px}}'
    : '';
  return `<style>${canvasThemeCss(theme)}${
    inline
      ? BASE_STYLE.replace(
          'padding:16px;background:var(--mr-bg)',
          fitted
            ? 'padding:0;background:transparent;position:relative;min-height:1px'
            : 'padding:8px;background:transparent;position:relative'
        )
      : BASE_STYLE
  }${flow}</style>`;
};

const canvasDocumentHead = (policy: string): string =>
  '<!doctype html><html><head><meta charset="utf-8">' +
  `<meta http-equiv="Content-Security-Policy" content="${policy}">`;
const VIEWPORT_META = '<meta name="viewport" content="width=device-width, initial-scale=1">';

/** Wrap agent HTML in a document whose policy and bridge are fixed before the agent's markup. */
export const buildCanvasPage = (
  html: string,
  colorScheme: CanvasColorScheme,
  theme: CanvasTheme = FALLBACK_CANVAS_THEMES[colorScheme],
  libraries = false,
  saved: CanvasSaved = {},
  {
    inline = false,
    readOnly = false,
    raw = false,
    width,
    remote = false,
    pinned,
    externalLinks = false,
  }: CanvasDisplay = {}
): string => {
  const served = canvasLibraries(pinned);
  const head = (lineOffset: number) =>
    [
      canvasDocumentHead(canvasPolicy(libraries, remote, served)),
      raw ? '' : `<meta name="color-scheme" content="${colorScheme}">`,
      VIEWPORT_META,
      raw ? '' : pageStyle(theme, inline, width, readOnly),
      `<script>${bridgeScript(colorScheme, lineOffset, saved, inline, served.unknown, externalLinks)}</script>`,
      // After the bridge, so a library that fails to load is reported.
      served.tags,
      '</head><body>',
    ].join('');
  // The agent's markup starts on the line after this many line breaks; the number adds none.
  const lineOffset = head(0).split('\n').length - 1;
  return `${head(lineOffset)}${html}</body></html>`;
};

// The wrapper's own activation propagates up from clicks inside the canvas frame, never down
// from Chat, and cannot be tampered with by agent scripts. It attests recent canvas activation,
// not that the user clicked a particular link.
const canvasRelay = (externalLinks: boolean) => `
  window.addEventListener('message', (event) => {
    if (event.source !== frame.contentWindow || event.origin !== 'null') return;
    const data = event.data;
    if (!data || typeof data !== 'object' || data.version !== 1) return;
    const userGesture = Boolean(navigator.userActivation && navigator.userActivation.isActive);
    if (data.type === '${CANVAS_SUBMIT_MESSAGE}') {
      parent.postMessage({ type: data.type, version: 1, data: data.data, label: data.label, userGesture }, '*');
    }${
      externalLinks
        ? ` else if (data.type === '${CANVAS_LINK_MESSAGE}' && userGesture && typeof data.href === 'string') {
      parent.postMessage({ type: data.type, version: 1, href: data.href, userGesture }, '*');
    }`
        : ''
    }
  });
`;

// A key pressed inside the opaque preview does not bubble to the viewer's document.
const ATTACHMENT_CLOSE_ON_ESCAPE = `
  addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || !event.isTrusted) return;
    event.preventDefault();
    event.stopPropagation();
    parent.postMessage({ type: '${HTML_ATTACHMENT_CLOSE_MESSAGE}' }, '*');
  }, true);
`;

// Only the focused attachment frame can ask its own viewer to close.
const ATTACHMENT_CLOSE_RELAY = `
  window.addEventListener('message', (event) => {
    if (event.source !== frame.contentWindow || event.origin !== 'null' || document.activeElement !== frame) return;
    if (event.data?.type === '${HTML_ATTACHMENT_CLOSE_MESSAGE}') {
      parent.postMessage({ type: '${HTML_ATTACHMENT_CLOSE_MESSAGE}' }, '*');
    }
  });
`;

const mountFrameScript = (srcdoc: string): string =>
  `frame.srcdoc = ${srcdoc};document.body.append(frame);`;

/** The wrapper stops inner-frame navigation and reports any second load to the host. */
const wrapCanvasPage = (
  mountScript: string,
  title: string,
  policy: string,
  colorScheme: CanvasColorScheme | typeof RAW_COLOR_SCHEME,
  { suppressScroll = false, relayScript = '' } = {}
): string =>
  [
    canvasDocumentHead(policy),
    `<meta name="color-scheme" content="${colorScheme}">`,
    '<style>html,body{margin:0;height:100%;overflow:hidden}',
    `iframe{display:block;border:0;width:100%;height:100%${
      colorScheme === RAW_COLOR_SCHEME ? `;color-scheme:${RAW_COLOR_SCHEME}` : ''
    }}</style>`,
    '</head><body><script>(() => {',
    "const frame = document.createElement('iframe');",
    `frame.setAttribute('sandbox', '${CANVAS_SANDBOX}');`,
    suppressScroll ? "frame.setAttribute('scrolling', 'no');" : '',
    `frame.setAttribute('allow', ${scriptLiteral(CANVAS_PERMISSIONS)});`,
    "frame.setAttribute('referrerpolicy', 'no-referrer');",
    `frame.title = ${scriptLiteral(title)};`,
    'let loads = 0;',
    "frame.addEventListener('load', () => {",
    '  loads += 1;',
    `  if (loads > 1) parent.postMessage({ type: '${CANVAS_ESCAPE_MESSAGE}' }, '*');`,
    '});',
    relayScript,
    mountScript,
    '})();</script></body></html>',
  ].join('');

/** The document of an agent canvas frame, with the agent submission relay enabled. */
export const buildCanvasDocument = (
  html: string,
  colorScheme: CanvasColorScheme,
  theme: CanvasTheme = FALLBACK_CANVAS_THEMES[colorScheme],
  title = '',
  libraries = false,
  saved: CanvasSaved = {},
  display: CanvasDisplay = {}
): string =>
  wrapCanvasPage(
    mountFrameScript(
      scriptLiteral(buildCanvasPage(html, colorScheme, theme, libraries, saved, display))
    ),
    title,
    canvasPolicy(libraries, display.remote, canvasLibraries(display.pinned)),
    // Raw pages follow the browser's preferred color scheme, not Chat's theme.
    display.raw ? RAW_COLOR_SCHEME : colorScheme,
    {
      // A fitted page whose height is off by a pixel must not take the thread's wheel in WebKit.
      suppressScroll: display.inline && !display.raw && display.width === undefined,
      relayScript: canvasRelay(display.externalLinks === true),
    }
  );

/** Uploaded documents get the same isolation, but no agent bridge, theme, or saved state. */
export const buildHtmlAttachmentDocument = (
  title: string,
  { libraries = false, remote = false } = {}
): string => {
  const policy = canvasPolicy(libraries, remote);
  // The browser parses even a full uploaded document in this body. Its styles and scripts work,
  // but the trusted policy is processed before the first byte of the attachment.
  const prefix =
    `${canvasDocumentHead(policy)}${VIEWPORT_META}` +
    `<script>${WEBRTC_LOCKDOWN_SCRIPT}${ATTACHMENT_CLOSE_ON_ESCAPE}</script></head><body>`;
  // The port belongs to this wrapper document, not its navigable WindowProxy. Do not listen for
  // payloads on window, or include any uploaded bytes in the outer srcdoc / desktop bootstrap.
  const mount = `
    const { port1, port2 } = new MessageChannel();
    const finish = (ok) => { port1.postMessage(ok); port1.close(); };
    port1.onmessage = ({ data: blob }) => {
      port1.onmessage = null;
      if (!(blob instanceof Blob) || blob.size > ${MAX_HTML_PREVIEW_BYTES}) return finish(false);
      try {
        // Match Raw: honor BOMs, otherwise use UTF-8 regardless of the sender's MIME charset.
        const reader = new FileReader();
        reader.onerror = () => finish(false);
        reader.onload = () => {
          try {
            ${mountFrameScript(`${scriptLiteral(prefix)} + reader.result + '</body></html>'`)}
            finish(true);
          } catch { finish(false); }
        };
        reader.readAsText(blob, 'utf-8');
      } catch { finish(false); }
    };
    parent.postMessage({ type: '${HTML_ATTACHMENT_READY_MESSAGE}' }, '*', [port2]);
  `;
  return wrapCanvasPage(mount, title, policy, RAW_COLOR_SCHEME, {
    relayScript: ATTACHMENT_CLOSE_RELAY,
  });
};

/** Hash a document so a changed canvas remounts its frame and drops stale script state. */
export const canvasDocumentKey = (doc: string): string => {
  let hash = 5381;
  for (let index = 0; index < doc.length; index += 1) {
    hash = (hash * 33) ^ doc.charCodeAt(index);
  }
  return `${doc.length}:${hash >>> 0}`;
};
