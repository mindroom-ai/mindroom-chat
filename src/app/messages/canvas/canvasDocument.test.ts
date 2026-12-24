import { JSDOM } from 'jsdom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CANVAS_SIZE_MESSAGE,
  CANVAS_MEDIA_MESSAGE,
  readCanvasMedia,
  readCanvasSize,
  clampInlineCanvasHeight,
  inlineCanvasWindowHeight,
  buildCanvasDocument,
  buildCanvasPage,
  CANVAS_CSP,
  CANVAS_ERROR_MESSAGE,
  CANVAS_LINK_MESSAGE,
  readCanvasLinkRequest,
  buildHtmlAttachmentDocument,
  CANVAS_INPUT_MAX_LENGTH,
  CANVAS_STATE_MAX_LENGTH,
  CANVAS_ESCAPE_MESSAGE,
  CANVAS_LIBRARY_SOURCE,
  CANVAS_STATE_MESSAGE,
  CANVAS_SUBMIT_MESSAGE,
  CANVAS_PERMISSIONS,
  CANVAS_SANDBOX,
  CANVAS_WRAPPER_SANDBOX,
  canvasFrameWindow,
  canvasPolicy,
  type CanvasDisplay,
} from './canvasDocument';
import { FALLBACK_CANVAS_THEMES } from './canvasTheme';

describe('buildCanvasPage', () => {
  it('puts the CSP before any agent markup so agent content cannot loosen it', () => {
    const doc = buildCanvasPage(
      '<meta http-equiv="Content-Security-Policy" content="default-src *"><p>hi</p>',
      'dark'
    );
    const cspIndex = doc.indexOf(`content="${CANVAS_CSP}"`);
    expect(cspIndex).toBeGreaterThan(0);
    expect(cspIndex).toBeLessThan(doc.indexOf('default-src *'));
    expect(doc.indexOf('<head>')).toBeLessThan(cspIndex);
    expect(doc.indexOf('</head>')).toBeLessThan(doc.indexOf('<p>hi</p>'));
  });

  it('loads scripts, styles, and fonts from the library source only when libraries are on', () => {
    expect(CANVAS_CSP).toBe(
      "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; " +
        "font-src data:; media-src data: blob:; connect-src 'none'; form-action 'none'; frame-src 'none'; " +
        "worker-src 'none'; base-uri 'none'"
    );
    expect(CANVAS_LIBRARY_SOURCE).toBe('https://cdn.jsdelivr.net/npm/');
    const policy = canvasPolicy(true);
    const directive = (name: string) =>
      policy.split('; ').find((candidate) => candidate.startsWith(`${name} `));
    expect(directive('script-src')).toBe(`script-src 'unsafe-inline' ${CANVAS_LIBRARY_SOURCE}`);
    expect(directive('style-src')).toBe(`style-src 'unsafe-inline' ${CANVAS_LIBRARY_SOURCE}`);
    expect(directive('font-src')).toBe(`font-src data: ${CANVAS_LIBRARY_SOURCE}`);
    // Network requests, images, frames, and every other directive stay as strict as before.
    const others = (value: string) =>
      value.split('; ').filter((candidate) => !/^(script|style|font)-src /.test(candidate));
    expect(others(policy)).toEqual(others(CANVAS_CSP));
    expect(buildCanvasPage('<p>hi</p>', 'light', FALLBACK_CANVAS_THEMES.light, true)).toContain(
      `content="${policy}"`
    );
  });

  it('gives the page its saved state before its scripts run, and a way to save it', () => {
    expect(buildCanvasPage('', 'light')).toContain('state: undefined');
    const json = '{"note":"</script><b>","__proto__":{"kept":true}}';
    const doc = buildCanvasPage(
      '<script>render(mindroom.state)</script>',
      'light',
      FALLBACK_CANVAS_THEMES.light,
      false,
      { json }
    );
    // The state cannot close the bridge script it is written into, and comes back exactly as saved.
    expect(doc.split('</script>')).toHaveLength(3);
    const restore = doc.match(/state: (JSON\.parse\(.*?\)),/)?.[1];
    // eslint-disable-next-line no-new-func
    expect(JSON.stringify(new Function(`return ${restore}`)())).toBe(json);
    expect(doc.indexOf('state: JSON.parse(')).toBeLessThan(doc.indexOf('render(mindroom.state)'));
    expect(doc).toContain(`type: '${CANVAS_STATE_MESSAGE}'`);
  });

  it('tells the page the color scheme it is shown in', () => {
    expect(buildCanvasPage('', 'dark')).toContain('colorScheme: "dark"');
    expect(buildCanvasPage('', 'light')).toContain('colorScheme: "light"');
  });

  it('reports errors, failed loads, and blocked loads before agent scripts run', () => {
    const doc = buildCanvasPage('<script>boom()</script>', 'light');
    const agentScript = doc.indexOf('boom()');
    for (const listener of [
      "addEventListener('error'",
      "addEventListener('unhandledrejection'",
      "addEventListener('securitypolicyviolation'",
    ]) {
      expect(doc.indexOf(listener)).toBeGreaterThan(0);
      expect(doc.indexOf(listener)).toBeLessThan(agentScript);
    }
    expect(doc).toContain(`type: '${CANVAS_ERROR_MESSAGE}'`);
  });

  it('numbers error lines from the start of the agent markup', () => {
    for (const scheme of ['light', 'dark'] as const) {
      const doc = buildCanvasPage('<script>boom()</script>', scheme);
      const offset = doc.slice(0, doc.indexOf('<script>boom()')).split('\n').length - 1;
      expect(offset).toBeGreaterThan(0);
      expect(doc).toContain(`(event.lineno - ${offset})`);
    }
  });

  it('defines the bridge before agent scripts run', () => {
    const doc = buildCanvasPage('<script>mindroom.submit({a: 1})</script>', 'light');
    expect(doc.indexOf('mindroom.canvas.submit')).toBeLessThan(
      doc.indexOf('mindroom.submit({a: 1})')
    );
  });

  it('blocks network, navigation targets, and nested frames', () => {
    expect(CANVAS_CSP).toContain("default-src 'none'");
    expect(CANVAS_CSP).toContain("connect-src 'none'");
    expect(CANVAS_CSP).toContain("form-action 'none'");
    expect(CANVAS_CSP).toContain("frame-src 'none'");
    expect(CANVAS_CSP).toContain("base-uri 'none'");
    expect(CANVAS_CSP).not.toMatch(/https?:/);
  });

  it('never grants same-origin, popups, or top navigation', () => {
    expect(CANVAS_SANDBOX.split(' ').sort()).toEqual(['allow-forms', 'allow-scripts']);
    expect(CANVAS_WRAPPER_SANDBOX).toBe(CANVAS_SANDBOX);
  });

  it('sends non-submission bridge messages past the wrapper to Chat', () => {
    expect(buildCanvasPage('', 'light')).toContain('parent.parent.postMessage');
  });

  it('follows the app color scheme', () => {
    expect(buildCanvasPage('', 'dark')).toContain('<meta name="color-scheme" content="dark">');
    expect(buildCanvasPage('', 'light')).toContain('<meta name="color-scheme" content="light">');
  });

  it('removes WebRTC constructors before agent scripts and denies powerful features', () => {
    const doc = buildCanvasPage('<script>agent()</script>', 'light');
    expect(doc.indexOf('RTCPeerConnection')).toBeLessThan(doc.indexOf('agent()'));
    expect(CANVAS_PERMISSIONS).toContain("camera 'none'");
    expect(CANVAS_PERMISSIONS).toContain("microphone 'none'");
    expect(CANVAS_PERMISSIONS).toContain("clipboard-read 'none'");
  });

  it('exposes the Chat theme as CSS variables before agent styles', () => {
    const doc = buildCanvasPage('<style>body{background:red}</style>', 'dark', {
      ...FALLBACK_CANVAS_THEMES.dark,
      accent: '#123456',
    });
    expect(doc.indexOf('--mr-accent:#123456')).toBeGreaterThan(0);
    expect(doc.indexOf('--mr-accent:#123456')).toBeLessThan(doc.indexOf('body{background:red}'));
    expect(doc).toContain('background:var(--mr-bg)');
  });
});

/** The canvas page the wrapper carries as a script string. */
const embeddedPage = (wrapper: string): string => {
  const literal = /frame\.srcdoc = ("(?:[^"\\]|\\.)*");/.exec(wrapper);
  return literal ? (JSON.parse(literal[1]!) as string) : '';
};

describe('buildCanvasDocument', () => {
  it('fixes a policy that stops the canvas frame navigating before the wrapper script runs', () => {
    const doc = buildCanvasDocument('<p>hi</p>', 'dark');
    const cspIndex = doc.indexOf(`content="${CANVAS_CSP}"`);
    expect(CANVAS_CSP).toContain("frame-src 'none'");
    expect(cspIndex).toBeGreaterThan(0);
    expect(cspIndex).toBeLessThan(doc.indexOf('<script>'));
  });

  it('creates the sandboxed canvas frame with the page, the permissions, and the title', () => {
    const doc = buildCanvasDocument('<p>hi</p>', 'dark', FALLBACK_CANVAS_THEMES.dark, 'Plans "Q3"');
    expect(doc).toContain(`frame.setAttribute('sandbox', '${CANVAS_SANDBOX}')`);
    expect(doc).toContain(JSON.stringify(CANVAS_PERMISSIONS));
    expect(doc).toContain('frame.title = "Plans \\"Q3\\""');
    expect(embeddedPage(doc)).toBe(
      buildCanvasPage('<p>hi</p>', 'dark', FALLBACK_CANVAS_THEMES.dark)
    );
  });

  it('allows the library source in the wrapper too, because the canvas frame inherits its policy', () => {
    const doc = buildCanvasDocument('<p>hi</p>', 'dark', FALLBACK_CANVAS_THEMES.dark, '', true);
    expect(doc.indexOf(`content="${canvasPolicy(true)}"`)).toBeGreaterThan(0);
    expect(embeddedPage(doc)).toBe(
      buildCanvasPage('<p>hi</p>', 'dark', FALLBACK_CANVAS_THEMES.dark, true)
    );
    expect(buildCanvasDocument('<p>hi</p>', 'dark')).not.toContain(CANVAS_LIBRARY_SOURCE);
  });

  it('keeps agent markup from closing the wrapper script', () => {
    const html = '</script><script>parent.postMessage("x", "*")</script><!--';
    const doc = buildCanvasDocument(html, 'light');
    expect(doc.split('</script>')).toHaveLength(2);
    expect(embeddedPage(doc)).toContain(html);
  });

  it('reports a second load of the canvas frame as an escape', () => {
    const doc = buildCanvasDocument('', 'light');
    expect(doc).toContain("frame.addEventListener('load'");
    expect(doc).toContain(
      `if (loads > 1) parent.postMessage({ type: '${CANVAS_ESCAPE_MESSAGE}' }, '*')`
    );
    expect(doc.indexOf("addEventListener('load'")).toBeLessThan(
      doc.indexOf('document.body.append(frame)')
    );
  });
});

describe('buildHtmlAttachmentDocument', () => {
  it.each([
    ['UTF-8 without a BOM', 'utf8', ''],
    ['UTF-16 with a BOM', 'utf16le', '\uFEFF'],
  ] as const)('decodes %s with a conflicting MIME charset', async (_, encoding, bom) => {
    const html = '<p>Café 水</p>';
    const port1 = {
      onmessage: null as ((event: { data: Blob }) => void) | null,
      postMessage: vi.fn<(ok: boolean) => void>(),
      close() {},
    };
    const { window } = new JSDOM(buildHtmlAttachmentDocument('Preview'), {
      runScripts: 'dangerously',
      beforeParse(win) {
        Object.defineProperty(win, 'MessageChannel', {
          value: class {
            port1 = port1;
            port2 = {};
          },
        });
        Object.defineProperty(win, 'parent', { value: { postMessage() {} } });
      },
    });
    try {
      const read = vi.spyOn(window.FileReader.prototype, 'readAsText');
      const blob = new window.Blob([Buffer.from(bom + html, encoding)], {
        type: 'text/html; charset=windows-1252',
      });
      const ok = await new Promise<boolean>((resolve) => {
        port1.postMessage.mockImplementation(resolve);
        port1.onmessage!({ data: blob });
      });
      expect(ok).toBe(true);
      expect(read).toHaveBeenCalledExactlyOnceWith(blob, 'utf-8');
      expect(window.document.querySelector('iframe')?.srcdoc).toContain(html);
    } finally {
      window.close();
    }
  });
});

describe('kept inputs', () => {
  // Runs the bridge for real, so these are the page's own scripts and events.
  const open = (html: string, inputs?: string) => {
    const { window } = new JSDOM(buildCanvasPage(html, 'light', undefined, false, { inputs }), {
      runScripts: 'dangerously',
      beforeParse(win) {
        Object.defineProperty(win, 'ResizeObserver', {
          value: class {
            observe() {}
          },
        });
      },
    });
    const sent: string[] = [];
    window.addEventListener('message', (event) => {
      if (event.data.type === CANVAS_STATE_MESSAGE) sent.push(event.data.inputs);
    });
    const $ = <T extends Element = HTMLInputElement>(selector: string) =>
      window.document.querySelector(selector) as unknown as T;
    const use = (selector: string, set: (control: HTMLInputElement) => void, type = 'input') => {
      set($(selector));
      $(selector).dispatchEvent(new window.Event(type, { bubbles: true }));
    };
    const kept = () => JSON.parse(sent.at(-1) ?? '{}');
    return { window, sent, $, use, kept };
  };
  // The bridge keeps a change a task after its event, and the window posts the message a task later
  // still. Wait for tasks, not time: on a loaded machine a 20 ms timer fired before both had run.
  const settle = async () => {
    for (let task = 0; task < 10; task += 1) {
      // eslint-disable-next-line no-await-in-loop
      await new Promise((resolve) => {
        setTimeout(resolve, 0);
      });
    }
  };
  const RATE = `<input id="rate" type="range" min="0" max="10" value="2"><output id="shown"></output>
<script>
  const rate = document.getElementById('rate');
  const show = () => { document.getElementById('shown').textContent = rate.value; };
  rate.addEventListener('input', show);
  show();
</script>`;

  it('keeps named controls and gives them back to the next page, which redraws from them', async () => {
    const controls = `${RATE}
<select name="unit"><option>m</option><option>km</option></select>
<select name="days" multiple><option>mon</option><option>tue</option><option>wed</option></select>
<input type="checkbox" name="extras" value="map">
<input type="radio" name="size" value="s" checked><input type="radio" name="size" value="l">
<input id="untouched" value="same"><input placeholder="no id or name">`;
    const first = open(controls);
    await settle();
    first.use('#rate', (control) => {
      control.value = '7';
    });
    first.use(
      'select',
      (control) => {
        control.value = 'km';
      },
      'change'
    );
    first.use(
      '[name=days]',
      (control) => {
        [...(control as unknown as HTMLSelectElement).options].forEach((option) => {
          option.selected = option.value !== 'tue';
        });
      },
      'change'
    );
    first.use(
      '[name=extras]',
      (control) => {
        control.checked = true;
      },
      'change'
    );
    first.use(
      '[value=l]',
      (control) => {
        control.checked = true;
      },
      'change'
    );
    await settle();
    // Only changed values are kept, and a radio group keeps the value of its checked button.
    expect(first.kept()).toEqual({
      '#rate': '7',
      unit: 'km',
      days: ['mon', 'wed'],
      'extras=map': true,
      size: 'l',
    });

    // A kept value the control already shows needs no redraw.
    const second = open(controls, JSON.stringify({ ...first.kept(), '#untouched': 'same' }));
    const untouchedEvents: string[] = [];
    second.$('#untouched').addEventListener('input', () => untouchedEvents.push('input'));
    await settle();
    expect(second.$('#rate').value).toBe('7');
    expect(second.$('#shown').textContent).toBe('7');
    expect(second.$('select').value).toBe('km');
    expect(
      [...second.$<HTMLSelectElement>('[name=days]').selectedOptions].map((o) => o.value)
    ).toEqual(['mon', 'wed']);
    expect(second.$('[name=extras]').checked).toBe(true);
    expect(second.$('[value=l]').checked).toBe(true);
    expect(untouchedEvents).toEqual([]);
  });

  it('keeps values a version cannot show for the versions that can', async () => {
    const saved = JSON.stringify({ '#rate': '7', unit: 'km', size: 'l' });
    // No #rate, no "km" option, and only one of the radio buttons.
    const other = open(
      '<select name="unit"><option>m</option></select><input type="radio" name="size" value="s"><input id="zoom" value="1">',
      saved
    );
    await settle();
    other.use('#zoom', (control) => {
      control.value = '2';
    });
    await settle();
    expect(other.kept()).toEqual({ '#rate': '7', unit: 'km', size: 'l', '#zoom': '2' });
    other.use(
      '[value=s]',
      (control) => {
        control.checked = true;
      },
      'change'
    );
    await settle();
    expect(other.kept().size).toBe('s');
    const back = open(
      '<input type="radio" name="size" value="s"><input type="radio" name="size" value="l" checked>',
      other.sent.at(-1)
    );
    await settle();
    expect(back.$('[value=s]').checked).toBe(true);
  });

  it('gives a control the page draws later its kept value, rather than keeping its default', async () => {
    const page = open(
      `<div id="step"></div><button onclick="document.getElementById('step').innerHTML = '<input id=\\'seats\\' value=\\'1\\'>'">Next</button>`,
      JSON.stringify({ '#seats': '4' })
    );
    await settle();
    page.$<HTMLButtonElement>('button').click();
    await settle();
    expect(page.$('#seats').value).toBe('4');
    expect(page.kept()).toEqual({});
  });

  it("keeps the user's first change to a control the page drew later, but not the page's own event on it", async () => {
    const page = open(
      `<div id="step"></div><output id="shown"></output>
<script>
  setTimeout(() => {
    document.getElementById('step').innerHTML = '<input type="radio" name="size" value="s"><input type="radio" name="size" value="l"><input id="rate" type="range" min="0" max="10" value="2">';
    const rate = document.getElementById('rate');
    rate.addEventListener('input', () => { document.getElementById('shown').textContent = rate.value; });
    rate.dispatchEvent(new Event('input', { bubbles: true }));
  }, 5);
</script>`,
      JSON.stringify({ '#rate': '7' })
    );
    await settle();
    expect(page.$('#rate').value).toBe('7');
    expect(page.$('#shown').textContent).toBe('7');
    page.$('[value=l]').click();
    await settle();
    expect(page.kept()).toEqual({ '#rate': '7', size: 'l' });
  });

  it('keeps a choice made on a control the bridge has not seen yet', async () => {
    const page = open(
      `<div id="step"></div>
<script>
  setTimeout(() => {
    document.getElementById('step').innerHTML = '<input type="radio" name="size" value="s"><input type="radio" name="size" value="l">';
  }, 5);
</script>`
    );
    await settle();
    page.$('[value=l]').click();
    await settle();
    expect(page.kept()).toEqual({ size: 'l' });
  });

  it('restores one control at a time, for pages that redraw every control from their own state', async () => {
    // Like a framework's controlled inputs: the page writes its state back into every control on each change.
    const page = open(
      `<input id="rate" value="2"><input id="zoom" value="1"><input type="checkbox" id="flag">
<input type="checkbox" id="all"><input type="checkbox" id="one"><input type="checkbox" id="two">
<script>
  const state = { rate: '2', zoom: '1', flag: false };
  const $ = (id) => document.getElementById(id);
  const render = () => { $('rate').value = state.rate; $('zoom').value = state.zoom; $('flag').checked = state.flag; };
  $('rate').addEventListener('input', () => { state.rate = $('rate').value; render(); });
  $('zoom').addEventListener('input', () => { state.zoom = $('zoom').value; render(); });
  $('flag').addEventListener('click', () => { state.flag = $('flag').checked; render(); });
  // Select all checks the others.
  $('all').addEventListener('click', () => { $('one').checked = $('all').checked; $('two').checked = $('all').checked; });
</script>`,
      JSON.stringify({
        '#rate': '7',
        '#zoom': '3',
        '#flag': true,
        '#all': true,
        '#one': true,
        '#two': false,
      })
    );
    await settle();
    expect([page.$('#rate').value, page.$('#zoom').value, page.$('#flag').checked]).toEqual([
      '7',
      '3',
      true,
    ]);
    expect([page.$('#all').checked, page.$('#one').checked, page.$('#two').checked]).toEqual([
      true,
      true,
      false,
    ]);
  });

  it('restores every item of a list the page rebuilds on each change, and keeps them', async () => {
    const page = open(
      `<div id="list"></div>
<script>
  const state = { a: false, b: false, c: false };
  const list = document.getElementById('list');
  const draw = () => {
    list.innerHTML = Object.keys(state).map((id) => '<input type="checkbox" id="' + id + '"' + (state[id] ? ' checked' : '') + '>').join('');
  };
  list.addEventListener('change', (event) => { state[event.target.id] = event.target.checked; draw(); });
  draw();
</script>`,
      JSON.stringify({ '#a': true, '#b': true, '#c': true })
    );
    await settle();
    expect(['#a', '#b', '#c'].map((id) => page.$(id).checked)).toEqual([true, true, true]);
    expect(page.sent).toEqual([]);
  });

  it('gives a field that a restored checkbox reveals its kept value too', async () => {
    const page = open(
      `<input type="checkbox" id="adv"><div id="more"></div><script>
  document.getElementById('adv').addEventListener('change', (event) => {
    document.getElementById('more').innerHTML = event.target.checked ? '<input id="extra">' : '';
  });
</script>`,
      JSON.stringify({ '#adv': true, '#extra': 'hello' })
    );
    await settle();
    await settle();
    expect(page.$('#extra').value).toBe('hello');
  });

  it('restores a field revealed by a control that was itself restored later', async () => {
    const page = open(
      `<input type="checkbox" id="adv"><div id="more"></div><script>
  const more = document.getElementById('more');
  document.getElementById('adv').addEventListener('change', (event) => {
    more.innerHTML = event.target.checked ? '<input type="checkbox" id="opt"><span id="sub"></span>' : '';
    document.getElementById('opt')?.addEventListener('change', (inner) => {
      document.getElementById('sub').innerHTML = inner.target.checked ? '<input id="note">' : '';
    });
  });
</script>`,
      JSON.stringify({ '#adv': true, '#opt': true, '#note': 'keep me' })
    );
    for (let pass = 0; pass < 4; pass += 1) {
      // eslint-disable-next-line no-await-in-loop
      await settle();
    }
    expect(page.$('#note').value).toBe('keep me');
    // Restoring keeps nothing new, so no default replaces a kept value.
    expect(page.sent).toEqual([]);
  });

  it('restores disabled checkboxes and radio buttons, which ignore clicks', async () => {
    const page = open(
      `<input type="checkbox" id="flag" disabled><fieldset disabled><input type="radio" name="size" value="s" checked><input type="radio" name="size" value="l"></fieldset>`,
      JSON.stringify({ '#flag': true, size: 'l' })
    );
    await settle();
    expect(page.$('#flag').checked).toBe(true);
    expect(page.$('[value=l]').checked).toBe(true);
  });

  it('leaves a select showing its own choice when this version lacks the kept one', async () => {
    const page = open(
      '<select name="unit"><option>m</option></select>',
      JSON.stringify({ unit: 'km' })
    );
    await settle();
    expect(page.$<HTMLSelectElement>('select').value).toBe('m');
  });

  it('redraws a page that fires an event before it listens for one', async () => {
    const page = open(
      `<input id="rate" type="range" min="0" max="10" value="2"><output id="shown"></output>
<script>
  const rate = document.getElementById('rate');
  rate.dispatchEvent(new Event('input', { bubbles: true }));
  rate.addEventListener('input', () => { document.getElementById('shown').textContent = rate.value; });
</script>`,
      JSON.stringify({ '#rate': '7' })
    );
    await settle();
    expect(page.$('#shown').textContent).toBe('7');
  });

  it('tells Chat whether the user has clicked or typed in the page', async () => {
    const { window } = new JSDOM(buildCanvasPage(RATE, 'light'), {
      runScripts: 'dangerously',
      beforeParse(win) {
        Object.defineProperty(win, 'ResizeObserver', {
          value: class {
            observe() {}
          },
        });
        Object.defineProperty(win.navigator, 'userActivation', { value: { hasBeenActive: false } });
      },
    });
    const sent: Array<Record<string, unknown>> = [];
    window.addEventListener('message', (event) => {
      if (event.data.type === CANVAS_STATE_MESSAGE) sent.push(event.data);
    });
    await settle();
    (window.document.querySelector('#rate') as HTMLInputElement).value = '7';
    window.document
      .querySelector('#rate')
      ?.dispatchEvent(new window.Event('input', { bubbles: true }));
    (window as unknown as { mindroom: { saveState: (value: unknown) => void } }).mindroom.saveState(
      1
    );
    await settle();
    expect(sent.map((message) => message.user)).toEqual([false, false]);
  });

  it("ignores the page's own events until the kept values are back", async () => {
    const page = open(
      `${RATE}<script>document.addEventListener('DOMContentLoaded', () => rate.dispatchEvent(new Event('input', { bubbles: true })));</script>`,
      JSON.stringify({ '#rate': '7' })
    );
    await settle();
    expect(page.$('#rate').value).toBe('7');
    expect(page.sent).toEqual([]);
  });

  it('keeps values a button changes without an input event', async () => {
    const page = open(
      `${RATE}<button onclick="rate.value = '2'; show()">Reset</button>`,
      JSON.stringify({ '#rate': '7' })
    );
    await settle();
    page.$<HTMLButtonElement>('button').click();
    await settle();
    expect(page.kept()).toEqual({ '#rate': '2' });
  });

  it('never keeps a password, even while it is shown, nor a field or form that turns autocomplete off', async () => {
    const page = open(
      `${RATE}<input id="secret" type="password"><input id="code" autocomplete="off"><form autocomplete="off"><input id="pin"></form>`
    );
    await settle();
    page.use('#secret', (control) => {
      control.type = 'text';
      control.value = 'hunter2';
    });
    page.use('#code', (control) => {
      control.value = '123456';
    });
    page.use('#pin', (control) => {
      control.value = '0000';
    });
    page.use('#rate', (control) => {
      control.value = '7';
    });
    await settle();
    expect(page.kept()).toEqual({ '#rate': '7' });
  });

  it('never keeps a password the page reveals, at startup or on a later field', async () => {
    const page = open(
      `${RATE}<input id="early" type="password"><script>document.getElementById('early').type = 'text';</script>
<div id="login"></div>
<script>
  function draw() { document.getElementById('login').innerHTML = '<input id="late" type="password">'; }
</script>
<button id="draw" onclick="draw()">Log in</button>
<button id="show" onclick="document.getElementById('late').type = 'text'">Show</button>`
    );
    await settle();
    page.$<HTMLButtonElement>('#draw').click();
    page.$<HTMLButtonElement>('#show').click();
    await settle();
    page.use('#early', (control) => {
      control.value = 'hunter2';
    });
    page.use('#late', (control) => {
      control.value = 'hunter3';
    });
    page.use('#rate', (control) => {
      control.value = '7';
    });
    await settle();
    expect(page.kept()).toEqual({ '#rate': '7' });
  });

  it('declines a whole radio group when one of its buttons turns autocomplete off, in any case', async () => {
    const page = open(
      `${RATE}<input id="code" autocomplete="OFF"><input type="radio" name="plan" value="a"><input type="radio" name="plan" value="b" autocomplete="off">`
    );
    await settle();
    page.use('#code', (control) => {
      control.value = '123456';
    });
    page.use(
      '[value=b]',
      (control) => {
        control.checked = true;
      },
      'change'
    );
    page.use('#rate', (control) => {
      control.value = '7';
    });
    await settle();
    expect(page.kept()).toEqual({ '#rate': '7' });
  });

  it('clicks kept checkboxes and radio buttons, which is what frameworks listen to', async () => {
    const page = open(
      `<input type="checkbox" id="flag"><input type="radio" name="size" value="s" checked><input type="radio" name="size" value="l">
<script>window.clicked = []; document.addEventListener('click', (event) => window.clicked.push(event.target.id || event.target.value));</script>`,
      JSON.stringify({ '#flag': true, size: 'l' })
    );
    await settle();
    expect(page.$('#flag').checked).toBe(true);
    expect(page.$('[value=l]').checked).toBe(true);
    expect((page.window as unknown as { clicked: string[] }).clicked).toEqual(['flag', 'l']);
    // Giving the values back keeps nothing new.
    expect(page.sent).toEqual([]);
  });

  it('leaves a long text to saveState, so it cannot stop other values from being kept', async () => {
    const page = open(
      `${RATE}<textarea id="notes"></textarea>`,
      JSON.stringify({ '#notes': 'short' })
    );
    await settle();
    page.use('#notes', (control) => {
      control.value = 'x'.repeat(CANVAS_INPUT_MAX_LENGTH);
    });
    page.use('#rate', (control) => {
      control.value = '7';
    });
    await settle();
    expect(page.kept()).toEqual({ '#rate': '7' });
  });

  it('tells a page about a restored disabled checkbox the way it hears about clicks, so enabling it keeps the value', async () => {
    const page = open(
      `<input type="checkbox" id="flag" disabled><button id="enable">Enable</button>
<script>
  const state = { flag: false };
  const flag = document.getElementById('flag');
  flag.addEventListener('click', () => { state.flag = flag.checked; });
  document.getElementById('enable').addEventListener('click', () => { flag.disabled = false; flag.checked = state.flag; });
</script>`,
      JSON.stringify({ '#flag': true })
    );
    await settle();
    page.$<HTMLButtonElement>('#enable').click();
    await settle();
    expect(page.$('#flag').checked).toBe(true);
  });

  it("restores controls drawn later only after the page has handled the user's change", async () => {
    // The page writes its state into every control when the checkbox changes.
    const page = open(
      `<div id="step"></div>
<script>
  const state = { size: 's', flag: false };
  setTimeout(() => {
    document.getElementById('step').innerHTML = '<input type="radio" name="size" value="s" checked><input type="radio" name="size" value="l"><input type="checkbox" id="flag">';
    const render = () => {
      document.querySelector('[value=' + state.size + ']').checked = true;
      document.getElementById('flag').checked = state.flag;
    };
    document.getElementById('step').addEventListener('change', (event) => {
      if (event.target.name === 'size') state.size = event.target.value;
    });
    document.getElementById('flag').addEventListener('click', () => { state.flag = document.getElementById('flag').checked; render(); });
  }, 5);
</script>`,
      JSON.stringify({ '#flag': true })
    );
    await settle();
    page.$('[value=l]').click();
    await settle();
    expect([page.$('[value=l]').checked, page.$('#flag').checked]).toEqual([true, true]);
    expect(page.kept()).toEqual({ '#flag': true, size: 'l' });
  });

  it('leaves a checkbox alone when its kept value is not a choice', async () => {
    const page = open('<input type="checkbox" id="flag">', JSON.stringify({ '#flag': 'yes' }));
    await settle();
    expect(page.$('#flag').checked).toBe(false);
  });

  it('drops the longest values once all kept values outgrow what Chat keeps, so the others are still kept', async () => {
    const fields = Array.from(
      { length: 9 },
      (_, index) => `<textarea id="t${index}"></textarea>`
    ).join('');
    const page = open(`${RATE}${fields}`);
    await settle();
    for (let index = 0; index < 9; index += 1) {
      page.use(`#t${index}`, (control) => {
        control.value = 'x'.repeat(30_000 + index);
      });
    }
    page.use('#rate', (control) => {
      control.value = '7';
    });
    await settle();
    const last = page.sent.at(-1) ?? '';
    expect(last.length).toBeLessThanOrEqual(CANVAS_STATE_MAX_LENGTH);
    expect(JSON.parse(last)['#rate']).toBe('7');
    expect(JSON.parse(last)['#t8']).toBeUndefined();
  });

  it('reads autocomplete as whole tokens, so a street field in an "office" section is kept', async () => {
    const page = open(
      `<input id="street" autocomplete="section-office street-address"><input id="pin" autocomplete="section-login one-time-code current-password">`
    );
    await settle();
    page.use('#street', (control) => {
      control.value = 'Main St 1';
    });
    page.use('#pin', (control) => {
      control.value = 'hunter2';
    });
    await settle();
    expect(page.kept()).toEqual({ '#street': 'Main St 1' });
  });

  it('restores through the native setter, so a framework tracking the value sees the change', async () => {
    // React keeps its own copy of the value in a setter on the element and skips onChange when they match.
    const page = open(
      `${RATE}<script>
  const native = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
  window.tracked = [];
  Object.defineProperty(rate, 'value', {
    get() { return native.get.call(this); },
    set(value) { window.tracked.push(value); native.set.call(this, value); },
  });
</script>`,
      JSON.stringify({ '#rate': '7' })
    );
    await settle();
    expect(page.$('#rate').value).toBe('7');
    expect((page.window as unknown as { tracked: string[] }).tracked).toEqual([]);
  });
});

describe('submission relay', () => {
  const pro = {
    type: CANVAS_SUBMIT_MESSAGE,
    version: 1,
    data: { plan: 'pro' },
    label: 'Pro',
  };

  it('sends inner-frame submissions to the wrapper (parent) and not directly to Chat (parent.parent)', () => {
    const toWrapper: Array<Record<string, unknown>> = [];
    const toChat: Array<Record<string, unknown>> = [];
    const { window } = new JSDOM(
      buildCanvasPage(
        '<script>mindroom.submit({ plan: "pro" }, { label: "Pro" });</script>',
        'light'
      ),
      {
        runScripts: 'dangerously',
        beforeParse(win) {
          Object.defineProperty(win, 'parent', {
            value: {
              postMessage(data: Record<string, unknown>) {
                toWrapper.push(data);
              },
              parent: {
                postMessage(data: Record<string, unknown>) {
                  toChat.push(data);
                },
              },
            },
          });
        },
      }
    );
    window.close();
    expect(toWrapper).toEqual([pro]);
    expect(toChat.filter((message) => message.type === CANVAS_SUBMIT_MESSAGE)).toEqual([]);
  });

  it('attests userGesture from wrapper active activation only and ignores untrusted sources', () => {
    // The host-owned wrapper relays only opaque-origin messages from its own child frame,
    // overwriting userGesture from the wrapper's own navigator.userActivation.isActive.
    const runWrapper = (isActive: boolean) => {
      const relayed: Array<Record<string, unknown>> = [];
      const { window } = new JSDOM(buildCanvasDocument('<p>Hi</p>', 'light'), {
        runScripts: 'dangerously',
        beforeParse(win) {
          Object.defineProperty(win.navigator, 'userActivation', {
            configurable: true,
            value: { isActive, hasBeenActive: true },
          });
          Object.defineProperty(win, 'parent', {
            value: {
              postMessage(data: Record<string, unknown>) {
                relayed.push(data);
              },
            },
          });
        },
      });
      const child = window.document.querySelector('iframe')!.contentWindow!;
      const relay = (data: unknown, origin = 'null', source: Window = child) =>
        window.dispatchEvent(new window.MessageEvent('message', { data, origin, source }));
      // Spoofed userGesture from the inner frame must be overwritten by wrapper activation.
      relay({ ...pro, userGesture: true });
      // Messages from other windows or non-opaque origins are ignored.
      relay({ type: CANVAS_SUBMIT_MESSAGE, version: 1, data: { evil: 1 } }, 'https://evil.example');
      relay({ type: CANVAS_SUBMIT_MESSAGE, version: 1, data: { evil: 2 } }, 'null', {} as Window);
      window.close();
      return relayed;
    };

    for (const isActive of [false, true]) {
      expect(runWrapper(isActive)).toEqual([{ ...pro, userGesture: isActive }]);
    }
  });
});

describe('external link intents', () => {
  it('adds the link relay to interactive canvases and not to passive previews or attachments', () => {
    expect(buildCanvasDocument('', 'light')).not.toContain(CANVAS_LINK_MESSAGE);
    expect(buildHtmlAttachmentDocument('Preview')).not.toContain(CANVAS_LINK_MESSAGE);
    expect(
      buildCanvasDocument('', 'light', undefined, 'Canvas', false, {}, { externalLinks: true })
    ).toContain(CANVAS_LINK_MESSAGE);
  });

  it('requires attestation and applies the external URL policy to absolute HTTP(S) links', () => {
    const intent = { version: 1, userGesture: true };
    expect(readCanvasLinkRequest({ ...intent, href: 'HTTPS://EXAMPLE.ORG#notes' })).toBe(
      'https://example.org/#notes'
    );
    for (const href of [
      '#notes',
      '//example.org',
      'mailto:guide@example.org',
      'javascript:void(0)',
      'https://user:pass@example.org',
      'https://example.org/?access_token=example',
    ]) {
      expect(readCanvasLinkRequest({ ...intent, href })).toBeUndefined();
    }
    expect(
      readCanvasLinkRequest({ ...intent, href: 'https://example.org', userGesture: false })
    ).toBeUndefined();
  });
});

describe('canvasFrameWindow', () => {
  it('reads the canvas frame inside the wrapper', () => {
    const inner = {} as Window;
    const panelFrame = { contentWindow: { frames: [inner] } } as unknown as HTMLIFrameElement;
    expect(canvasFrameWindow(panelFrame)).toBe(inner);
    expect(canvasFrameWindow(null)).toBeUndefined();
  });

  it('reads nothing while the cross-origin wrapper holds no canvas frame yet', () => {
    // Like a browser, a cross-origin window throws for a frame index it does not hold.
    const frames = new Proxy([] as Window[], {
      get: (target, key) => {
        if (key === '0') throw new DOMException('Blocked a frame', 'SecurityError');
        return Reflect.get(target, key);
      },
    });
    const panelFrame = { contentWindow: { frames } } as unknown as HTMLIFrameElement;
    expect(canvasFrameWindow(panelFrame)).toBeUndefined();
  });
});

describe('canvas media reports', () => {
  const frame = {} as Window;
  const payload = { type: CANVAS_MEDIA_MESSAGE, version: 1, canvases: 2, canvasPixels: 4096 };
  const message = (data: unknown = payload, overrides: Partial<MessageEvent> = {}) =>
    ({ source: frame, origin: 'null', data, ...overrides }) as MessageEvent;

  it('reads finite non-negative totals only from its opaque frame and bounds them to integers', () => {
    expect(readCanvasMedia(message(), frame)).toEqual({ canvases: 2, canvasPixels: 4096 });
    expect(
      readCanvasMedia(message({ ...payload, canvases: 1.9, canvasPixels: 1e24 }), frame)
    ).toEqual({ canvases: 1, canvasPixels: Number.MAX_SAFE_INTEGER });
    expect(readCanvasMedia(message(), null)).toBeNull();
    expect(readCanvasMedia(message(payload, { origin: 'https://example.org' }), frame)).toBeNull();
    expect(readCanvasMedia(message(payload, { source: {} as Window }), frame)).toBeNull();
    for (const data of [
      null,
      'media',
      { ...payload, version: 2 },
      { ...payload, type: CANVAS_SIZE_MESSAGE },
    ]) {
      expect(readCanvasMedia(message(data), frame)).toBeNull();
    }
    for (const bad of [-1, NaN, Infinity, '1', undefined]) {
      expect(readCanvasMedia(message({ ...payload, canvases: bad }), frame)).toBeNull();
      expect(readCanvasMedia(message({ ...payload, canvasPixels: bad }), frame)).toBeNull();
    }
  });

  it.each([true, false])(
    'includes the media reporter in the wrapped page (inline: %s)',
    (inline) => {
      expect(buildCanvasDocument('', 'light', undefined, '', false, {}, { inline })).toContain(
        `type: '${CANVAS_MEDIA_MESSAGE}'`
      );
    }
  );

  it('coalesces canvas changes and only reports changed totals to the host', async () => {
    const postMessage = vi.fn();
    const frames: FrameRequestCallback[] = [];
    const { window } = new JSDOM(
      buildCanvasPage('<canvas width="16" height="8"></canvas>', 'light'),
      {
        runScripts: 'dangerously',
        beforeParse(win) {
          Object.defineProperty(win, 'parent', { value: { parent: { postMessage } } });
          win.requestAnimationFrame = (callback) => frames.push(callback);
        },
      }
    );
    const report = () => {
      expect(frames).toHaveLength(1);
      frames.shift()!(0);
    };
    try {
      await new Promise<void>((resolve) => window.addEventListener('load', () => resolve()));
      report();

      const canvas = window.document.querySelector('canvas')!;
      canvas.width = 32;
      canvas.height = 16;
      await Promise.resolve();
      report();

      window.document.body.append(canvas.cloneNode());
      await Promise.resolve();
      report();

      window.dispatchEvent(new window.Event('load'));
      report();

      const body = window.document.createElement('body');
      body.append(canvas.cloneNode());
      window.document.body.replaceWith(body);
      await Promise.resolve();
      report();

      body.replaceChildren();
      await Promise.resolve();
      report();

      expect(postMessage.mock.calls).toEqual([
        [{ ...payload, canvases: 1, canvasPixels: 128 }, '*'],
        [{ ...payload, canvases: 1, canvasPixels: 512 }, '*'],
        [{ ...payload, canvases: 2, canvasPixels: 1024 }, '*'],
        [{ ...payload, canvases: 1, canvasPixels: 512 }, '*'],
        [{ ...payload, canvases: 0, canvasPixels: 0 }, '*'],
      ]);
    } finally {
      window.close();
    }
  });
});

describe('inline canvas sizing', () => {
  const frame = {} as Window;
  const message = (height: unknown, overrides: Partial<MessageEvent> = {}) =>
    ({
      source: frame,
      origin: 'null',
      data: { type: 'mindroom.canvas.size', version: 1, height },
      ...overrides,
    }) as MessageEvent;

  it('reads only finite positive sizes from its opaque canvas frame', () => {
    expect(readCanvasSize(message(412.3), frame)).toBe(412.3);
    for (const height of [NaN, Infinity, 0, -1, '412', undefined]) {
      expect(readCanvasSize(message(height), frame)).toBeUndefined();
    }
    for (const overrides of [
      { source: {} as Window },
      { origin: 'https://example.org' },
      { data: { type: 'mindroom.canvas.size', version: 2, height: 400 } },
      { data: { type: 'mindroom.canvas.submit', version: 1, height: 400 } },
      { data: null },
    ])
      expect(readCanvasSize(message(400, overrides), frame)).toBeUndefined();
    expect(readCanvasSize(message(400), undefined)).toBeUndefined();
  });

  it.each([
    [10, 80],
    [412.3, 413],
    [50000, 20000],
  ])('clamps %s to %s pixels', (height, expected) => {
    expect(clampInlineCanvasHeight(height)).toBe(expected);
  });

  it.each([
    [1440, 900],
    [390, 568],
    [700, 568],
    [2560, 1080],
  ])(
    'lets a page %s pixels wide take a browser window at most %s pixels tall',
    (width, expected) => {
      expect(inlineCanvasWindowHeight(width)).toBe(expected);
    }
  );

  it('reports the size of inline pages only, on resize, DOM changes, transitions and loads', () => {
    const page = buildCanvasPage('<p>hi</p>', 'light', undefined, false, {}, { inline: true });
    expect(page).toContain('new ResizeObserver(queueSize).observe(document.body)');
    expect(page).toContain('new MutationObserver(queueSize).observe(document.body');
    expect(page).toContain("['transitionend', 'animationend', 'load']");
    expect(page).toContain("addEventListener('load', reportSize)");
    expect(page).toContain(`type: '${CANVAS_SIZE_MESSAGE}'`);
    expect(buildCanvasPage('<p>hi</p>', 'light')).not.toContain(CANVAS_SIZE_MESSAGE);
  });

  it('fits transparent inline pages flush, preserving the fixed-width and panel insets', () => {
    const page = buildCanvasPage('', 'light', undefined, false, {}, { inline: true });
    expect(page).toContain('padding:0;background:transparent;position:relative');
    expect(page).toContain('@layer{body:where(:not([hidden])){display:flow-root}');
    expect(page).toContain('html:where(:has(body[hidden])){min-height:1px}');
    expect(page).toContain('min-height:1px');
    const fixed = buildCanvasPage('', 'light', undefined, false, {}, { inline: true, width: 960 });
    expect(fixed).toContain('padding:8px;background:transparent;position:relative');
    expect(fixed).not.toContain('min-height:1px');
    expect(fixed).not.toContain('display:flow-root');
    const readOnly = buildCanvasPage(
      '',
      'light',
      undefined,
      false,
      {},
      { inline: true, readOnly: true }
    );
    expect(readOnly).toContain('padding:8px;background:transparent;position:relative');
    expect(readOnly).not.toContain('display:flow-root');
    expect(readOnly).not.toContain('min-height:1px');
    const panel = buildCanvasPage('', 'light');
    expect(panel).toContain('padding:16px;background:var(--mr-bg)');
    expect(panel).not.toContain('position:relative');
    expect(panel).not.toContain('min-height:1px');
    expect(buildCanvasDocument('', 'light', undefined, '', false, {}, { inline: true })).toContain(
      'padding:0;background:transparent;position:relative'
    );
  });

  it('stops only fitted inline frames from scrolling, so the wheel reaches the thread', () => {
    const noScroll = "frame.setAttribute('scrolling', 'no');";
    const doc = (display: CanvasDisplay) =>
      buildCanvasDocument('', 'light', undefined, '', false, {}, display);
    expect(doc({ inline: true })).toContain(noScroll);
    // Previews scroll inside their window, and the panel scrolls its page.
    for (const display of [{ inline: true, width: 1280 }, { inline: true, raw: true }, {}])
      expect(doc(display)).not.toContain(noScroll);
  });

  it('shows raw pages exactly as written: no theme, base style, or color scheme from Chat', () => {
    const page = buildCanvasPage(
      '<p>hi</p>',
      'dark',
      undefined,
      false,
      {},
      { inline: true, raw: true }
    );
    expect(page).not.toContain('<style>');
    expect(page).not.toContain('name="color-scheme"');
    expect(page).not.toContain('--mr-');
    // The bridge still runs, so the frame still fits the page.
    expect(page).toContain(`type: '${CANVAS_SIZE_MESSAGE}'`);
    expect(page).toContain('<p>hi</p>');
  });

  it('lets remote assets load only when the deployment allows them, and never connections', () => {
    expect(canvasPolicy(false)).not.toContain('https:');
    const remote = canvasPolicy(false, true);
    for (const directive of ['script-src', 'style-src', 'img-src', 'font-src', 'media-src']) {
      expect(remote).toMatch(new RegExp(`${directive} [^;]*https:`));
    }
    for (const directive of ['connect-src', 'form-action', 'frame-src', 'worker-src']) {
      expect(remote).toContain(`${directive} 'none'`);
    }
    expect(canvasPolicy(true, true)).toContain(
      `script-src 'unsafe-inline' ${CANVAS_LIBRARY_SOURCE} https:`
    );
    const doc = buildCanvasDocument(
      '<p>hi</p>',
      'light',
      undefined,
      '',
      false,
      {},
      { remote: true }
    );
    expect(doc.match(/img-src data: blob: https:/g)).toHaveLength(2);
  });

  describe('libraries Chat serves', () => {
    const DIRECTORY = 'https://chat.example/assets/canvas-libs/';
    afterEach(() => {
      vi.unstubAllGlobals();
    });

    const KATEX = {
      scripts: [`${DIRECTORY}katex.min.js`, `${DIRECTORY}auto-render.min.js`],
      styles: [`${DIRECTORY}katex.min.css`],
    };

    it('lets each script and style sheet load from its exact address alone, and only when a page names one', () => {
      const policy = canvasPolicy(true, false, KATEX);
      expect(policy).toContain(
        `script-src 'unsafe-inline' ${DIRECTORY}katex.min.js ${DIRECTORY}auto-render.min.js ${CANVAS_LIBRARY_SOURCE};`
      );
      expect(policy).toContain(
        `style-src 'unsafe-inline' ${DIRECTORY}katex.min.css ${CANVAS_LIBRARY_SOURCE};`
      );
      // No source of Chat's own ends in a slash: a directory would match whatever a server resolves under it.
      const own = policy
        .split(/[; ]+/)
        .filter((source) => source.startsWith('https://chat.example'));
      expect(own).toHaveLength(3);
      expect(own.every((source) => /\/[\w.-]+\.(?:js|css)$/.test(source))).toBe(true);
      // Fonts come inline; everything else stays as strict as without libraries.
      const others = (value: string) =>
        value.split('; ').filter((directive) => !/^(script|style)-src /.test(directive));
      expect(others(canvasPolicy(false, false, KATEX))).toEqual(others(CANVAS_CSP));
      expect(canvasPolicy(false, false)).toBe(CANVAS_CSP);
      expect(buildCanvasDocument('<p>hi</p>', 'light', undefined, '', false, {}, {})).not.toContain(
        'canvas-libs'
      );
    });

    it("writes the tags after Chat's bridge and before the page, and allows them in both policies", () => {
      vi.stubGlobal('window', { location: { href: 'https://chat.example/rooms' } });
      const display = { pinned: ['mermaid'] };
      const page = buildCanvasPage('<p>hi</p>', 'light', undefined, false, {}, display);
      const tag = `<script src="${DIRECTORY}mermaid.min.js"></script>`;
      expect(page.indexOf(tag)).toBeGreaterThan(page.indexOf('mindroom.canvas.error'));
      expect(page.indexOf(tag)).toBeLessThan(page.indexOf('<p>hi</p>'));
      const policy = `content="${canvasPolicy(false, false, {
        scripts: [`${DIRECTORY}mermaid.min.js`],
        styles: [],
      })}"`;
      expect(page).toContain(policy);
      const doc = buildCanvasDocument('<p>hi</p>', 'light', undefined, '', false, {}, display);
      expect(doc.indexOf(policy)).toBeGreaterThan(0);
      expect(doc).toContain(
        JSON.stringify(buildCanvasPage('<p>hi</p>', 'light', undefined, false, {}, display))
          .replace(/</g, '\\u003c')
          .slice(1, -1)
      );
    });

    it('reports each library name Chat does not serve as an error of the page, and still runs it', () => {
      const errors: unknown[] = [];
      const postMessage = (data: Record<string, unknown>) => {
        if (data.type === CANVAS_ERROR_MESSAGE) errors.push(data.message);
      };
      const { window } = new JSDOM(
        buildCanvasPage(
          '<p id="p">x</p><script>p.textContent = "ran"</script>',
          'light',
          undefined,
          false,
          {},
          {
            pinned: ['plotly', 'three'],
          }
        ),
        {
          runScripts: 'dangerously',
          beforeParse(win) {
            Object.defineProperty(win, 'parent', { value: { parent: { postMessage } } });
          },
        }
      );
      try {
        expect(errors).toEqual([
          'Unknown library "plotly"; Chat serves chartjs, d3, mermaid, katex',
          'Unknown library "three"; Chat serves chartjs, d3, mermaid, katex',
        ]);
        expect(window.document.getElementById('p')?.textContent).toBe('ran');
      } finally {
        window.close();
      }
    });
  });

  it("gives a raw page's frames the browser's color scheme instead of Chat's", () => {
    const raw = buildCanvasDocument('<p>hi</p>', 'dark', undefined, '', false, {}, { raw: true });
    expect(raw).toContain('<meta name="color-scheme" content="light dark">');
    expect(raw).toContain('color-scheme:light dark');
    const themed = buildCanvasDocument('<p>hi</p>', 'dark', undefined, '', false, {});
    expect(themed).toContain('<meta name="color-scheme" content="dark">');
    expect(themed).not.toContain('light dark');
  });
});
