import path from 'node:path';
import { isCodex, withCursorFields } from './agents.js';
import { skipsChecks } from './git-hooks.js';
import { patchToolCalls } from './patch.js';
import { isProtected, loadSettings, parseJson, projectRoot, readText, toProjectPath } from './settings.js';
import { DIALECTS, isTextCommand, parseShell } from './shell.js';
import { commandWrites, writesProtectedFile } from './shell-writes.js';
import { isTsconfig, mentionsCheck, weakensTsconfig } from './tsconfig.js';

/** `Delete` and `Shell` are Cursor's names; it renames Claude Code's Edit to Write and Bash to Shell. */
const FILE_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'Delete']);
const SHELL_TOOLS = new Set(['Bash', 'PowerShell', 'Shell']);
const LINT_KEY = /lint/i;

/** Files whose edits are judged by their content, which a shell command's result cannot be. */
const JUDGED_FILE = /(?<![\w.-])(?:package|[jt]sconfig(?:\.[\w-]+)*)\.json(?![\w.-])/i;

/** Global options can stand before `pkg`, as in `npm --prefix mobile pkg set`, the usual form for an app in a subfolder. */
const NPM_PKG_LINT_CHANGE = /\b(?:npm|pnpm|yarn)(?:\s+-\S+(?:\s+[^-\s]\S*)?)*\s+pkg\s+(?:set|delete)\s.*lint/is;

export const REASON_SUFFIX =
  'If a lint rule makes the task impossible, stop and tell the user which rule blocks you and why. The user decides whether the rule changes.';

const foldLineEndings = (text) => text.replaceAll('\r\n', '\n');
const foldQuotes = (text) => text.replace(/[‘’]/g, "'").replace(/[“”]/g, '"');

/** Claude Code's Edit matches across line endings and curly quotes, so an edit has to be judged the same way. */
const foldForMatch = (text) => foldQuotes(foldLineEndings(text));

/** The lint-related parts of a package.json: scripts whose name or command mentions lint, and inline lint configs. */
function lintParts(text) {
  try {
    const json = parseJson(text);
    const scripts = Object.entries(json.scripts ?? {}).filter((script) => script.some((part) => LINT_KEY.test(String(part))));
    return JSON.stringify([scripts, json.eslintConfig, json.stylelint, json['lint-staged']]);
  } catch {
    return undefined;
  }
}

/** Finds the text with quotes folded but splices the original, because folding a curly quote in a value would break the JSON. */
function applyEdit(text, { old_string: oldText = '', new_string: newText = '', replace_all: all = false }) {
  const from = foldForMatch(oldText);
  const folded = foldQuotes(text);
  let at = from ? folded.indexOf(from) : -1;
  let result = '';
  let copied = 0;
  while (at >= 0) {
    result += text.slice(copied, at) + newText;
    copied = at + from.length;
    at = all ? folded.indexOf(from, copied) : -1;
  }
  return result + text.slice(copied);
}

const editText = ({ old_string: oldText = '', new_string: newText = '', content = '' }) => `${oldText}${newText}${content}`;

const PACKAGE_JSON_GUARD = {
  mentions: (text) => LINT_KEY.test(text),
  changed(before, after) {
    const [was, now] = [lintParts(before), lintParts(after)];
    return was === undefined && now === undefined ? undefined : was !== now;
  },
};

const TSCONFIG_GUARD = { mentions: mentionsCheck, changed: weakensTsconfig };

/** Compares the file before and after the tool call. Where that comparison can't be made, the edit's words decide. */
function changesGuardedPart(tool, { before, guard }) {
  const input = tool.tool_input ?? {};
  const edits = input.edits ?? [input];
  const mentions = (edit) => guard.mentions(editText(edit));
  const isUnmatched = ({ old_string: oldText = '' }) => !foldQuotes(before).includes(foldForMatch(oldText));
  if (edits.some((edit) => isUnmatched(edit) && mentions(edit))) return true;
  const after = tool.tool_name === 'Write' ? (input.content ?? '') : edits.reduce(applyEdit, before);
  return guard.changed(before, after) ?? edits.some(mentions);
}

/** A tsconfig that does not exist yet has no checks to loosen. */
function guardedFileReason(tool, { absolute, projectPath }) {
  const isPackageJson = path.basename(projectPath).toLowerCase() === 'package.json';
  if (!isPackageJson && !isTsconfig(projectPath)) return undefined;
  const text = readText(absolute);
  const before = foldLineEndings(text ?? '{}');
  if (isPackageJson && changesGuardedPart(tool, { before, guard: PACKAGE_JSON_GUARD })) {
    return `Changing lint scripts or lint configuration in ${projectPath} is not allowed.`;
  }
  if (text !== undefined && !isPackageJson && changesGuardedPart(tool, { before, guard: TSCONFIG_GUARD })) {
    return `Loosening type checking in ${projectPath} is not allowed: turning off strict checks, turning on skips such as skipLibCheck, or changing extends. Fix the type errors instead.`;
  }
  return undefined;
}

function checkFileTool(tool, { cwd, root, settings }) {
  const input = tool.tool_input ?? {};
  const filePath = input.file_path ?? input.notebook_path;
  if (!filePath) return undefined;
  const absolute = path.resolve(cwd, filePath);
  const projectPath = toProjectPath(absolute, root);
  if (isProtected(projectPath, settings)) return `Editing ${projectPath} is not allowed: it configures the lint guardrails.`;
  return guardedFileReason(tool, { absolute, projectPath });
}

function writesJudgedFile({ commands, targets }) {
  const namesJudgedFile = (word) => JUDGED_FILE.test(word);
  return targets.some(namesJudgedFile) || (commands.flat().some(namesJudgedFile) && commands.some(commandWrites));
}

/** Cursor's Shell and Codex's Bash run the user's shell, which on Windows can be PowerShell, so both readings must pass. */
function dialectsOf(tool) {
  if (tool.tool_name === 'PowerShell') return [DIALECTS.PowerShell];
  if (tool.tool_name === 'Bash' && !isCodex(tool)) return [DIALECTS.Bash];
  return [DIALECTS.Bash, DIALECTS.PowerShell];
}

function commandReason(command, dialect) {
  const pipelines = parseShell(command, dialect);
  const commands = pipelines.flatMap((pipeline) => pipeline.commands);
  if (commands.some(skipsChecks)) return 'Skipping hooks or lint configuration on the command line is not allowed.';
  if (writesProtectedFile(command, dialect)) return 'This command would change a lint guardrail file, which is not allowed.';
  if (commands.some((words) => !isTextCommand(words) && NPM_PKG_LINT_CHANGE.test(words.join(' ')))) return 'Changing lint scripts or lint configuration in package.json is not allowed.';
  if (pipelines.some(writesJudgedFile)) {
    return 'Changing package.json or a tsconfig from the shell is not allowed, because the result cannot be checked for lint or type-checking changes. Use the Edit tool: edits that leave those alone go through.';
  }
  return undefined;
}

function checkCommand(tool) {
  const command = tool.tool_input?.command ?? '';
  return dialectsOf(tool).map((dialect) => commandReason(command, dialect)).find(Boolean);
}

function checkPatch(tool, context) {
  return patchToolCalls(tool.tool_input?.command ?? '').map((call) => checkFileTool({ ...tool, ...call }, context)).find(Boolean);
}

/** Returns why a tool call must not run, or undefined when it may. */
export function protectReason(tool) {
  const cwd = tool.cwd ?? process.cwd();
  const root = projectRoot(tool);
  const settings = loadSettings(root);
  if (tool.tool_name === 'apply_patch') return checkPatch(tool, { cwd, root, settings });
  if (FILE_TOOLS.has(tool.tool_name)) return checkFileTool(tool, { cwd, root, settings });
  if (SHELL_TOOLS.has(tool.tool_name)) return checkCommand(tool);
  return undefined;
}

function deny(reason) {
  return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } };
}

export function protectHook(tool) {
  const reason = protectReason(tool);
  return reason ? withCursorFields(tool, deny(`${reason} ${REASON_SUFFIX}`)) : undefined;
}

/** Claude Code lets a tool call through when its hook exits with an error, so a crash has to deny. */
export function protectFailure(error) {
  return deny(`agent-guard could not check this tool call, so it is blocked: ${error.message}. Stop and tell the user; only they can fix this.`);
}
