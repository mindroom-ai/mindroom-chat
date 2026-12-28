import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import * as ts from 'typescript';
import { APP_PAGE_DESTINATIONS } from './destinationDefinitions';
import { NON_NAVIGABLE_UI_EXCLUSIONS } from './nonNavigableExclusions';
import { resolveDestination, type DestinationId } from './destinationRegistry';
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

const runner = 'shell/destinationDispatch.ts';
/** Existing renderer state, with a representative destination for each atom. */
const overlayBindings = {
  settingsModalAtom: {
    destination: 'settings',
    owners: ['navigation/settingsModal.ts', 'settings/SettingsModalRenderer.tsx'],
  },
  createRoomModalAtom: {
    destination: 'dialog/create-room',
    owners: [runner, 'navigation/useCreateRoomModal.ts'],
  },
  createSpaceModalAtom: {
    destination: 'dialog/create-space',
    owners: [runner, 'navigation/useCreateSpaceModal.ts'],
  },
  desktopAccessModalAtom: {
    destination: 'dialog/desktop-access',
    // Settings can resume a local flow, and the Room action can offer browser pairing or download.
    owners: [
      runner,
      'desktop-access/ThisMacDesktopAccessSections.tsx',
      'desktop-access/DesktopAccessModalDialog.tsx',
      'room/Room.tsx',
    ],
  },
  roomDestinationDialogAtom: {
    destination: 'room/dialog/pins',
    owners: ['navigation/roomDestinationDialogs.ts', 'room/RoomViewHeader.tsx'],
  },
  roomSchedulesDialogAtom: {
    destination: 'room/dialog/schedules',
    owners: ['navigation/roomDestinationDialogs.ts', 'room/RoomViewHeader.tsx'],
  },
  roomTriggersDialogAtom: {
    destination: 'room/dialog/triggers',
    owners: ['navigation/roomDestinationDialogs.ts'],
  },
  subagentsPanelAtom: {
    destination: 'room/panel/subagents',
    owners: ['navigation/subagentsPanel.ts'],
  },
  conversationPanelsAtom: {
    destination: 'room/panel/workflow',
    owners: ['navigation/conversationPanels.ts'],
  },
  workflowRunPanelAtom: {
    destination: 'room/panel/workflow',
    owners: ['navigation/workflowPanel.ts'],
  },
  roomSettingsAtom: {
    destination: 'room/settings',
    owners: ['navigation/roomSettingsState.ts', 'navigation/useRoomSettingsState.ts'],
  },
  commandPaletteOpenAtom: {
    destination: 'dialog/command-palette',
    owners: [runner, 'command-palette/CommandPaletteRenderer.tsx'],
  },
  shortcutHelpOpenAtom: {
    destination: 'dialog/shortcuts',
    owners: [runner, 'shell/shortcuts/ShortcutRoot.tsx'],
  },
  helpMenuOpenAtom: { destination: 'menu/help', owners: [runner, 'sidebar/rail/HelpTab.tsx'] },
  tourAtom: { destination: 'dialog/tour', owners: [runner, 'tour/TourRenderer.tsx'] },
} satisfies Record<string, { destination: DestinationId; owners: string[] }>;

describe('registered UI destinations', () => {
  it('requires every router path to have a destination or an explicit non-linkable reason', () => {
    const file = ts.createSourceFile(
      'Router.tsx',
      source('shell/Router.tsx'),
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TSX
    );
    const routes = new Set<string>();
    const routePaths = (expr: ts.Expression) => {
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
            return [paths.CONNECTIONS_PATH, paths.CONNECTIONS_ALIAS_PATH];
        }
        return [(paths as Record<string, string>)[expr.text]];
      }
      if (
        ts.isPropertyAccessExpression(expr) &&
        expr.expression.getText(file) === 'AUTH_PAGE_PATHS'
      )
        return [(AUTH_PAGE_PATHS as Record<string, string>)[expr.name.text]];
      return [];
    };
    const scan = (node: ts.Node) => {
      if (ts.isJsxAttribute(node) && node.name.getText(file) === 'path') {
        const value = node.initializer;
        const found =
          value && ts.isStringLiteral(value)
            ? [value.text]
            : value && ts.isJsxExpression(value) && value.expression
              ? routePaths(value.expression)
              : [];
        expect(found, node.getText(file)).not.toHaveLength(0);
        for (const path of found) {
          expect(path, node.getText(file)).toBeDefined();
          if (path) routes.add(path);
        }
      }
      ts.forEachChild(node, scan);
    };
    scan(file);
    const excluded = Object.keys(NON_NAVIGABLE_UI_EXCLUSIONS.routes);
    const offered = Object.values(APP_PAGE_DESTINATIONS).map(({ path }) => path);
    expect([...routes].sort()).toEqual([...excluded, ...offered, paths.CONNECTIONS_PATH].sort());
  });

  it('classifies all overlay atoms and prevents parallel portal path builders', () => {
    const discovered = new Set<string>();
    for (const file of appFiles('./')) {
      const text = source(file);
      if (file !== 'destinations/destinationRegistry.ts' && file !== 'routes/pathUtils.ts') {
        expect(text, file).not.toMatch(/\bgetConnectionsPath\s*\(/);
      }
      for (const [, name] of text.matchAll(/\bconst (\w+Atom)\s*=\s*atom\b/g)) {
        if (
          name &&
          (/Overlay|Modal|Dialog|Panel|Sheet/.test(name) || Object.hasOwn(overlayBindings, name))
        ) {
          discovered.add(name);
        }
      }
    }
    const classified = [
      ...Object.keys(overlayBindings),
      ...Object.keys(NON_NAVIGABLE_UI_EXCLUSIONS.atoms),
    ];
    expect([...discovered].sort()).toEqual(classified.sort());
    for (const { destination } of Object.values(overlayBindings))
      expect(resolveDestination(destination), destination).toMatchObject({ ok: true });
  });

  it('keeps feature opens in the runner and their existing renderer owners', () => {
    for (const file of appFiles('./')) {
      const text = source(file);
      for (const [name, { owners }] of Object.entries(overlayBindings)) {
        if (owners.includes(file)) continue;
        const opening = new RegExp(
          `(?:\\buse(?:Set)?Atom\\s*\\(\\s*${name}\\b|\\.set\\s*\\(\\s*${name}\\s*,(?!\\s*undefined\\b))`
        );
        expect(
          text,
          `${file} writes ${name} outside the destination runner or its renderer`
        ).not.toMatch(opening);
      }
    }
  });
});
