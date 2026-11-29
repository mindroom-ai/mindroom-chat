import { relative } from 'node:path';
import ts from 'typescript';
import { expect, it } from 'vitest';
import {
  parseSourceFile,
  REPO_ROOT,
  repoFile,
  walkProductionSources,
} from '../../../test/architecture';

it('never starts a Web Animation in production code', () => {
  const calls: string[] = [];
  for (const path of walkProductionSources(repoFile('src'))) {
    const file = parseSourceFile(path);
    const visit = (node: ts.Node) => {
      if (ts.isCallExpression(node)) {
        let member = node.expression;
        while (
          ts.isParenthesizedExpression(member) ||
          ts.isNonNullExpression(member) ||
          ts.isAsExpression(member) ||
          ts.isSatisfiesExpression(member) ||
          ts.isTypeAssertionExpression(member)
        )
          member = member.expression;
        if (
          (ts.isPropertyAccessExpression(member) && member.name.text === 'animate') ||
          (ts.isElementAccessExpression(member) &&
            ts.isStringLiteralLike(member.argumentExpression) &&
            member.argumentExpression.text === 'animate')
        ) {
          const { line } = file.getLineAndCharacterOfPosition(node.getStart(file));
          calls.push(`${relative(REPO_ROOT, path)}:${line + 1}`);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(file);
  }
  expect(calls).toEqual([]);
});
