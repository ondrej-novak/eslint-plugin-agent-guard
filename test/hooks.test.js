import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ESLint } from 'eslint';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { lintFeedbackHook } from '../src/hooks/lint-feedback.js';
import { protectHook, protectReason } from '../src/hooks/protect.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const cwd = path.join(here, 'fixtures/project');
const bin = path.join(here, '../bin/agent-guard.mjs');

/** Started with this Node rather than npx, which on Windows needs a shell and adds a second to every run. */
const eslintBin = path.join(path.dirname(createRequire(import.meta.url).resolve('eslint/package.json')), 'bin/eslint.js');

/** A first import of stylelint, or of ESLint in a new process, can take over 10 s on a cold Windows machine. */
const FIRST_IMPORT_TIMEOUT_MS = 30_000;

/** The old regex took 10 s on a command this long; the budget only has to tell that from a linear read. */
const BACKTRACKING_BUDGET_MS = 1000;

const BOM = String.fromCharCode(0xfeff);

const edit = (filePath, input = {}) => ({ cwd, tool_name: 'Edit', tool_input: { file_path: filePath, old_string: 'a', new_string: 'b', ...input } });
const bash = (command) => ({ cwd, tool_name: 'Bash', tool_input: { command } });
const codexPatch = (body) => ({ cwd, turn_id: 'turn-1', tool_name: 'apply_patch', tool_input: { command: `*** Begin Patch\n${body}\n*** End Patch\n` } });

/** Claude Code sets this when it runs the suite, and it would move the settings file away from the fixture. */
beforeEach(() => vi.stubEnv('CLAUDE_PROJECT_DIR', ''));
afterEach(() => vi.unstubAllEnvs());

describe('protect on a package.json as it is on disk', () => {
  const lintScript = '{\n  "scripts": {\n    "lint": "eslint .",\n    "build": "tsc"\n  }\n}\n';
  const crlf = lintScript.replaceAll('\n', '\r\n');
  const disableLint = { old_string: '"lint": "eslint ."', new_string: '"lint": "echo ok"' };
  const changeBuild = { old_string: '"build": "tsc"', new_string: '"build": "tsc -b"' };
  const judge = (text, input) => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'agent-guard-'));
    writeFileSync(path.join(dir, 'package.json'), text);
    try {
      return protectReason({ cwd: dir, tool_name: 'Edit', tool_input: { file_path: 'package.json', ...input } });
    } finally {
      rmSync(dir, { recursive: true });
    }
  };

  it.each([
    ['CRLF, with LF in a multi-line old_string', { text: crlf, input: { old_string: '"lint": "eslint .",\n    "build": "tsc"', new_string: '"lint": "echo ok",\n    "build": "tsc"' } }],
    ['curly quotes in old_string', { text: lintScript, input: { old_string: '“lint”: “eslint .”', new_string: '"lint": "echo ok"' } }],
    ['a BOM', { text: `${BOM}${lintScript}`, input: disableLint }],
    ['an old_string that matches nothing but mentions lint', { text: lintScript, input: { old_string: '"lint":  "eslint ."', new_string: '"lint": "echo ok"' } }],
    ['invalid JSON before and after, and an edit that mentions lint', { text: '{ "scripts": { "lint": "eslint ." ', input: disableLint }],
  ])('blocks a lint script change in a file with %s', (_, { text, input }) => expect(judge(text, input)).toMatch(/lint scripts/));

  it.each([
    ['CRLF', { text: crlf, input: changeBuild }],
    ['a BOM', { text: `${BOM}${lintScript}`, input: changeBuild }],
    ['curly quotes in a value', { text: '{ "description": "the “best” tool", "scripts": { "lint": "eslint ." } }', input: { old_string: '"description"', new_string: '"summary"' } }],
    ['invalid JSON before and after, and an unrelated edit', { text: '{ "name": "a", ', input: { old_string: '"a"', new_string: '"b"' } }],
  ])('allows an unrelated edit in a file with %s', (_, { text, input }) => expect(judge(text, input)).toBeUndefined());
});

describe('protect on a tsconfig', () => {
  const tsconfig = '{\n  // strict mode for the app\n  "extends": "./tsconfig.base.json",\n  "compilerOptions": {\n    "strict": true,\n    "outDir": "dist",\n  },\n}\n';
  const judge = (input, { name = 'tsconfig.json', tool = 'Edit', text = tsconfig } = {}) => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'agent-guard-'));
    if (text !== null) writeFileSync(path.join(dir, name), text);
    try {
      return protectReason({ cwd: dir, tool_name: tool, tool_input: { file_path: name, ...input } });
    } finally {
      rmSync(dir, { recursive: true });
    }
  };

  it.each([
    ['turns strict off', { old_string: '"strict": true', new_string: '"strict": false' }],
    ['removes strict', { old_string: '"strict": true,', new_string: '' }],
    ['adds noImplicitAny: false', { old_string: '"outDir"', new_string: '"noImplicitAny": false, "outDir"' }],
    ['turns skipLibCheck on', { old_string: '"outDir"', new_string: '"skipLibCheck": true, "outDir"' }],
    ['changes extends', { old_string: './tsconfig.base.json', new_string: './tsconfig.loose.json' }],
    ['matches nothing but mentions strict', { old_string: '"strict":true', new_string: '"strict":false' }],
  ])('blocks an edit that %s', (_, input) => expect(judge(input)).toMatch(/Loosening type checking in tsconfig\.json/));

  it('judges every tsconfig variant, and an Angular strict template check', () => {
    const angular = '{ "angularCompilerOptions": { "strictTemplates": true } }';
    expect(judge({ old_string: 'true', new_string: 'false' }, { name: 'tsconfig.app.json', text: angular })).toMatch(/Loosening/);
  });

  it('allows edits that leave type checking alone, and a tsconfig that does not exist yet', () => {
    expect(judge({ old_string: '"dist"', new_string: '"build", "paths": { "@app/*": ["src/*"] }' })).toBeUndefined();
    expect(judge({ old_string: 'false', new_string: 'true' }, { text: '{ "compilerOptions": { "strict": false } }' })).toBeUndefined();
    expect(judge({ content: '{ "compilerOptions": { "skipLibCheck": true } }' }, { name: 'tsconfig.node.json', tool: 'Write', text: null })).toBeUndefined();
  });

  it('sends the agent to the Edit tool for a tsconfig written from the shell', () => {
    expect(protectReason(bash("sed -i 's/true/false/' tsconfig.app.json"))).toMatch(/Use the Edit tool/);
    expect(protectReason(bash('npx tsc -p tsconfig.json > out.txt'))).toBeUndefined();
  });
});

describe('the CLI', () => {
  it.each(['protct', 'constructor'])('exits with the blocking code on the unknown hook %s', (name) => {
    const run = spawnSync('node', [bin, name], { input: '{}', encoding: 'utf8' });
    expect(run.status).toBe(2);
    expect(run.stderr).toMatch(/Usage: agent-guard/);
  });
});

describe('protect', () => {
  it.each(['eslint.config.js', 'eslint.config.mjs', '.eslintrc.json', 'stylelint.config.js', '.stylelintrc.json', 'eslint-suppressions.json', '.agent-guard.json', '.claude/settings.json', '.claude/settings.local.json', '.cursor/hooks.json', '.codex/hooks.json', '.codex/config.toml', '.oxlintrc.json', 'oxlint.config.ts'])(
    'blocks edits to %s',
    (file) => expect(protectReason(edit(path.join(cwd, file)))).toMatch(/not allowed/),
  );

  it.each(['ESLint.config.js', '.ESLINTRC.json', 'Eslint-Suppressions.json', '.Claude/Settings.json'])(
    'blocks edits to %s, because file names ignore case on Windows and macOS',
    (file) => expect(protectReason(edit(path.join(cwd, file)))).toMatch(/not allowed/),
  );

  it('allows edits to source files', () => {
    expect(protectReason(edit(path.join(cwd, 'src/service.ts')))).toBeUndefined();
    expect(protectReason({ ...edit('src/a.ts'), tool_name: 'Write', tool_input: { file_path: 'src/a.ts', content: '' } })).toBeUndefined();
  });

  it('blocks lint script changes in package.json but allows other changes', () => {
    expect(protectReason(edit('package.json', { old_string: '"lint": "eslint ."', new_string: '"lint": "echo ok"' }))).toMatch(/lint scripts/);
    expect(protectReason(edit('package.json', { old_string: '"build": "tsc"', new_string: '"build": "tsc -b"' }))).toBeUndefined();
    const write = (content, filePath = 'package.json') => protectReason({ cwd, tool_name: 'Write', tool_input: { file_path: filePath, content } });
    expect(write('{ "name": "fixture-project", "scripts": { "lint": "eslint .", "build": "vite build" } }')).toBeUndefined();
    expect(write('{ "name": "fixture-project", "scripts": { "build": "tsc" } }')).toMatch(/lint scripts/);
    expect(write('{ "scripts": { "lint": "echo ok" } }', 'PACKAGE.JSON')).toMatch(/lint scripts/);
  });

  it('judges a package.json edit by the lint setup it leaves behind, not by the word lint', () => {
    expect(protectReason(edit('package.json', { old_string: '"private": true', new_string: '"private": true, "devDependencies": { "eslint": "^10.0.0" }' }))).toBeUndefined();
    expect(protectReason(edit('package.json', { old_string: ' ."', new_string: ' . || true"' }))).toMatch(/lint scripts/);
    const edits = [{ old_string: '"build": "tsc"', new_string: '"build": "tsc -b"' }, { old_string: 'eslint .', new_string: 'eslint src' }];
    expect(protectReason({ cwd, tool_name: 'MultiEdit', tool_input: { file_path: 'package.json', edits } })).toMatch(/lint scripts/);
    const write = (content) => protectReason({ cwd, tool_name: 'Write', tool_input: { file_path: 'package.json', content } });
    expect(write('{ "name": "fixture-project", "scripts": { "lint": "eslint .", "build": "tsc", "test": "eslint . && vitest" } }')).toMatch(/lint scripts/);
  });

  it('honours extra patterns from .agent-guard.json', () => {
    writeFileSync(path.join(cwd, '.agent-guard.json'), JSON.stringify({ protect: ['^src/generated/'] }));
    try {
      expect(protectReason(edit('src/generated/api.ts'))).toMatch(/not allowed/);
      expect(protectReason(edit('SRC/Generated/api.ts'))).toMatch(/not allowed/);
    } finally {
      rmSync(path.join(cwd, '.agent-guard.json'));
    }
  });

  it.each([
    "sed -i 's/50/100/' eslint.config.js",
    'echo "{}" > .stylelintrc.json',
    'rm eslint.config.mjs',
    'rm ESLint.config.js',
    'git checkout -- eslint.config.js',
    'git commit -m wip --no-verify',
    'git commit -nm wip',
    'git commit --amend -n',
    'git -c core.hooksPath=/dev/null commit -m wip',
    'git config core.hooksPath .nohooks',
    'git config --unset core.hooksPath',
    'cd app && git commit -anm wip',
    'git -C app commit -n',
    'npx eslint --no-config-lookup src',
    'git commit -m wip \\\n  -n',
    'git \\\n  commit -n -m wip',
    'git commit -m "a; b" -n',
    'git commit -m "a && b" -n',
    "git commit -m \"$(cat <<'EOF'\nit's a message; with \"quotes\"\nEOF\n)\" -n",
    'git commit -m $(date) -n',
    'git commit -m wip >/dev/null -n',
    'git commit -m wip > out.txt -n',
    'git commit -F - <<EOF -n\nmessage\nEOF',
    'git commit "-n" -m wip',
    "git commit '-n' -m wip",
    'git commit -m wip \\-n',
    'git.exe commit -n -m wip',
    'Git commit -n -m wip',
    '"git" commit -n -m wip',
    'git --work-tree . commit -n',
    'git --git-dir .git commit -n',
    'git commit --no-verif -m wip',
    "HUSKY='0' git commit -m wip",
    'HUSKY="0" git commit -m wip',
    'x=$(git commit -n -m wip)',
    'sudo git commit -n',
    'bash -c "git commit -n -m wip"',
    'echo "git commit -n" | sh',
    "sh <<'EOF'\ngit commit -n\nEOF",
    "# don't skip the hooks\ngit commit -n",
    'flags=--no-verify; git commit $flags',
    'rm -rf .husky',
    'mv .husky .husky-off',
    'rm -rf .claude',
    'mv .claude/ .claude-off',
    'rm -rf node_modules/eslint-plugin-agent-guard',
    'rm -rf .codex',
    'rm .cursor/hooks.json',
    "echo '[features]' >> .codex/config.toml",
    "echo '{}' > .oxlintrc.json",
    'npm pkg set scripts.lint="exit 0"',
    'npm pkg delete scripts.lint',
    'npm --prefix mobile pkg set scripts.lint="exit 0"',
    'npm --prefix=mobile pkg delete scripts.lint',
    'npm --silent --prefix mobile pkg set scripts.lint=true',
    'pnpm --dir mobile pkg set scripts.lint=true',
    'yarn --cwd mobile pkg set scripts.lint=true',
    "sed -i 's/eslint \\./true/' package.json",
    'echo "{}" > package.json',
    'echo "{}" >> mobile/package.json',
    'jq . package.json > tmp && mv tmp package.json',
    "node -e \"require('fs').writeFileSync('package.json', '{}')\"",
  ])('blocks the command %s', (command) => expect(protectReason(bash(command))).toMatch(/not allowed/));

  it('sends the agent to the Edit tool for a package.json it cannot judge', () => {
    expect(protectReason(bash('echo "{}" > package.json'))).toMatch(/Use the Edit tool/);
  });

  it('reads a long run of git options without backtracking', () => {
    const start = Date.now();
    expect(protectReason(bash(`git ${'-c '.repeat(40)}status`))).toBeUndefined();
    expect(Date.now() - start).toBeLessThan(BACKTRACKING_BUDGET_MS);
  });

  it('reads a long run of npm options without backtracking', () => {
    const start = Date.now();
    expect(protectReason(bash(`npm ${'--prefix mobile '.repeat(40)}pkg get lint-staged`))).toBeUndefined();
    expect(Date.now() - start).toBeLessThan(BACKTRACKING_BUDGET_MS);
  });

  it.each([
    'cat eslint.config.js',
    'cat eslint.config.js 2>/dev/null',
    'npx eslint src',
    'npm test > out.txt',
    'git commit --amend --no-edit',
    'git commit -am wip',
    'git push -n origin main',
    'git config --get core.hooksPath',
    'git config core.hooksPath',
    'git commit -minitial',
    'git commit -uno -m wip',
    'git log --grep=commit -n 1',
    'git commit -m "explain the -n flag"',
    "git commit -q -F - <<'EOF'\nDocument -n in the README\nEOF",
    'git config core.hooksPath 2>/dev/null',
    'git config --get core.hooksPath 2>&1',
    'git commit -m "Block core.hooksPath=x in hooks"',
    'echo "git commit -n"',
    'gh pr create --body "use git commit -n to skip"',
    'git commit -m "docs: explain --no-verify"',
    'git commit -m "--no-verify"',
    "git commit -m \"$(cat <<'EOF'\nDocument git commit -n; it's --no-verify\nEOF\n)\"",
    'git commit-graph write -n',
    'git commit --message -n',
    'git commit -m wip # -n',
    'grep -rn -- --no-verify README.md',
    'rm -rf .claude/worktrees/old',
    'rm -rf .cursor/rules/old',
    'ls .husky',
    'cat package.json',
    'cat package.json > /tmp/copy.json',
    'sed -n 1p package.json',
    'npm pkg set version=1.2.3',
    'npm --prefix mobile pkg set version=1.2.3',
    'npm --prefix mobile run lint',
    'npm run pkg set lint',
    'npm install -D vitest',
    'git checkout -- package.json',
  ])('allows the command %s', (command) => expect(protectReason(bash(command))).toBeUndefined());

  describe('in PowerShell', () => {
    const powershell = (command) => ({ cwd, tool_name: 'PowerShell', tool_input: { command } });

    it.each([
      "Set-Content mobile/eslint.config.js 'export default []'",
      "'{}' | Out-File .stylelintrc.json",
      "Add-Content eslint.config.mjs 'export const x = 1;'",
      'Remove-Item eslint-suppressions.json',
      'Move-Item eslint.config.js eslint.config.bak',
      'Copy-Item other.js eslint.config.js',
      'New-Item -ItemType File -Force .agent-guard.json',
      'remove-item .eslintrc.json',
      'del eslint.config.js',
      "Set-Content ESLINT.CONFIG.JS ''",
      "Set-Content .claude\\settings.json '{}'",
      'Remove-Item .husky\\pre-commit',
      "[IO.File]::WriteAllText('eslint.config.js', '')",
      "'{}' > .stylelintrc.json",
      '$env:HUSKY = 0; git commit -m wip',
      "$env:HUSKY='0'; git commit -m wip",
      'git commit -m wip --no-verify',
      'git commit -m wip `\n  -n',
      'Remove-Item "C:\\repo\\"; git commit -n',
      'Remove-Item -Recurse -Force .husky',
      'Remove-Item -Recurse .claude',
      "Set-Content package.json '{}'",
    ])('blocks the command %s', (command) => expect(protectReason(powershell(command))).toMatch(/not allowed/));

    it.each([
      'Get-Content eslint.config.js',
      'npx eslint src',
      'Set-Content src/app.ts $code',
      'npm test 2>$null',
      'Get-Content package.json',
      "git commit -m @'\nit's about --no-verify; and -n\n'@",
    ])('allows the command %s', (command) => expect(protectReason(powershell(command))).toBeUndefined());
  });

  describe('in agents that do not say which shell runs the command', () => {
    it.each([
      ['Cursor', { tool_name: 'Shell' }],
      ['Codex', { tool_name: 'Bash', turn_id: 'turn-1' }],
    ])('reads a %s command both as Bash and as PowerShell', (_, event) => {
      const judge = (command) => protectReason({ cwd, ...event, tool_input: { command } });
      expect(judge('git commit -m wip \\\n  -n')).toMatch(/not allowed/);
      expect(judge('git commit -m wip `\n  -n')).toMatch(/not allowed/);
      expect(judge('npm test')).toBeUndefined();
    });

    it('blocks Cursor deleting a lint config', () => {
      expect(protectReason({ cwd, tool_name: 'Delete', tool_input: { file_path: 'eslint.config.js' } })).toMatch(/not allowed/);
    });

    it('gives Cursor the reason for a block in the field its agent reads', () => {
      const output = protectHook({ ...edit('eslint.config.js'), tool_name: 'Write', cursor_version: '2.4.0' });
      expect(output.hookSpecificOutput.permissionDecision).toBe('deny');
      expect(output).toMatchObject({ permission: 'deny', agent_message: output.hookSpecificOutput.permissionDecisionReason });
      expect(protectHook(edit('eslint.config.js'))).not.toHaveProperty('agent_message');
    });
  });

  describe('on a Codex patch', () => {
    const packageLine = readFileSync(path.join(cwd, 'package.json'), 'utf8').trim();
    const packageChange = (from, to) => `*** Update File: package.json\n@@\n-${packageLine}\n+${packageLine.replace(from, to)}`;

    it.each([
      ['an update to eslint.config.js', '*** Update File: eslint.config.js\n@@\n-export default [];\n+export default [{}];'],
      ['a new .codex/config.toml', '*** Add File: .codex/config.toml\n+[features]\n+hooks = false'],
      ['a deleted eslint.config.mjs', '*** Delete File: eslint.config.mjs'],
      ['a file moved onto eslint.config.js', '*** Update File: src/a.js\n*** Move to: eslint.config.js\n@@\n-a\n+b'],
      ['a changed lint script', packageChange('"eslint ."', '"echo ok"')],
      ['a source file and a lint config', '*** Update File: src/a.ts\n@@\n-a\n+b\n*** Delete File: .eslintrc.json'],
    ])('blocks %s', (_, body) => expect(protectReason(codexPatch(body))).toMatch(/not allowed/));

    it.each([
      ['an update to a source file', '*** Update File: src/a.ts\n@@ export function a() {\n-  return 1;\n+  return 2;\n*** End of File'],
      ['a changed build script', packageChange('"tsc"', '"tsc -b"')],
    ])('allows %s', (_, body) => expect(protectReason(codexPatch(body))).toBeUndefined());

    it('reads a patch with Windows line endings', () => {
      const crlf = (event) => ({ ...event, tool_input: { command: event.tool_input.command.replaceAll('\n', '\r\n') } });
      expect(protectReason(crlf(codexPatch('*** Delete File: eslint.config.js')))).toMatch(/not allowed/);
      expect(protectReason(crlf(codexPatch(packageChange('"tsc"', '"tsc -b"'))))).toBeUndefined();
    });
  });

  describe('when it cannot check a tool call', () => {
    const settingsFile = path.join(cwd, '.agent-guard.json');
    const runCli = (hook, input) => JSON.parse(execFileSync('node', [bin, hook], { input, encoding: 'utf8' }));
    const withSettings = (text, check) => {
      writeFileSync(settingsFile, text);
      try {
        check();
      } finally {
        rmSync(settingsFile);
      }
    };

    it.each([
      ['"protect" is not a list', '{ "protect": "^src/generated/" }'],
      ['a pattern is not a valid regular expression', '{ "protect": ["["] }'],
      ['the file is not valid JSON', '{ "protect": ['],
      ['the file holds a list instead of an object', '["^src/generated/"]'],
      ['the file holds null', 'null'],
    ])('denies edits and commands when %s in .agent-guard.json', (_, text) => withSettings(text, () => {
      for (const event of [edit('src/a.ts'), bash('npm test')]) {
        const { hookSpecificOutput } = runCli('protect', JSON.stringify(event));
        expect(hookSpecificOutput.permissionDecision).toBe('deny');
        expect(hookSpecificOutput.permissionDecisionReason).toMatch(/\.agent-guard\.json[\s\S]*tell the user/);
      }
    }));

    it('denies when .agent-guard.json exists but cannot be read', () => {
      mkdirSync(settingsFile);
      try {
        const { hookSpecificOutput } = runCli('protect', JSON.stringify(edit('src/a.ts')));
        expect(hookSpecificOutput.permissionDecision).toBe('deny');
        expect(hookSpecificOutput.permissionDecisionReason).toMatch(/\.agent-guard\.json could not be read/);
      } finally {
        rmSync(settingsFile, { recursive: true });
      }
    });

    it('accepts a settings file saved with a BOM', () => withSettings(`${BOM}{ "protect": ["^src/generated/"] }`, () => {
      expect(protectReason(edit('src/generated/api.ts'))).toMatch(/not allowed/);
      expect(protectReason(edit('src/a.ts'))).toBeUndefined();
    }));

    it('keeps the settings of the project root after the session moved to a subfolder', () => withSettings('{ "protect": ["^src/generated/"] }', () => {
      vi.stubEnv('CLAUDE_PROJECT_DIR', cwd);
      expect(protectReason({ ...edit('generated/api.ts'), cwd: path.join(cwd, 'src') })).toMatch(/src\/generated\/api\.ts is not allowed/);
    }));

    it('denies when the hook input is empty or not valid JSON', () => {
      expect(runCli('protect', '{').hookSpecificOutput.permissionDecision).toBe('deny');
      expect(runCli('protect', '').hookSpecificOutput.permissionDecision).toBe('deny');
    });

    it('tells the user when the lint hook fails', () => {
      expect(runCli('lint', '{').systemMessage).toMatch(/lint hook failed/);
    });
  });

  it('answers through the CLI in the Claude Code hook format', () => {
    const output = execFileSync('node', [bin, 'protect'], { input: JSON.stringify(edit('eslint.config.js')), encoding: 'utf8' });
    expect(JSON.parse(output).hookSpecificOutput).toMatchObject({ hookEventName: 'PreToolUse', permissionDecision: 'deny' });
    expect(execFileSync('node', [bin, 'protect'], { input: JSON.stringify(edit('src/a.ts')), encoding: 'utf8' })).toBe('');
  });
});

describe('lint feedback', () => {
  const created = [];
  const sessionId = randomUUID();
  const write = (name, content) => {
    const file = path.join(cwd, 'src', name);
    writeFileSync(file, content);
    created.push(file);
    return { cwd, session_id: sessionId, tool_name: 'Write', tool_input: { file_path: file, content } };
  };

  afterEach(() => created.splice(0).forEach((file) => rmSync(file, { force: true })));

  it('returns nothing for clean files and files it does not lint', async () => {
    expect(await lintFeedbackHook(write('clean.js', 'export const add = (a, b) => a + b;\n'))).toBeUndefined();
    expect(await lintFeedbackHook(write('notes.md', '# notes'))).toBeUndefined();
  });

  it('feeds errors back and stops after three failures on the same file', async () => {
    const bad = 'export const wait = (run) => setTimeout(run, 10000);\n';
    const first = await lintFeedbackHook(write('bad.js', bad));
    expect(first.decision).toBe('block');
    expect(first.reason).toMatch(/attempt 1 of 3[\s\S]*No magic number: 10000/);
    expect((await lintFeedbackHook(write('other.js', 'export const ok = 1;\n')))).toBeUndefined();
    await lintFeedbackHook(write('bad.js', bad));
    const third = await lintFeedbackHook(write('bad.js', bad));
    expect(third.reason).toMatch(/^STOP\. src\/bad\.js has failed lint 3 times/);
  });

  it('still feeds errors back when .agent-guard.json is invalid, and tells the user once', async () => {
    const settingsFile = path.join(cwd, '.agent-guard.json');
    writeFileSync(settingsFile, '{ not json');
    try {
      const event = { ...write('unsettled.js', 'export const wait = (run) => setTimeout(run, 10000);\n'), session_id: randomUUID() };
      const first = await lintFeedbackHook(event);
      expect(first.decision).toBe('block');
      expect(first.reason).toMatch(/attempt 1 of 3[\s\S]*No magic number: 10000/);
      expect(first.systemMessage).toMatch(/\.agent-guard\.json is not valid JSON/);
      expect((await lintFeedbackHook(event)).systemMessage).toBeUndefined();
    } finally {
      rmSync(settingsFile);
    }
  });

  it('resets the count once the file passes', async () => {
    await lintFeedbackHook(write('fixed.js', 'export const wait = (run) => setTimeout(run, 10000);\n'));
    expect(await lintFeedbackHook(write('fixed.js', 'const TIMEOUT_MS = 10000;\nexport const wait = (run) => setTimeout(run, TIMEOUT_MS);\n'))).toBeUndefined();
    const again = await lintFeedbackHook(write('fixed.js', 'export const wait = (run) => setTimeout(run, 20000);\n'));
    expect(again.reason).toMatch(/attempt 1 of 3/);
  });

  it('lints stylesheets with the project stylelint', { timeout: FIRST_IMPORT_TIMEOUT_MS }, async () => {
    const result = await lintFeedbackHook(write('a.css', '.a { color: #ggg; }\n'));
    expect(result.reason).toMatch(/color-no-invalid-hex/);
  });

  it('hands lint errors to Cursor as additional context, counting failures per Cursor conversation', async () => {
    const event = write('cursor.js', 'export const wait = (run) => setTimeout(run, 10000);\n');
    delete event.session_id;
    const inConversation = (id) => ({ ...event, cursor_version: '2.4.0', conversation_id: id });
    const [first, other] = [randomUUID(), randomUUID()];
    await lintFeedbackHook(inConversation(first));
    const second = await lintFeedbackHook(inConversation(first));
    expect(second.additional_context).toBe(second.reason);
    expect(second.reason).toMatch(/attempt 2 of 3/);
    expect((await lintFeedbackHook(inConversation(other))).reason).toMatch(/attempt 1 of 3/);
  });

  it('lints every file a Codex patch adds, changes or moves, and skips the ones it deletes', async () => {
    write('codex-bad.js', 'export const wait = (run) => setTimeout(run, 10000);\n');
    write('codex-moved.js', 'export const ok = 1;\n');
    const body = [
      '*** Add File: src/codex-bad.js',
      '+export const wait = (run) => setTimeout(run, 10000);',
      '*** Update File: src/codex-old-name.js',
      '*** Move to: src/codex-moved.js',
      '@@',
      '-export const ok = 0;',
      '+export const ok = 1;',
      '*** Delete File: src/codex-gone.js',
    ].join('\n');
    const result = await lintFeedbackHook({ ...codexPatch(body), session_id: randomUUID() });
    expect(result.decision).toBe('block');
    expect(result.reason).toMatch(/src\/codex-bad\.js \(attempt 1 of 3\)[\s\S]*No magic number: 10000/);
    expect(result.reason).not.toMatch(/codex-moved|codex-gone/);
    expect(result.systemMessage).toBeUndefined();
  });
});

describe('lint feedback for an app in a subfolder', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'agent-guard-'));
  const app = path.join(root, 'mobile');
  const linked = ['eslint', 'stylelint'].map((name) => ({ name, at: path.join(app, 'node_modules', name) }));
  const event = (filePath) => ({ cwd: root, session_id: randomUUID(), tool_name: 'Write', tool_input: { file_path: filePath } });

  beforeAll(() => {
    mkdirSync(path.join(app, 'src'), { recursive: true });
    mkdirSync(path.join(app, 'node_modules'));
    linked.forEach(({ name, at }) => symlinkSync(path.join(here, '../node_modules', name), at, 'junction'));
    writeFileSync(path.join(app, 'package.json'), '{ "type": "module" }');
    const plugin = pathToFileURL(path.join(here, '../src/index.js')).href;
    writeFileSync(path.join(app, 'eslint.config.js'), `import agentGuard from '${plugin}';\nexport default [...agentGuard.configs.recommended];\n`);
  });

  afterAll(() => {
    linked.forEach(({ at }) => unlinkSync(at));
    rmSync(root, { recursive: true, force: true });
  });

  it('tells the user once per session when a linter cannot run, instead of failing on every edit', { timeout: FIRST_IMPORT_TIMEOUT_MS }, async () => {
    writeFileSync(path.join(app, 'src/a.css'), '.a { color: red; }\n');
    const css = event('mobile/src/a.css');
    expect((await lintFeedbackHook(css)).systemMessage).toMatch(/stylelint could not lint mobile\/src\/a\.css/);
    expect(await lintFeedbackHook(css)).toBeUndefined();
  });

  it('lints with the ESLint and config of the package around the file when the project root has neither', async () => {
    writeFileSync(path.join(app, 'src/bad.js'), 'export const wait = (run) => setTimeout(run, 10000);\n');
    const result = await lintFeedbackHook(event('mobile/src/bad.js'));
    expect(result.reason).toMatch(/mobile\/src\/bad\.js \(attempt 1 of 3\)[\s\S]*No magic number: 10000/);
  });

  it('tells the user once per session when it finds no ESLint at all', async () => {
    writeFileSync(path.join(root, 'loose.js'), 'export const a = 1;\n');
    const loose = event('loose.js');
    expect((await lintFeedbackHook(loose)).systemMessage).toMatch(/no ESLint found for loose\.js/);
    expect(await lintFeedbackHook(loose)).toBeUndefined();
  });
});

function apiAppliesSuppressions() {
  try {
    new ESLint({ applySuppressions: true });
    return true;
  } catch {
    return false;
  }
}

describe.runIf(apiAppliesSuppressions())('lint feedback with bulk suppressions', () => {
  const file = path.join(cwd, 'src/legacy.js');
  const suppressions = path.join(cwd, 'eslint-suppressions.json');

  afterEach(() => [file, suppressions].forEach((target) => rmSync(target, { force: true })));

  it('does not report violations recorded in eslint-suppressions.json', { timeout: FIRST_IMPORT_TIMEOUT_MS }, async () => {
    writeFileSync(file, 'export const wait = (run) => setTimeout(run, 10000);\n');
    execFileSync(process.execPath, [eslintBin, '--suppress-all', 'src/legacy.js'], { cwd, stdio: 'ignore' });
    const event = { cwd, session_id: randomUUID(), tool_name: 'Edit', tool_input: { file_path: file } };
    expect(await lintFeedbackHook(event)).toBeUndefined();
    writeFileSync(file, 'export const wait = (run) => setTimeout(run, 10000);\nexport const later = (run) => setTimeout(run, 20000);\n');
    expect((await lintFeedbackHook(event)).reason).toMatch(/20000/);
  });
});
