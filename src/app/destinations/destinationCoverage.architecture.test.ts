import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import * as ts from 'typescript';
import { APP_PAGE_DESTINATIONS } from './destinationDefinitions';
import { NON_NAVIGABLE_UI_EXCLUSIONS } from './nonNavigableExclusions';
import { resolveDestination } from './destinationRegistry';
import * as paths from '../routes/paths';
import { AUTH_PAGE_PATHS } from '../routes/brandedRoutes';

const root = new URL('../', import.meta.url);
const source = (path: string) => readFileSync(new URL(path, root), 'utf8');
const appFiles = (dir: string): string[] =>
  readdirSync(new URL(dir, root), { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory() && !entry.name.startsWith('_') && !entry.name.startsWith('test'))
      return appFiles(`${path}/`);
    return entry.isFile() && /\.tsx?$/.test(entry.name) && !/\.test[.]/.test(entry.name)
      ? [path]
      : [];
  });

/** Existing renderer atoms, not a second list of discoverable destinations. */
const overlayBindings = {
  settingsModalAtom: 'settings',
  createRoomModalAtom: 'dialog/create-room',
  createSpaceModalAtom: 'dialog/create-space',
  desktopAccessModalAtom: 'dialog/desktop-access',
  roomDestinationDialogAtom: 'room/dialog/pins',
  roomSchedulesDialogAtom: 'room/dialog/schedules',
  roomTriggersDialogAtom: 'room/dialog/triggers',
  subagentsPanelAtom: 'room/panel/subagents',
  workflowRunPanelAtom: 'room/panel/workflow',
  roomSettingsAtom: 'room/settings',
  commandPaletteOpenAtom: 'dialog/command-palette',
  shortcutHelpOpenAtom: 'dialog/shortcuts',
  helpMenuOpenAtom: 'menu/help',
  tourAtom: 'dialog/tour',
} as const;

describe('registered UI destinations', () => {
  it('requires every router path to have a destination or an explicit non-linkable reason', () => {
    const file = ts.createSourceFile(
      'Router.tsx',
      source('shell/Router.tsx'),
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TSX
    );
    const routes = new Set<string>([paths.CONNECTIONS_PATH, paths.CONNECTIONS_ALIAS_PATH]);
    const routePath = (expr: ts.Expression) => {
      if (ts.isIdentifier(expr)) {
        if (expr.text === 'path') {
          let owner: ts.Node = expr;
          while (owner.parent && !ts.isArrowFunction(owner)) owner = owner.parent;
          const call = owner.parent;
          if (
            call &&
            ts.isCallExpression(call) &&
            call.expression.getText(file) === '[CONNECTIONS_PATH, CONNECTIONS_ALIAS_PATH].map'
          )
            return paths.CONNECTIONS_PATH;
        }
        return (paths as Record<string, string>)[expr.text];
      }
      if (
        ts.isPropertyAccessExpression(expr) &&
        expr.expression.getText(file) === 'AUTH_PAGE_PATHS'
      )
        return (AUTH_PAGE_PATHS as Record<string, string>)[expr.name.text];
      return undefined;
    };
    const scan = (node: ts.Node) => {
      if (ts.isJsxAttribute(node) && node.name.getText(file) === 'path') {
        const value = node.initializer;
        const path =
          value && ts.isStringLiteral(value)
            ? value.text
            : value && ts.isJsxExpression(value) && value.expression
              ? routePath(value.expression)
              : undefined;
        expect(path, node.getText(file)).toBeDefined();
        if (path) routes.add(path);
      }
      ts.forEachChild(node, scan);
    };
    scan(file);
    const excluded = Object.keys(NON_NAVIGABLE_UI_EXCLUSIONS.routes);
    const offered = Object.values(APP_PAGE_DESTINATIONS).flatMap(({ path }) =>
      path ? [path] : []
    );
    expect([...routes].sort()).toEqual(
      [...new Set([...excluded, ...offered, paths.CONNECTIONS_PATH])].sort()
    );
  });

  it('classifies all overlay atoms and prevents parallel portal path builders', () => {
    const discovered = new Set<string>();
    for (const file of appFiles('./')) {
      const text = source(file);
      if (file !== 'destinations/destinationRegistry.ts' && file !== 'routes/pathUtils.ts') {
        expect(text, file).not.toMatch(/\bgetConnectionsPath\s*\(/);
      }
      for (const [, name] of text.matchAll(
        /\bconst (\w+(?:Overlay|Modal|Dialog|Panel|Sheet)\w*Atom)\s*=\s*atom\b/g
      )) {
        if (name) discovered.add(name);
      }
    }
    const classified = [
      ...Object.keys(overlayBindings).filter((name) =>
        /Overlay|Modal|Dialog|Panel|Sheet/.test(name)
      ),
      ...Object.keys(NON_NAVIGABLE_UI_EXCLUSIONS.atoms),
    ];
    expect([...discovered].sort()).toEqual(classified.sort());
    for (const id of Object.values(overlayBindings))
      expect(resolveDestination(id), id).toMatchObject({ ok: true });
  });

  it('keeps feature opens in the runner and their existing renderer owners', () => {
    const runner = 'shell/DestinationNavigatorProvider.tsx';
    const owners: Record<keyof typeof overlayBindings, readonly string[]> = {
      createRoomModalAtom: [runner, 'navigation/useCreateRoomModal.ts'],
      createSpaceModalAtom: [runner, 'navigation/useCreateSpaceModal.ts'],
      // The desktop settings renderer also resumes an in-progress local permission flow.
      desktopAccessModalAtom: [
        runner,
        'desktop-access/ThisMacDesktopAccessSections.tsx',
        'desktop-access/DesktopAccessModalDialog.tsx',
      ],
      roomDestinationDialogAtom: [
        'navigation/roomDestinationDialogs.ts',
        'room/RoomViewHeader.tsx',
        'room/RoomDestinationDialogs.tsx',
      ],
      subagentsPanelAtom: ['navigation/subagentsPanel.ts'],
      workflowRunPanelAtom: ['navigation/workflowPanel.ts'],
      shortcutHelpOpenAtom: [runner, 'shell/shortcuts/ShortcutRoot.tsx'],
      helpMenuOpenAtom: [runner, 'sidebar/rail/HelpTab.tsx'],
      tourAtom: [runner, 'tour/TourRenderer.tsx'],
      settingsModalAtom: ['navigation/settingsModal.ts', 'settings/SettingsModalRenderer.tsx'],
      roomSettingsAtom: ['navigation/roomSettingsState.ts', 'navigation/useRoomSettingsState.ts'],
      commandPaletteOpenAtom: [
        'shell/DestinationNavigatorProvider.tsx',
        'command-palette/CommandPaletteRenderer.tsx',
      ],
      roomTriggersDialogAtom: ['navigation/roomDestinationDialogs.ts', 'room/RoomViewHeader.tsx'],
      roomSchedulesDialogAtom: ['navigation/roomDestinationDialogs.ts', 'room/RoomViewHeader.tsx'],
    };
    for (const file of appFiles('./')) {
      const text = source(file);
      for (const [name, ownerFiles] of Object.entries(owners)) {
        if (ownerFiles.includes(file)) continue;
        const opening = new RegExp(
          `(?:use(?:Set)?Atom\\(\\s*${name}\\b|\\.set\\(\\s*${name}\\s*,(?!\\s*undefined\\b))`
        );
        expect(
          text,
          `${file} writes ${name} outside the destination runner or its renderer`
        ).not.toMatch(opening);
      }
    }
  });
});
