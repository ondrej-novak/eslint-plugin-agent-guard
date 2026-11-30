export const HINTS = {
  maxLines: 'Split the file by responsibility into separate modules.',
  maxLinesPerFunction: 'Extract the steps into small, well-named functions.',
  maxParams: 'Pass one typed object and destructure it.',
  noMagicNumbers: 'Move it to a named constant, for example REQUEST_TIMEOUT_MS, at the top of the module or in a *.constants file.',
  noExplicitAny: 'Use unknown and narrow it with a type guard, or write the type the value really has.',
  banTsComment: "Fix the type error instead. If it comes from a dependency's types, use @ts-expect-error with a description that says why.",
  noNonNullAssertion: 'Handle the missing value: narrow it with an if, use ?. or ??, or throw an error that says what was expected.',
  consistentTypeAssertions: 'Annotate the variable or use satisfies, so TypeScript checks every property.',
};

const LIMITS = { fileLines: 250, functionLines: 50, params: 2 };

const TEST_FILES = ['**/*.{spec,test}.{js,jsx,mjs,cjs,ts,tsx,mts,cts}', '**/{test,tests,__tests__,e2e}/**'];

const TYPESCRIPT_FILES = ['**/*.{ts,tsx,mts,cts}'];

/** typescript-eslint's own presets turn these on too; without this every `any` would be reported twice, once without the hint. */
const UPSTREAM_TWINS_OFF = {
  '@typescript-eslint/no-explicit-any': 'off',
  '@typescript-eslint/ban-ts-comment': 'off',
  '@typescript-eslint/no-non-null-assertion': 'off',
  '@typescript-eslint/consistent-type-assertions': 'off',
};

function coreRules() {
  return {
    'agent-guard/max-lines': ['error', { max: LIMITS.fileLines, skipBlankLines: true, skipComments: true, hint: HINTS.maxLines }],
    'agent-guard/max-lines-per-function': ['error', { max: LIMITS.functionLines, skipBlankLines: true, skipComments: true, hint: HINTS.maxLinesPerFunction }],
    'agent-guard/max-params': ['error', { max: LIMITS.params, hint: HINTS.maxParams }],
    'agent-guard/no-magic-numbers': [
      'error',
      {
        ignore: [-1, 0, 1, 2],
        ignoreArrayIndexes: true,
        ignoreDefaultValues: true,
        enforceConst: true,
        ignoreEnums: true,
        ignoreNumericLiteralTypes: true,
        ignoreReadonlyClassProperties: true,
        ignoreTypeIndexes: true,
        hint: HINTS.noMagicNumbers,
      },
    ],
    'agent-guard/no-self-named-constant': 'error',
    'agent-guard/no-body-comments': 'error',
  };
}

function testOverrides() {
  return {
    name: 'agent-guard/tests',
    files: TEST_FILES,
    rules: {
      'agent-guard/max-lines': 'off',
      'agent-guard/max-lines-per-function': 'off',
      'agent-guard/no-magic-numbers': 'off',
      'agent-guard/no-non-null-assertion': 'off',
      'agent-guard/consistent-type-assertions': 'off',
      'agent-guard/no-double-assertion': 'off',
    },
  };
}

/** Scoped to TypeScript files, so typescript-eslint is loaded only where a TypeScript parser already runs. */
const TYPESCRIPT = {
  name: 'agent-guard/typescript',
  files: TYPESCRIPT_FILES,
  rules: {
    ...UPSTREAM_TWINS_OFF,
    'agent-guard/no-explicit-any': ['error', { hint: HINTS.noExplicitAny }],
    'agent-guard/ban-ts-comment': ['error', { hint: HINTS.banTsComment }],
    'agent-guard/no-non-null-assertion': ['error', { hint: HINTS.noNonNullAssertion }],
    'agent-guard/consistent-type-assertions': ['error', { assertionStyle: 'as', objectLiteralTypeAssertions: 'never', hint: HINTS.consistentTypeAssertions }],
    'agent-guard/no-double-assertion': 'error',
  },
};

function base({ plugin, name }) {
  return {
    name,
    plugins: { 'agent-guard': plugin },
    linterOptions: { noInlineConfig: true, reportUnusedDisableDirectives: 'error' },
    rules: coreRules(),
  };
}

const JSX_PARSING = {
  name: 'agent-guard/react-jsx',
  files: ['**/*.{js,jsx,mjs,cjs}'],
  languageOptions: { parserOptions: { ecmaFeatures: { jsx: true } } },
};

const ANGULAR_ENVIRONMENT_BAN = {
  name: 'agent-guard/angular-environment',
  files: ['**/*.ts'],
  ignores: ['**/main.ts', '**/main.server.ts', '**/app.config*.ts', '**/environments/**'],
  rules: {
    'no-restricted-imports': [
      'error',
      {
        patterns: [
          {
            group: ['**/environments/environment*'],
            message: 'Read configuration through an InjectionToken provided in app.config.ts, not by importing environment directly.',
          },
        ],
      },
    ],
  },
};

/** Flat config presets. Each is an array, so spread it into your eslint.config.js. */
export function buildConfigs(plugin) {
  return {
    recommended: [base({ plugin, name: 'agent-guard/recommended' }), testOverrides()],
    typescript: [base({ plugin, name: 'agent-guard/typescript-base' }), TYPESCRIPT, testOverrides()],
    react: [base({ plugin, name: 'agent-guard/react' }), JSX_PARSING, TYPESCRIPT, testOverrides()],
    angular: [base({ plugin, name: 'agent-guard/angular' }), TYPESCRIPT, testOverrides(), ANGULAR_ENVIRONMENT_BAN],
  };
}
