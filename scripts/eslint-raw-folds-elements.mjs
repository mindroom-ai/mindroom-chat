const controlTags = new Set(['button', 'input', 'select', 'textarea', 'dialog']);

// Look through inline alternatives and TypeScript wrappers, not through arbitrary value flow.
function isControl(node) {
  switch (node?.type) {
    case 'Literal':
      return controlTags.has(node.value);
    case 'TemplateLiteral':
      return node.expressions.length === 0 && controlTags.has(node.quasis[0]?.value.cooked);
    case 'ConditionalExpression':
      return isControl(node.consequent) || isControl(node.alternate);
    case 'LogicalExpression':
      return isControl(node.right) || (node.operator !== '&&' && isControl(node.left));
    case 'TSAsExpression':
    case 'TSNonNullExpression':
    case 'TSSatisfiesExpression':
    case 'TSTypeAssertion':
      return isControl(node.expression);
    default:
      return false;
  }
}

// Folds layout is allowed, but a polymorphic layout element must not become a second control.
export const noRawFoldsElement = {
  meta: { type: 'problem', schema: [{ type: 'string' }] },
  create(context) {
    return {
      JSXOpeningElement(node) {
        if (node.name.type !== 'JSXIdentifier') return;
        const as = node.attributes.find(
          (attr) => attr.type === 'JSXAttribute' && attr.name.name === 'as'
        );
        const value =
          as?.value?.type === 'JSXExpressionContainer' ? as.value.expression : as?.value;
        if (!isControl(value)) return;
        for (let scope = context.sourceCode.getScope(node); scope; scope = scope.upper) {
          const binding = scope.set.get(node.name.name);
          if (!binding) continue;
          const fromFolds = binding.defs.some(
            (def) => def.type === 'ImportBinding' && def.parent.source.value === 'folds'
          );
          if (fromFolds) context.report({ node, message: context.options[0] });
          return;
        }
      },
    };
  },
};
