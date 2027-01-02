// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, renderHook } from '@testing-library/react';
import { createClient, KnownMembership, MatrixEvent, Room } from 'matrix-js-sdk';
import {
  type ComponentProps,
  type ComponentType,
  createRef,
  type ReactNode,
  type Ref,
  type RefAttributes,
  useLayoutEffect,
  useState,
} from 'react';
import { afterEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
import { ClientConfigProvider } from '../app/config/useClientConfig';
import {
  ScreenSizeProvider,
  useScreenSize as useAppScreenSize,
} from '../app/lib/hooks/useScreenSize';
import { MatrixClientProvider } from '../app/matrix/hooks/useMatrixClient';
import { ReplyReasoning } from '../app/messages/agent-run/Reasoning';
import { pdfFrameUrl as appPdfFrameUrl } from '../app/messages/viewers/pdfFrame';
import { saveFile as appSaveFile } from '../app/native/nativeFileSave';
import { ALL_THEME_NAMES } from '../app/preferences/themeNames';
import { PluginSidePanel } from '../app/room/PluginSidePanel';
import { applyAppTheme } from '../app/theme/appliedTheme';
import { pageColors, primaryColors, themePalettes } from '../app/theme/colors.css';
import {
  PINCH_CHROME_ATTRIBUTE as APP_PINCH_CHROME_ATTRIBUTE,
  PINCH_SURFACE_ATTRIBUTE as APP_PINCH_SURFACE_ATTRIBUTE,
  usePinchSurface as appUsePinchSurface,
} from '../app/theme/usePinchToZoom';
import {
  DarkTheme,
  getThemeById,
  LightTheme,
  MidnightTheme,
  SilverTheme,
  resolveDeploymentThemes,
} from '../app/theme/useTheme';
import {
  Chip,
  Dialog,
  Header,
  IconButton,
  Line,
  Menu,
  MenuItem,
  Modal,
  Surface,
} from '../app/ui/glass/GlassPrimitives';
import { PopOut } from '../app/ui/directional';
import { IconTooltip } from '../app/ui/IconTooltip';
import { MenuEntry, MenuGroup, MenuSwitchEntry } from '../app/ui/MenuEntry';
import { NavButton, NavItem, NavItemContent } from '../app/ui/nav/NavItem';
import {
  animatePanel as appAnimatePanel,
  usePanelPresence as appUsePanelPresence,
  usePanelSlot,
} from '../app/ui/panels/panelPresence';
import { ChoiceMenu } from '../app/ui/ChoiceMenu';
import { DialogCloseButton, SheetScrollArea } from '../app/ui/DialogChrome';
import { ActionDialog } from '../app/ui/ActionDialog';
import { BottomSheet } from '../app/ui/BottomSheet';
import { ModalLayer } from '../app/ui/ModalLayer';
import { KitButton as Button } from '../app/ui/kit/Button';
import { Checkbox } from '../app/ui/kit/Checkbox';
import { DateField } from '../app/ui/kit/DateField';
import { FormSheet } from '../app/ui/kit/FormSheet';
import { InlineEditableText } from '../app/ui/kit/InlineEditableText';
import { MemberPicker } from '../app/ui/kit/MemberPicker';
import { MultiSelect } from '../app/ui/kit/MultiSelect';
import { NativeSelect } from '../app/ui/kit/NativeSelect';
import { PropertyList, PropertyRow, SectionLabel, SheetActions } from '../app/ui/kit/PropertyList';
import { Select } from '../app/ui/kit/Select';
import { Switch } from '../app/ui/kit/Switch';
import { TextAreaField } from '../app/ui/kit/TextAreaField';
import { TextField } from '../app/ui/kit/TextField';
import * as ui from './ui';
import {
  MarkdownContent,
  pdfFrameUrl,
  PINCH_CHROME_ATTRIBUTE,
  PINCH_SURFACE_ATTRIBUTE,
  replaceMatrixUserIdsWithDisplayNames,
  sanitizeHtml,
  useMarkdownHtml,
  usePanelPresence,
  useScreenSize,
  useThemeKind,
  useThemeName,
  useThemePalette,
  type PanelMotion,
  type PanelPresence,
  type PanelRegistration,
  type ThemeName,
  type ThemePalette,
} from './ui';

// The test setup stands folds' plain components in for the glass ones; compare the real modules.
vi.unmock('../app/ui/glass/GlassPrimitives');

afterEach(() => {
  cleanup();
  delete document.documentElement.dataset.themeKind;
  delete document.documentElement.dataset.themeName;
});

describe('@mindroom/client-sdk/ui', () => {
  it('accepts an optional SheetActions layout for stacked confirmations', () => {
    expectTypeOf<ui.SheetActionsProps['layout']>().toEqualTypeOf<
      'inline' | 'stacked' | undefined
    >();
  });

  it('accepts a DateField name only in native field mode', () => {
    type NamedDate = {
      ariaLabel: string;
      value: string;
      onChange: (value: string) => void;
      name: string;
    };
    expectTypeOf<NamedDate>().toExtend<ComponentProps<typeof ui.DateField>>();
    expectTypeOf<NamedDate & { variant: 'field' }>().toExtend<ui.DateFieldProps>();
    expectTypeOf<NamedDate & { variant: 'popover' }>().not.toExtend<ui.DateFieldProps>();
  });

  it('defaults SDK glass actions to non-submit buttons without changing links or explicit types', () => {
    const submit = vi.fn();
    const { getByLabelText, getByText } = render(
      <form
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <ui.IconButton aria-label="Expand" />
        <ui.Chip>Choose</ui.Chip>
        <ui.MenuItem>Open</ui.MenuItem>
        <ui.Chip as="a" href="/notes">
          View notes
        </ui.Chip>
        <ui.IconButton aria-label="Save" type="submit" />
      </form>
    );
    for (const button of [getByLabelText('Expand'), getByText('Choose'), getByText('Open')]) {
      expect(button.closest('button')?.getAttribute('type')).toBe('button');
      fireEvent.click(button);
    }
    expect(submit).not.toHaveBeenCalled();
    const link = getByText('View notes').closest('a');
    expect(link?.getAttribute('href')).toBe('/notes');
    expect(link?.hasAttribute('type')).toBe(false);
    fireEvent.click(getByLabelText('Save'));
    expect(submit).toHaveBeenCalledOnce();
  });

  it("is the app's own components, not copies, so a plugin's menus, dialogs and rows look like the app's", () => {
    expectTypeOf({ variant: 'Surface', size: '300' } as const).toExtend<
      ComponentProps<typeof ui.Line>
    >();
    const app = {
      ActionDialog,
      BottomSheet,
      Button,
      Chip,
      Checkbox,
      ChoiceMenu,
      DateField,
      DialogCloseButton,
      FormSheet,
      InlineEditableText,
      Line,
      MemberPicker,
      MenuItem,
      MenuSwitchEntry,
      Modal,
      ModalLayer,
      MultiSelect,
      NativeSelect,
      PropertyList,
      PropertyRow,
      SectionLabel,
      Select,
      SheetActions,
      SheetScrollArea,
      Surface,
      Switch,
      TextAreaField,
      TextField,
      Dialog,
      Header,
      IconButton,
      IconTooltip,
      Menu,
      MenuEntry,
      MenuGroup,
      NavButton,
      NavItem,
      NavItemContent,
      PopOut,
      saveFile: appSaveFile,
    };
    const text = [
      'MarkdownContent',
      'replaceMatrixUserIdsWithDisplayNames',
      'sanitizeHtml',
      'useMarkdownHtml',
    ];
    const ownSurface = [
      'PINCH_CHROME_ATTRIBUTE',
      'PINCH_SURFACE_ATTRIBUTE',
      'pdfFrameUrl',
      'usePinchSurface',
      'useScreenSize',
      'useThemeKind',
      'useThemeName',
      'useThemePalette',
    ];
    const panelMotion = ['animatePanel', 'usePanelPresence'];
    // The SDK only grows: a name a plugin imports never goes.
    expect(Object.keys(ui).sort()).toEqual(
      [...Object.keys(app), ...text, ...ownSurface, ...panelMotion].sort()
    );
    Object.entries(app).forEach(([name, component]) => {
      expect(ui[name as keyof typeof ui], name).toBe(component);
    });
    // The page zoom leaves a pinch over an element with this attribute alone.
    expect(PINCH_SURFACE_ATTRIBUTE).toBe(APP_PINCH_SURFACE_ATTRIBUTE);
    // And one over chrome inside it to the page zoom.
    expect(PINCH_CHROME_ATTRIBUTE).toBe(APP_PINCH_CHROME_ATTRIBUTE);
    // The page zoom hands a surface of this hook its pinches.
    expect(ui.usePinchSurface).toBe(appUsePinchSurface);
    expectTypeOf(useThemeName).returns.toEqualTypeOf<ThemeName>();
    expectTypeOf(useThemePalette).returns.toEqualTypeOf<ThemePalette>();
  });
});

/** The elements of `html`, as a plugin that sets it as an element's inner HTML gets them. */
const elementsOf = (html: string) => {
  const element = document.createElement('div');
  element.innerHTML = html;
  return element;
};

// Raw HTML inside a line, which the Markdown renderer passes on as it is.
const UNSAFE =
  'Hi <script>alert(1)</script><img src="mxc://example.org/cat" onerror="alert(2)">' +
  ' <a href="javascript:alert(3)">open</a>';

/** Whether `html` is free of the script, the handler and the script link of `UNSAFE`. */
const expectSafe = (html: string) => {
  const element = elementsOf(html);
  expect(element.querySelector('script')).toBeNull();
  expect(element.querySelector('[onerror]')).toBeNull();
  expect(html).not.toMatch(/javascript:/i);
  // What is safe stays: the text, the image and the link's text.
  expect(element.textContent).toContain('Hi');
  expect(element.querySelector('img')?.getAttribute('src')).toBe('mxc://example.org/cat');
  expect(element.textContent).toContain('open');
};

describe('useMarkdownHtml', () => {
  const MARKDOWN = '# Plan\n\n- one\n- `two`\n\nSee [the docs](https://example.org/docs).';

  it("renders the HTML the app's reasoning shows on first display", () => {
    const renders: (string | undefined)[] = [];
    renderHook(() => {
      const html = useMarkdownHtml(MARKDOWN);
      renders.push(html);
      return html;
    });
    const [firstHtml] = renders;
    expect(firstHtml).toBeDefined();
    const shown = elementsOf(firstHtml ?? '');
    expect(shown.querySelector('h1')?.textContent).toBe('Plan');
    expect([...shown.querySelectorAll('li')].map((item) => item.textContent)).toEqual([
      'one',
      'two',
    ]);
    expect(shown.querySelector('li code')?.textContent).toBe('two');
    expect(shown.querySelector('a')?.getAttribute('href')).toBe('https://example.org/docs');

    // The app's reasoning, once its bulb is open, shows the same elements for the same Markdown.
    const { getByRole } = render(
      <ReplyReasoning
        content={{ 'io.mindroom.reasoning': { text: MARKDOWN } }}
        html={undefined}
        htmlReactParserOptions={{}}
      >
        {(wrapBody) => wrapBody(null)}
      </ReplyReasoning>
    );
    fireEvent.click(getByRole('button', { name: 'Thought' }));
    const heading = getByRole('heading', { level: 1, name: 'Plan' });
    expect(heading.parentElement?.innerHTML).toBe(shown.innerHTML);
  });

  it('drops scripts, event handlers and script links', () => {
    const { result } = renderHook(() => useMarkdownHtml(UNSAFE));
    expectSafe(result.current ?? '');
  });

  it("keeps the link schemes the deployment adds, as the app's timeline does", () => {
    const config = { messageRendering: { additionalAllowedUriSchemes: ['obsidian'] } };
    const link = (wrapper?: (props: { children: ReactNode }) => ReactNode) => {
      const { result } = renderHook(() => useMarkdownHtml('[note](obsidian://vault/x)'), {
        wrapper,
      });
      return elementsOf(result.current ?? '').querySelector('a');
    };
    expect(link()?.hasAttribute('href')).toBe(false);
    const configured = link(({ children }) => (
      <ClientConfigProvider value={config}>{children}</ClientConfigProvider>
    ));
    expect(configured?.getAttribute('href')).toBe('obsidian://vault/x');
  });

  it("keeps an https image only through the plugin's imageSource", () => {
    const IMAGE = '![a](https://x.example/a.png)';
    const image = (options?: Parameters<typeof useMarkdownHtml>[1]) => {
      const { result } = renderHook(() => useMarkdownHtml(IMAGE, options));
      expect(result.current).toBeDefined();
      return elementsOf(result.current ?? '').querySelector('img');
    };
    expect(image()).toBeNull();
    const kept = image({ imageSource: (src) => src });
    expect(kept?.getAttribute('src')).toBe('https://x.example/a.png');
    expect(kept?.getAttribute('alt')).toBe('a');
  });

  it('renders the Markdown after an inline <title> as HTML, the tag as text', () => {
    const { result } = renderHook(() =>
      useMarkdownHtml('Set the <title> of `index.html`\n\n- **one**')
    );
    const shown = elementsOf(result.current ?? '');
    expect(shown.querySelector('p')?.textContent).toBe('Set the <title> of index.html');
    expect(shown.querySelector('code')?.textContent).toBe('index.html');
    expect(shown.querySelector('li strong')?.textContent).toBe('one');
  });

  it('keeps line-start HTML comments escaped by default and strips them with commonMarkHtml', () => {
    const md = '<!-- note -->\n**after**';
    const { result, rerender } = renderHook(
      ({ commonMarkHtml }: { commonMarkHtml?: boolean }) =>
        useMarkdownHtml(md, commonMarkHtml === undefined ? undefined : { commonMarkHtml }),
      { initialProps: { commonMarkHtml: undefined as boolean | undefined } }
    );
    expect(elementsOf(result.current ?? '').textContent).toContain('<!-- note -->');

    rerender({ commonMarkHtml: true });
    const shown = elementsOf(result.current ?? '');
    expect(shown.textContent?.trim()).toBe('after');
    expect(shown.querySelector('strong')?.textContent).toBe('after');
  });

  it('strips block, multiline, inline and empty HTML comments while keeping code, lists, paragraphs and XSS safety', () => {
    const md = [
      '<!-- block -->',
      '<!-- first line',
      'second line -->',
      '<!-->',
      '<!--->',
      'Before <!-- inline --> after.',
      '',
      'First.',
      '<!-- split -->',
      'Second.',
      '',
      '- one',
      '  <!-- item note -->',
      '- two',
      '',
      '```html',
      '<!-- fenced -->',
      '```',
      '',
      '- Example:',
      '    ~~~html',
      '    <!-- list-indented -->',
      '    ~~~',
      '',
      'Inline `<!-- span -->` code.',
      '',
      '    <!-- indented -->',
      '',
      '<!-- <script>alert(1)</script> -->',
      '**safe**',
      '',
      '<!-- after-close --><script>alert(2)</script>',
    ].join('\n');

    const { result } = renderHook(() => useMarkdownHtml(md, { commonMarkHtml: true }));
    const html = result.current ?? '';
    const shown = elementsOf(html);

    expect(html).not.toContain('<!--');
    expect(shown.textContent).not.toMatch(
      /block|first line|inline|split|item note|after-close|alert\(1\)/
    );
    expect(shown.querySelector('script')).toBeNull();
    expect(shown.querySelector('strong')?.textContent).toBe('safe');

    const paragraphs = [...shown.querySelectorAll('p')].map((p) => p.textContent);
    expect(paragraphs).toContain('Before  after.');
    expect(paragraphs).toContain('First.');
    expect(paragraphs).toContain('Second.');

    const tightItems = [...shown.querySelectorAll('ul:first-of-type > li')];
    expect(tightItems.map((li) => li.textContent?.trim())).toEqual(['one', 'two']);
    expect(tightItems.every((li) => li.querySelector('p') === null)).toBe(true);

    const codeTexts = [...shown.querySelectorAll('code')].map((code) => code.textContent?.trim());
    expect(codeTexts).toEqual([
      '<!-- fenced -->',
      '<!-- list-indented -->',
      '<!-- span -->',
      '<!-- indented -->',
    ]);
  });
});

describe('MarkdownContent', () => {
  const TABLE =
    '<table><thead><tr><th>Commit</th></tr></thead><tbody><tr><td><code>ed6eed9</code></td></tr></tbody></table>';
  const client = createClient({ baseUrl: 'https://matrix.example', userId: '@me:matrix.example' });
  const inApp = ({ children }: { children: ReactNode }) => (
    <MatrixClientProvider value={client}>{children}</MatrixClientProvider>
  );

  it("draws a wide table in the timeline's scroll box, as a thread shows one", () => {
    vi.spyOn(HTMLElement.prototype, 'scrollWidth', 'get').mockReturnValue(800);
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(300);
    const { getByRole } = render(<MarkdownContent html={TABLE} />, { wrapper: inApp });
    const box = getByRole('region', { name: 'Scrollable table' });
    expect(box.tabIndex).toBe(0);
    expect(box.querySelector('table td code')?.textContent).toBe('ed6eed9');
    vi.restoreAllMocks();
  });

  it("keeps the https images the plugin's imageSource kept, and hands its element to a ref", () => {
    const ref = createRef<HTMLDivElement>();
    const { container } = render(
      <MarkdownContent
        ref={ref}
        className="body"
        html='<p><img src="https://x.example/a.png" alt="a"></p>'
      />,
      { wrapper: inApp }
    );
    expect(ref.current).toBe(container.firstChild);
    expect(ref.current?.className).toBe('body');
    expect(ref.current?.querySelector('img')?.getAttribute('src')).toBe('https://x.example/a.png');
  });

  it("shows an mxc: image of text that is not Matrix's as its alt text, unless the plugin asks", () => {
    const html = '<p><img src="mxc://evil.example/abc" alt="x"></p>';
    const plain = render(<MarkdownContent html={html} />, { wrapper: inApp });
    expect(plain.container.querySelector('img')).toBeNull();
    expect(plain.container.textContent).toBe('x');
    plain.unmount();
    const matrix = render(<MarkdownContent html={html} mxcImages />, { wrapper: inApp });
    expect(matrix.container.querySelector('img')?.getAttribute('src')).toContain(
      'evil.example/abc'
    );
  });

  it('puts the HTML in as it is outside the app, as on a fixture page', () => {
    const { container } = render(<MarkdownContent html={TABLE} />);
    expect(container.querySelector('div > table td code')?.textContent).toBe('ed6eed9');
  });

  it('keeps React RefAttributes in its public prop type', () => {
    const props: ComponentProps<typeof MarkdownContent> = { key: 'markdown', html: '<p>hi</p>' };
    const optionalRef: Ref<HTMLDivElement> | undefined = undefined;
    expectTypeOf<ComponentProps<typeof MarkdownContent>>().toExtend<
      RefAttributes<HTMLDivElement>
    >();
    const { container } = render(<MarkdownContent html={props.html} ref={optionalRef} />);
    expect(container.querySelector('p')?.textContent).toBe('hi');
  });

  it('isolates footnote IDs and navigation between independent MarkdownContent documents', () => {
    const scrollIntoView = vi.fn();
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      configurable: true,
      writable: true,
      value: scrollIntoView,
    });
    const doc = (text: string, detail: string) =>
      sanitizeHtml(
        `<p>${text}<sup class="footnote-ref"><a href="#fn1" id="fnref1">[1]</a></sup></p>` +
          `<hr class="footnotes-sep"><section class="footnotes"><ol class="footnotes-list">` +
          `<li id="fn1" class="footnote-item"><p>${detail} <a href="#fnref1" class="footnote-backref">↩︎</a></p></li>` +
          `</ol></section>`
      );
    const { container } = render(
      <>
        <MarkdownContent className="doc-1" html={doc('First', 'Detail one.')} />
        <MarkdownContent className="doc-2" html={doc('Second', 'Detail two.')} />
      </>,
      { wrapper: inApp }
    );

    const doc1Item = container.querySelector<HTMLLIElement>('.doc-1 li.footnote-item')!;
    const doc2Item = container.querySelector<HTMLLIElement>('.doc-2 li.footnote-item')!;
    const doc1Ref = container.querySelector<HTMLAnchorElement>('.doc-1 sup.footnote-ref a')!;
    const doc2Ref = container.querySelector<HTMLAnchorElement>('.doc-2 sup.footnote-ref a')!;

    expect(doc1Item.id).not.toBe('fn1');
    expect(doc2Item.id).not.toBe('fn1');
    expect(doc1Item.id).not.toBe(doc2Item.id);
    expect(doc1Ref.id).not.toBe(doc2Ref.id);

    expect(fireEvent.click(doc2Ref)).toBe(false);
    expect(scrollIntoView).toHaveBeenCalledTimes(1);
    expect(scrollIntoView.mock.instances[0]).toBe(doc2Item);
    expect(document.activeElement).toBe(doc2Item);
    expect(document.activeElement).not.toBe(doc1Item);
    vi.restoreAllMocks();
  });
});

describe('sanitizeHtml', () => {
  it('drops scripts, event handlers and script links', () => {
    expectSafe(sanitizeHtml(UNSAFE));
  });
});

describe('replaceMatrixUserIdsWithDisplayNames', () => {
  const ROOM = '!lobby:example.org';
  const ADA = '@ada:example.org';

  /** A room whose members have these names, by user ID. */
  const roomWith = (names: Record<string, string>) => {
    const client = createClient({ baseUrl: 'https://example.org', userId: ADA });
    const room = new Room(ROOM, client, ADA);
    room.currentState.setStateEvents(
      Object.entries(names).map(
        ([userId, displayname]) =>
          new MatrixEvent({
            type: 'm.room.member',
            room_id: ROOM,
            sender: userId,
            state_key: userId,
            content: { membership: KnownMembership.Join, displayname },
          })
      )
    );
    return room;
  };

  it("names the room's members, also before punctuation, and leaves other IDs", () => {
    const room = roomWith({ [ADA]: 'Ada Lovelace' });
    expect(
      replaceMatrixUserIdsWithDisplayNames(room, `Ask ${ADA} or ${ADA}. Not @bob:example.org.`)
    ).toBe('Ask Ada Lovelace or Ada Lovelace. Not @bob:example.org.');
  });

  it('gives a shared name with its user ID, which shows so in Markdown', () => {
    const room = roomWith({ [ADA]: 'Ada', '@ada2:example.org': 'Ada' });
    const named = replaceMatrixUserIdsWithDisplayNames(room, `Ask ${ADA}.`);
    // The user ID keeps its own direction beside a name in any script (U+2066 to U+2069).
    expect(named).toBe(`Ask Ada (\u2066${ADA}\u2069).`);
    const { result } = renderHook(() => useMarkdownHtml(named));
    expect(elementsOf(result.current ?? '').textContent?.trim()).toBe(named);
  });
});

describe('useThemeKind', () => {
  it('is light or dark as the app applies its theme, and follows a switch', () => {
    act(() => applyAppTheme(LightTheme));
    const { result } = renderHook(() => useThemeKind());
    expect(result.current).toBe('light');

    act(() => applyAppTheme(DarkTheme));
    expect(result.current).toBe('dark');

    act(() => applyAppTheme(LightTheme));
    expect(result.current).toBe('light');
  });
});

describe('useThemeName', () => {
  it('reads the active theme when the plugin mounts', () => {
    applyAppTheme(SilverTheme);
    expect(renderHook(useThemeName).result.current).toBe('silver');
  });

  it.each([
    { initial: LightTheme, next: SilverTheme },
    { initial: DarkTheme, next: MidnightTheme },
  ])('follows a same-kind switch from $initial.name to $next.name', ({ initial, next }) => {
    applyAppTheme(initial);
    const { result } = renderHook(useThemeName);
    expect(result.current).toBe(initial.name);

    act(() => applyAppTheme(next));
    expect(result.current).toBe(next.name);
  });

  it('follows a switch between light and dark themes', () => {
    applyAppTheme(SilverTheme);
    const { result } = renderHook(useThemeName);

    act(() => applyAppTheme(MidnightTheme));
    expect(result.current).toBe('midnight');

    act(() => applyAppTheme(SilverTheme));
    expect(result.current).toBe('silver');
  });

  it('defaults to light when neither theme mark is set', () => {
    expect(renderHook(useThemeName).result.current).toBe('light');
  });

  describe.each(['light', 'dark'])('with %s theme kind', (kind) => {
    it.each([undefined, 'unknown-theme', '', 'toString'])(
      'falls back to the kind when the name is %j',
      (name) => {
        const { dataset } = document.documentElement;
        dataset.themeKind = kind;
        if (name !== undefined) dataset.themeName = name;

        expect(renderHook(useThemeName).result.current).toBe(kind);
      }
    );
  });
});

describe('useThemePalette', () => {
  const applyNamedTheme = (name: ThemeName) => {
    const theme = getThemeById(`${name}-theme`);
    if (!theme) throw new Error(`Missing theme: ${name}`);
    applyAppTheme(theme);
  };

  it.each(ALL_THEME_NAMES)('returns the frozen %s palette as resolved hex colours', (name) => {
    applyNamedTheme(name);
    const { result } = renderHook(useThemePalette);
    const palette = result.current;
    const fields = [
      'background',
      'surface',
      'surfaceVariant',
      'surfaceHover',
      'surfaceActive',
      'surfaceLine',
      'onSurface',
      'primary',
      'primaryHover',
      'onPrimary',
      'primaryContainer',
      'onPrimaryContainer',
    ] as const satisfies readonly (keyof ThemePalette)[];

    expect(Object.isFrozen(palette)).toBe(true);
    expect(Object.keys(palette).sort()).toEqual([...fields].sort());
    fields.forEach((field) => expect(palette[field], field).toMatch(/^#[\da-f]{6}$/i));
    expect(palette.background).toBe(pageColors[name]);
    expect(palette.primary).toBe(primaryColors[name]);
  });

  it.each([
    { initial: 'sakura', next: 'matcha' },
    { initial: 'light', next: 'tokyoNight' },
  ] as const)('follows a switch from $initial to $next', ({ initial, next }) => {
    applyNamedTheme(initial);
    const { result } = renderHook(useThemePalette);
    expect(result.current).toBe(themePalettes[initial]);

    act(() => applyNamedTheme(next));
    expect(result.current).toBe(themePalettes[next]);
  });

  describe.each(['light', 'dark'] as const)('with %s theme kind', (kind) => {
    it.each([undefined, 'toString'])('falls back to the kind when the name is %j', (name) => {
      const { dataset } = document.documentElement;
      dataset.themeKind = kind;
      if (name !== undefined) dataset.themeName = name;

      expect(renderHook(useThemePalette).result.current).toBe(themePalettes[kind]);
    });
  });

  it('updates the palette across same-ID custom changes, with a built-in name for compatibility', () => {
    const make = (accent: string) =>
      resolveDeploymentThemes({
        customTheme: {
          dark: true,
          palette: { Primary: { Main: accent } },
        },
      }).customTheme;
    const first = make('#abc');
    const next = make('#bcd');
    if (!first || !next) throw new Error('Expected valid custom themes');
    applyAppTheme(first);
    const { result } = renderHook(() => ({ name: useThemeName(), palette: useThemePalette() }));
    expectTypeOf(result.current.name).toEqualTypeOf<ThemeName>();
    expect(result.current.name).toBe('dark');
    expect(result.current.palette).toBe(first.themePalette);

    act(() => applyAppTheme(next));
    expect(result.current.name).toBe('dark');
    expect(result.current.palette).toBe(next.themePalette);
    expect(result.current.palette.primary).toBe('#BBCCDD');

    act(() => applyAppTheme(DarkTheme));
    expect(result.current.palette).toBe(themePalettes.dark);
    document.documentElement.dataset.themeName = 'custom';
    expect(renderHook(useThemePalette).result.current).toBe(themePalettes.dark);
  });

  it('refreshes the neutral reading palette when only the workspace accent changes', async () => {
    const { resolveAppTheme } = await import('../app/theme/useTheme');
    const { DEFAULT_SETTINGS } = await import('../app/preferences/settings');
    const { readCanvasTheme } = await import('../app/messages/canvas/canvasTheme');
    const apply = (primary: string) =>
      applyAppTheme(
        resolveAppTheme(
          DEFAULT_SETTINGS,
          resolveDeploymentThemes({
            defaultTheme: 'custom',
            customTheme: { palette: { Primary: { Main: primary } } },
          }),
          'light'
        )
      );
    apply('#006B00');
    const { result } = renderHook(() => ({ name: useThemeName(), palette: useThemePalette() }));
    expect(result.current.name).toBe('light');
    expect(result.current.palette.surfaceVariant).toBe('#EAEAEA');
    expect(result.current.palette.primary).toBe('#006b00');
    expect(readCanvasTheme('light').accent).toBe(result.current.palette.primary);
    act(() => apply('#800000'));
    expect(result.current.name).toBe('light');
    expect(result.current.palette.primary).toBe('#800000');
    expect(readCanvasTheme('light').accent).toBe(result.current.palette.primary);
    act(() => applyAppTheme(DarkTheme));
  });

  it('keeps the same palette across re-renders without a theme change', () => {
    applyNamedTheme('sakura');
    const { result, rerender } = renderHook(useThemePalette);
    const palette = result.current;
    rerender();
    expect(result.current).toBe(palette);
  });
});

describe('useScreenSize', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /** Measures the window as the app's root does, and provides it as the app does. */
  function App({ children }: { children: ReactNode }) {
    return <ScreenSizeProvider value={useAppScreenSize()}>{children}</ScreenSizeProvider>;
  }

  const resizeTo = (width: number) =>
    act(() => {
      vi.stubGlobal('innerWidth', width);
      window.dispatchEvent(new Event('resize'));
    });

  it("is the size the app lays out by, under the app's provider, and follows a resize", () => {
    vi.stubGlobal('innerWidth', 390);
    const { result } = renderHook(() => useScreenSize(), { wrapper: App });
    expect(result.current).toBe('Mobile');

    resizeTo(900);
    expect(result.current).toBe('Tablet');

    resizeTo(1440);
    expect(result.current).toBe('Desktop');
  });

  it('is what the app provides, not a measure of its own', () => {
    vi.stubGlobal('innerWidth', 390);
    const { result } = renderHook(() => useScreenSize(), {
      wrapper: ({ children }) => <ScreenSizeProvider value="Tablet">{children}</ScreenSizeProvider>,
    });
    expect(result.current).toBe('Tablet');
  });
});

describe('pdfFrameUrl', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("is the app's PDF frame page under its base path, with the encoded object URL after #", () => {
    vi.stubGlobal('__APP_BASE_PATH__', '/mindroom/');
    const objectUrl = 'blob:https://chat.example.org/0b5e-4c1d';
    expect(pdfFrameUrl(objectUrl)).toBe(
      `/mindroom/pdf-frame.html#${encodeURIComponent(objectUrl)}`
    );
  });

  it("is the app's own, which its PDF viewer frames with", () => {
    expect(pdfFrameUrl).toBe(appPdfFrameUrl);
  });

  it.each(['https://chat.example.org/report.pdf', 'javascript:alert(1)'])(
    'is undefined for %s, which the app shows no PDF from',
    (url) => {
      expect(pdfFrameUrl(url)).toBeUndefined();
    }
  );
});

describe('usePanelPresence', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** The panel's place as it last rendered, the last registration with it, and what makes it fail. */
  let place: PanelPresence | undefined;
  let registration: PanelRegistration | undefined;
  let fail: (() => void) | undefined;

  /** An own-frame panel that moves: it registers with its place. */
  function MovingCard() {
    const presence = usePanelPresence();
    const [failed, setFailed] = useState(false);
    place = presence;
    fail = () => setFailed(true);
    const register = presence?.register;
    useLayoutEffect(() => {
      registration = register?.();
      return registration;
    }, [register]);
    if (failed) throw new Error('Example card failed');
    return <p>Example card</p>;
  }

  /** The room's panel place holding a plugin's panel with `frame: 'own'`, as the room renders it. */
  const renderPlace = (Component: ComponentType<{ roomId: string }>) => {
    place = undefined;
    const panel = { tag: 'example@1.0.0', label: 'Card', Component, frame: 'own' as const };
    /** Shows the panel under the key `open`, or none. */
    function Place({ open }: { open?: string }) {
      const card = open && (
        <PluginSidePanel
          key={open}
          panel={{ ...panel, id: `example/${open}` }}
          roomId="!lobby:example.org"
          request={undefined}
          onClose={() => undefined}
        />
      );
      return <>{usePanelSlot(card || undefined)}</>;
    }
    const view = render(<Place />);
    return { ...view, setOpen: (open?: string) => view.rerender(<Place open={open} />) };
  };

  it("is the app's own, which the room's panels move with", () => {
    expect(usePanelPresence).toBe(appUsePanelPresence);
    expect(ui.animatePanel).toBe(appAnimatePanel);
    expectTypeOf(ui.animatePanel).returns.toEqualTypeOf<PanelMotion | undefined>();
  });

  it('tells an own-frame panel that registers that it opens and closes, and keeps it until done', () => {
    const { container, setOpen } = renderPlace(MovingCard);
    setOpen('card');
    expect(place?.phase).toBe('enter');
    setOpen();
    expect(place?.phase).toBe('exit');
    expect(container.textContent).toBe('Example card');
    act(() => place?.done());
    expect(container.textContent).toBe('');
  });

  it('removes an own-frame panel that does not register at once, as without motion', () => {
    const { container, setOpen } = renderPlace(() => <p>Example card</p>);
    setOpen('card');
    expect(container.textContent).toBe('Example card');
    setOpen();
    expect(container.textContent).toBe('');
  });

  it('keeps the next own-frame panel until it is done when one swapped out mid-exit finishes moving', () => {
    const { container, setOpen } = renderPlace(MovingCard);
    setOpen('first');
    setOpen();
    const firstDone = registration?.done;
    setOpen('second');
    setOpen();
    expect(place?.phase).toBe('exit');
    // The first card's motion ends only now, after the second card started to close.
    act(() => firstDone?.());
    expect(container.textContent).toBe('Example card');
    act(() => registration?.done());
    expect(container.textContent).toBe('');
  });

  it('empties the place when the panel fails as it moves out, and opens it again', () => {
    // React and the panel's boundary log the failure.
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { container, setOpen } = renderPlace(MovingCard);
    setOpen('card');
    setOpen();
    act(() => fail?.());
    expect(container.textContent).toBe('');
    setOpen('card');
    expect(container.textContent).toBe('Example card');
    expect(place?.phase).toBe('enter');
  });
});
