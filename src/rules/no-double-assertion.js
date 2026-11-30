const ASSERTIONS = new Set(['TSAsExpression', 'TSTypeAssertion']);

/**
 * Once `any` is banned, `value as unknown as Order` is the next way to make a type error go away: TypeScript accepts
 * any assertion through `unknown`. A single assertion is still checked against the value's type, so only the chain is reported.
 */
export default {
  meta: {
    type: 'problem',
    docs: {
      description: 'Disallow asserting a value to one type and then to another, as in `value as unknown as T`',
      url: 'https://github.com/ondrej-novak/eslint-plugin-agent-guard#no-double-assertion',
    },
    schema: [{ type: 'object', properties: { hint: { type: 'string' } }, additionalProperties: false }],
    messages: {
      doubleAssertion:
        'Double assertion: the value is forced into a type TypeScript says it does not have. Check it at runtime with a type guard or a schema, or fix the type where it is declared.{{hint}}',
    },
  },
  create(context) {
    const hint = context.options[0]?.hint;
    const check = (node) => {
      if (!ASSERTIONS.has(node.expression.type)) return;
      context.report({ node, messageId: 'doubleAssertion', data: { hint: hint ? ` ${hint}` : '' } });
    };
    return { TSAsExpression: check, TSTypeAssertion: check };
  },
};
