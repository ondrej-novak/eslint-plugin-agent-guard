import { parseJson } from './settings.js';

const TSCONFIG = /^[jt]sconfig(?:\.[\w-]+)*\.json$/i;

/** Checks that only count while they are on. Each one off lets a class of type errors through. */
const CHECKS_ON = {
  compilerOptions: [
    'strict', 'noImplicitAny', 'strictNullChecks', 'strictFunctionTypes', 'strictBindCallApply', 'strictPropertyInitialization',
    'strictBuiltinIteratorReturn', 'noImplicitThis', 'alwaysStrict', 'useUnknownInCatchVariables', 'noImplicitReturns',
    'noImplicitOverride', 'noUncheckedIndexedAccess', 'exactOptionalPropertyTypes', 'noFallthroughCasesInSwitch',
    'noPropertyAccessFromIndexSignature', 'noUnusedLocals', 'noUnusedParameters', 'checkJs',
  ],
  angularCompilerOptions: ['strictTemplates', 'strictInjectionParameters', 'strictInputAccessModifiers', 'strictStandalone'],
};

/** Options that skip checks while they are on. */
const SKIPS_ON = {
  compilerOptions: ['skipLibCheck', 'skipDefaultLibCheck', 'noCheck', 'allowUnreachableCode', 'allowUnusedLabels', 'suppressImplicitAnyIndexErrors', 'suppressExcessPropertyErrors'],
};

const NAMES = [...Object.values(CHECKS_ON), ...Object.values(SKIPS_ON)].flat();
const MENTIONS_CHECK = new RegExp(`\\b(?:extends|${NAMES.join('|')})\\b`, 'i');

export const isTsconfig = (projectPath) => TSCONFIG.test(projectPath.split('/').at(-1));

export const mentionsCheck = (text) => MENTIONS_CHECK.test(text);

/** tsconfig files are JSONC. Drops comments and trailing commas outside strings, so JSON.parse can read them. */
function stripJsonc(text) {
  return text.replace(/("(?:\\.|[^"\\])*")|\/\/[^\n]*|\/\*[\s\S]*?\*\/|,(?=\s*[}\]])/g, (match, string) => string ?? '');
}

function parseTsconfig(text) {
  try {
    return parseJson(stripJsonc(text));
  } catch {
    return undefined;
  }
}

const turnedOff = (was, now) => (was === true && now !== true) || (now === false && was !== false);
const turnedOn = (was, now) => turnedOff(now, was);

function changed(groups, { was, now, direction }) {
  return Object.entries(groups).some(([section, names]) => names.some((name) => direction(was[section]?.[name], now[section]?.[name])));
}

/**
 * Whether the edit loosens type checking: a check turned off, a skip turned on, or a different `extends`, which can drop
 * a strict base config. Returns undefined when either version cannot be read, so the caller falls back to the edit's words.
 */
export function weakensTsconfig(before, after) {
  const [was, now] = [parseTsconfig(before), parseTsconfig(after)];
  if (!was || !now) return undefined;
  if (JSON.stringify(was.extends) !== JSON.stringify(now.extends)) return true;
  return changed(CHECKS_ON, { was, now, direction: turnedOff }) || changed(SKIPS_ON, { was, now, direction: turnedOn });
}
