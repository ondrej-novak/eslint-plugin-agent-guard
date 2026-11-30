import { RuleTester } from 'eslint';
import tseslint from 'typescript-eslint';
import rule from '../src/rules/no-double-assertion.js';
import './rule-tester.js';

const message =
  'Double assertion: the value is forced into a type TypeScript says it does not have. Check it at runtime with a type guard or a schema, or fix the type where it is declared.';

new RuleTester({ languageOptions: { parser: tseslint.parser } }).run('no-double-assertion', rule, {
  valid: ['const order = value as Order;', 'const sizes = [1, 2] as const;', 'const order = <Order>value;', 'const order = (value as Order).id as OrderId;'],
  invalid: [
    { code: 'const order = value as unknown as Order;', errors: [{ message }] },
    { code: 'const order = <Order><unknown>value;', errors: [{ message }] },
    { code: 'const order = value as any as Order;', options: [{ hint: 'See docs/types.md.' }], errors: [{ message: `${message} See docs/types.md.` }] },
  ],
});
