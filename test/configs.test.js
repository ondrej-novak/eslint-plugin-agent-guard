import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { Linter } from 'eslint';
import tseslint from 'typescript-eslint';
import { describe, expect, it } from 'vitest';
import plugin from '../src/index.js';
import { upstreamRule } from '../src/rules/typescript.js';

function lint({ code, filename, preset = 'recommended', extra = [] }) {
  const config = [...extra, ...plugin.configs[preset]];
  return new Linter().verify(code, config, { filename }).map(({ ruleId, message, severity }) => ({ ruleId, message, severity }));
}

const longFunction = `export function f() {\n${'  run();\n'.repeat(60)}}\n`;

describe('recommended preset', () => {
  it('reports the five rules with hints', () => {
    const messages = lint({ code: 'export function f(a, b, c) { return setTimeout(a, 10000); }', filename: 'src/a.js' });
    expect(messages.map(({ ruleId }) => ruleId)).toEqual(['agent-guard/max-params', 'agent-guard/no-magic-numbers']);
    expect(messages[1].message).toMatch(/REQUEST_TIMEOUT_MS/);
  });

  it('makes disable comments inert', () => {
    const code = '/* eslint-disable */\nexport const wait = () => setTimeout(go, 10000);\n';
    const ruleIds = lint({ code, filename: 'src/a.js' }).map(({ ruleId }) => ruleId);
    expect(ruleIds).toContain('agent-guard/no-magic-numbers');
  });

  it('reports a long function', () => {
    const ruleIds = lint({ code: longFunction, filename: 'src/a.js' }).map(({ ruleId }) => ruleId);
    expect(ruleIds).toEqual(['agent-guard/max-lines-per-function']);
  });

  it('relaxes size and number rules in tests', () => {
    expect(lint({ code: `${longFunction}expect(sum(2, 3)).toBe(5);\n`, filename: 'src/a.spec.js' })).toEqual([]);
  });
});

describe('react preset', () => {
  it('parses JSX and leaves numbers in attributes alone', () => {
    const code = 'export const Grid = () => <Layout columns={3} tabIndex={-1} />;\n';
    expect(lint({ code, filename: 'src/Grid.jsx', preset: 'react' })).toEqual([]);
  });
});

describe('angular preset', () => {
  const ts = [{ files: ['**/*.ts'], languageOptions: { parser: tseslint.parser } }];

  it('ignores enums, literal types and readonly fields', () => {
    const code = 'export enum Retry { Max = 5 }\nexport type Size = 12;\nexport class Poller { private readonly intervalMs = 5000; }\n';
    expect(lint({ code, filename: 'src/app/poller.ts', preset: 'angular', extra: ts })).toEqual([]);
  });

  it('bans importing environment outside app.config.ts', () => {
    const code = "import { environment } from '../environments/environment';\nexport const api = environment.api;\n";
    expect(lint({ code, filename: 'src/app/api.service.ts', preset: 'angular', extra: ts }).map(({ ruleId }) => ruleId)).toEqual(['no-restricted-imports']);
    expect(lint({ code, filename: 'src/app/app.config.ts', preset: 'angular', extra: ts })).toEqual([]);
  });
});

describe('typescript preset', () => {
  const ts = [{ files: ['**/*.{ts,tsx}'], languageOptions: { parser: tseslint.parser } }];
  const escapes = [
    '// @ts-ignore',
    'export const a: any = load()!;',
    'export const b = { id: 1 } as Order;',
    'export const c = load() as unknown as Order;',
    'export const d = [1, 2] as const;',
    '',
  ].join('\n');

  it("reports each escape once with its hint, even after typescript-eslint's own preset", () => {
    const messages = lint({ code: escapes, filename: 'src/a.ts', preset: 'typescript', extra: [...ts, ...tseslint.configs.strict] });
    expect(messages.map(({ ruleId }) => ruleId)).toEqual([
      'agent-guard/ban-ts-comment',
      'agent-guard/no-explicit-any',
      'agent-guard/no-non-null-assertion',
      'agent-guard/consistent-type-assertions',
      'agent-guard/no-double-assertion',
    ]);
    expect(messages[1].message).toMatch(/Use unknown and narrow it/);
  });

  it('allows assertions and non-null assertions in tests, where mocks need them', () => {
    const ruleIds = lint({ code: escapes, filename: 'src/a.spec.ts', preset: 'typescript', extra: ts }).map(({ ruleId }) => ruleId);
    expect(ruleIds).toEqual(['agent-guard/ban-ts-comment', 'agent-guard/no-explicit-any']);
  });

  it.each([['react', 'src/Grid.tsx'], ['angular', 'src/app/grid.ts']])('is part of the %s preset', (preset, filename) => {
    expect(lint({ code: 'export const grid: any = {};\n', filename, preset, extra: ts }).map(({ ruleId }) => ruleId)).toEqual(['agent-guard/no-explicit-any']);
  });

  it('never loads typescript-eslint for a JavaScript file', () => {
    const script = [
      "import { Linter } from 'eslint';",
      "import { createRequire } from 'node:module';",
      "import plugin from './src/index.js';",
      "new Linter().verify('export const a = 1;', plugin.configs.react, { filename: 'src/a.js' });",
      "console.log(Object.keys(createRequire(import.meta.url).cache).some((file) => file.includes('typescript-eslint')));",
    ].join('\n');
    const output = execFileSync('node', ['--input-type=module', '-e', script], { cwd: path.resolve(import.meta.dirname, '..'), encoding: 'utf8' });
    expect(output.trim()).toBe('false');
  });

  it('tells the reader how to install typescript-eslint when it is missing', () => {
    expect(() => upstreamRule('no-explicit-any', 'typescript-eslint-not-installed')).toThrow(/npm install --save-dev typescript-eslint/);
  });
});
