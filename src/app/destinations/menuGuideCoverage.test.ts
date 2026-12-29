import { globSync, readFileSync } from 'node:fs';
import * as ts from 'typescript';
import { expect, it } from 'vitest';
import { agentGuides } from './agentGuides';
import { NO_MENU_GUIDE } from './menuGuideExclusions';

const root = new URL('../', import.meta.url);
const menus =
  /^(MenuEntry|MenuSwitchEntry|MenuDialogItem|ComposerRadioMenuEntry|MenuRadioItem|CollapsibleMenuChoices)$/;
const producers =
  /^(room\/(roomActions|roomHeaderActions|RoomActionsMenu|RoomViewHeader)|threads\/(ThreadActionsMenu(Content)?|ThreadBannerChrome|overview\/CompactThreadActionsMenu)|spaces\/lobby\/(HierarchyItemMenu|LobbyHeader))\.tsx$/;
const show = (node?: ts.Node) => node?.getText() ?? '';
const value = (node?: ts.Node) => (node && ts.isPropertyAssignment(node) ? node.initializer : node);
const literal = (node?: ts.Node) => (node && ts.isStringLiteral(node) ? node.text : undefined);

it('requires a guide or a reason for every menu label and built-in slash command', () => {
  const covered = new Set<string>();
  const guides = agentGuides(
    (key) => (covered.add(key), key),
    (id) => id
  );
  for (const command of guides.flatMap(({ answer }) => answer.match(/(?<=“|\s)\/[\w-]+/g) ?? []))
    covered.add(command);
  const seen = new Set<string>();
  const missing = new Set<string>();
  for (const path of globSync('**/*.{ts,tsx}', { cwd: root })) {
    if (/(^|\/)(destinations|test|__\w+__)\/|\.(test|spec)\./.test(path)) continue;
    const commands = path === 'composer/commands/useCommands.ts';
    const objects = producers.test(path);
    const text = readFileSync(new URL(path, root), 'utf8');
    if (
      !commands &&
      !objects &&
      !/MenuEntry|MenuSwitchEntry|MenuDialogItem|MenuRadioItem|CollapsibleMenuChoices|MenuItem/.test(
        text
      )
    )
      continue;
    const file = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
    const check = (expr: ts.Node, key?: string) => {
      const id = key ?? `${path}: ${show(expr)}`;
      seen.add(id);
      if (!covered.has(id) && !NO_MENU_GUIDE[id]?.trim())
        missing.add(key ? `No guide for ${path}: ${key}` : `Could not read label ${id}`);
    };
    const locals = new Map<string, ts.Node[]>();
    const labels: ts.Node[] = [];
    const save = (name: ts.Node, expr?: ts.Expression) => {
      if (ts.isIdentifier(name) && expr)
        locals.set(name.text, [...(locals.get(name.text) ?? []), expr]);
    };
    const scan = (node: ts.Node) => {
      if (ts.isVariableDeclaration(node)) save(node.name, node.initializer);
      if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken)
        save(node.left, node.right);
      if (ts.isJsxOpeningLikeElement(node) && menus.test(show(node.tagName))) {
        const label = node.attributes.properties.find(
          (p) => ts.isJsxAttribute(p) && show(p.name) === 'label'
        );
        labels.push(label && ts.isJsxAttribute(label) ? (label.initializer ?? label) : node);
      }
      const row = ts.isJsxElement(node) ? node.openingElement : node;
      if (
        ts.isJsxOpeningLikeElement(row) &&
        /^(Chip)?MenuItem$/.test(show(row.tagName)) &&
        !ts.isJsxOpeningElement(node)
      ) {
        const calls = (child: ts.Node) => {
          if (ts.isCallExpression(child) && show(child.expression) === 't') {
            const key = literal(child.arguments[0]);
            if (key !== undefined) check(child, key);
          }
          ts.forEachChild(child, calls);
        };
        calls(node);
      }
      if ((objects || commands) && ts.isObjectLiteralExpression(node)) {
        const field = (re: RegExp) =>
          node.properties.find((p) => re.test(literal(p.name) ?? show(p.name)));
        const label = field(/^label$/);
        if (label && field(/^(run|onSelect|destination)$/)) labels.push(value(label) ?? label);
        const owner = ts.isAsExpression(node.parent) ? node.parent.parent : node.parent;
        if (commands && ts.isVariableDeclaration(owner) && show(owner.name) === 'Command') {
          for (const prop of node.properties) slash(prop, literal(value(prop)));
        } else if (commands && literal(value(field(/^source$/))) === 'app') {
          const name = field(/^name$/);
          if (name && !ts.isShorthandPropertyAssignment(name)) slash(name, literal(value(name)));
        }
      }
      ts.forEachChild(node, scan);
    };
    const slash = (expr: ts.Node, name?: string) => check(expr, name && `/${name}`);
    // Only local aliases and conditionals are resolved; other syntax needs an explicit reason.
    const resolve = (node: ts.Node, translated = false, depth = 0): void => {
      if (ts.isJsxExpression(node) && node.expression) resolve(node.expression);
      else if (ts.isParenthesizedExpression(node)) resolve(node.expression, translated, depth);
      else if (ts.isConditionalExpression(node))
        for (const branch of [node.whenTrue, node.whenFalse]) resolve(branch, translated, depth);
      else if (ts.isCallExpression(node) && show(node.expression) === 't' && node.arguments[0])
        resolve(node.arguments[0], true, depth);
      else if (ts.isShorthandPropertyAssignment(node)) resolve(node.name, translated, depth);
      else if (ts.isIdentifier(node) && depth < 3 && locals.has(node.text))
        locals.get(node.text)?.forEach((expr) => resolve(expr, translated, depth + 1));
      else check(node, translated ? literal(node) : undefined);
    };
    scan(file);
    for (const label of labels) resolve(label);
  }
  expect(
    [...missing].sort(),
    'Use each label in agentGuides.ts or give a reason in menuGuideExclusions.ts'
  ).toEqual([]);
  expect(
    Object.keys(NO_MENU_GUIDE).filter((id) => !seen.has(id) || covered.has(id)),
    'Remove unused menu guide exclusions'
  ).toEqual([]);
});
