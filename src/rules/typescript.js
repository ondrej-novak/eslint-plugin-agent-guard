import { createRequire } from 'node:module';
import { withHint } from '../with-hint.js';

const require = createRequire(import.meta.url);

/** The typescript-eslint rules the presets wrap, by their name in typescript-eslint and in this plugin. */
export const TYPESCRIPT_RULES = ['no-explicit-any', 'ban-ts-comment', 'no-non-null-assertion', 'consistent-type-assertions'];

/** Loads a typescript-eslint rule, or says how to install it, so an agent that hits the error can act on it. */
export function upstreamRule(name, moduleId = 'typescript-eslint') {
  try {
    return require(moduleId).plugin.rules[name];
  } catch (error) {
    throw new Error(
      `agent-guard/${name} lints TypeScript files with typescript-eslint, which could not be loaded (${error.message}). Install it with npm install --save-dev typescript-eslint.`,
      { cause: error },
    );
  }
}

/**
 * Wraps a typescript-eslint rule on first use. ESLint reads a rule only for files it applies to, and the presets apply
 * these to TypeScript files only, so a JavaScript project never needs typescript-eslint installed.
 */
function lazyRule(name) {
  let wrapped;
  const load = () => (wrapped ??= withHint(upstreamRule(name)));
  return {
    get meta() {
      return load().meta;
    },
    create: (context) => load().create(context),
  };
}

export const typescriptRules = Object.fromEntries(TYPESCRIPT_RULES.map((name) => [name, lazyRule(name)]));
