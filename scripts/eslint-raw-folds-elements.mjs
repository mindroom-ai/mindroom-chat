const controlTags = new Set(['button', 'input', 'select', 'textarea', 'dialog']);

// Look through inline alternatives and TypeScript wrappers, not through arbitrary value flow.
function isControl(node, allowedTag = null) {
  const isRestrictedTag = (tag) => tag !== allowedTag && controlTags.has(tag);
  switch (node?.type) {
    case 'Literal':
      return isRestrictedTag(node.value);
    case 'TemplateLiteral':
      return node.expressions.length === 0 && isRestrictedTag(node.quasis[0]?.value.cooked);
    case 'ConditionalExpression':
      return isControl(node.consequent, allowedTag) || isControl(node.alternate, allowedTag);
    case 'LogicalExpression':
      return (
        isControl(node.right, allowedTag) ||
        (node.operator !== '&&' && isControl(node.left, allowedTag))
      );
    case 'TSAsExpression':
    case 'TSNonNullExpression':
    case 'TSSatisfiesExpression':
    case 'TSTypeAssertion':
      return isControl(node.expression, allowedTag);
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
          const foldsImport = binding.defs.find(
            (def) => def.type === 'ImportBinding' && def.parent.source.value === 'folds'
          )?.node;
          if (foldsImport) {
            // The named Folds Button still implements buttons in this phase, not raw fields.
            const imported = foldsImport.type === 'ImportSpecifier' ? foldsImport.imported : null;
            const isButton = (imported?.name ?? imported?.value) === 'Button';
            if (!isButton || isControl(value, 'button')) {
              context.report({ node, message: context.options[0] });
            }
          }
          return;
        }
      },
    };
  },
};
