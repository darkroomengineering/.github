// Ways this check can fail, and what the blocks below prove:
//
//  1. It blocks a repository that did nothing wrong: a tool name in an echo, comment, job name, path,
//     heredoc, case pattern or package script name; a tool that is still in use because only
//     formatting or only linting moved; an editor that needs the package.
//  2. It misses drift: a tool behind a wrapper, a package runner, a subshell, a hook, a composite
//     action, a workspace package or an input of a shared workflow.
//  3. It decides wrongly that a repository moved: `bun lint` that only starts the `lint` script.
//  4. It points at the wrong line, so nobody can find the problem.
//  5. It crashes on a file it cannot parse, or on a repository without package.json, instead of saying so.
//  6. It reads something it must not: untracked files, node_modules, a link that leaves the repository.
//  7. Text from the repository starts a workflow command of its own in the log.
//  8. Warning mode fails the job, or enforcement passes it.
//  9. The gate blocks a pull request because the check could not run, or stops blocking when it should.
// 10. It tells a repository to write a lint comment its linter does not read, or misses one that
//      makes React Compiler skip a component.

import { afterAll, describe, expect, test } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { annotation, checkRepository } from './check'
import { asObject } from './repository'

const root = mkdtempSync(join(tmpdir(), 'bun-toolchain-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))

type Files = Record<string, string | object>
let count = 0

function repository(files: Files, { track = true } = {}): string {
  const dir = join(root, String(count++))
  mkdirSync(dir)
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, file)), { recursive: true })
    writeFileSync(join(dir, file), typeof content === 'string' ? content : JSON.stringify(content, null, 2))
  }
  // Without the sample hooks, which are slow to delete for hundreds of repositories.
  Bun.spawnSync(['git', '-C', dir, 'init', '-q', '--template='])
  if (track) Bun.spawnSync(['git', '-C', dir, 'add', '-A', '-f'])
  return dir
}

const check = (files: Files) =>
  checkRepository(repository(files)).problems.map(({ file, line, message }) => `${file}:${line} ${message}`)
/** `file:line` and what was found, without the advice. */
const found = (files: Files) => check(files).map((problem) => problem.replace(/,.*$/s, ''))

const FMT = 'bun fmt --no-script'
const LINT = 'bun lint --no-script --threads=4'
const CONFIG = { '.oxlintrc.json': '{}' }
/** A repository that formats and lints with Bun, plus the given scripts. */
const moved = (scripts: Record<string, string> = {}, extra: object = {}): Files => ({
  ...CONFIG,
  'package.json': { scripts: { format: FMT, lint: LINT, ...scripts }, ...extra },
})
const formatOnly = (scripts: Record<string, string>, extra: object = {}): Files => ({
  'package.json': { scripts: { format: FMT, ...scripts }, ...extra },
})
const lintOnly = (scripts: Record<string, string>, extra: object = {}): Files => ({
  ...CONFIG,
  'package.json': { scripts: { lint: LINT, ...scripts }, ...extra },
})
const workflow = (run: string) => `on: push\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: ${run}\n`

describe('which rules apply', () => {
  test('a repository that moved neither tool keeps its old ones', () => {
    expect(check({
      'package.json': { scripts: { lint: 'eslint .', format: 'prettier --write .' }, devDependencies: { eslint: '9', prettier: '3' } },
      'biome.json': '{}',
    })).toEqual([])
  })
  test('`bun lint` that starts the `lint` script does not count as moved', () => {
    const dir = repository({ 'package.json': { scripts: { lint: 'eslint .' } }, '.github/workflows/ci.yml': workflow('bun lint') })
    expect(checkRepository(dir)).toEqual({ formatsWithBun: false, lintsWithBun: false, problems: [] })
  })
  test('one command in a hook or workflow is enough', () => {
    const dir = repository({
      'package.json': { scripts: {} },
      'lefthook.yml': `pre-commit:\n  commands:\n    fmt:\n      run: ${FMT}\n`,
      '.github/workflows/ci.yml': workflow(`${LINT} --no-config-lookup`),
    })
    expect(checkRepository(dir)).toEqual({ formatsWithBun: true, lintsWithBun: true, problems: [] })
  })
  test('a clean moved repository has no problems', () => expect(check(moved())).toEqual([]))
})

describe('moved formatting', () => {
  test.each([
    'prettier --check .', 'bunx prettier@3 .', 'biome format .', 'bun biome check .', 'biome ci', 'oxfmt',
  ])('rejects `%s`', (script) => {
    const problems = check(formatOnly({ x: script }))
    expect(problems).toHaveLength(1)
    expect(problems[0]).toStartWith('package.json:4 runs `')
    expect(problems[0]).toContain('Write `bun fmt --no-script`')
  })
  test.each(['eslint .', 'biome lint', 'oxlint', 'next lint'])('leaves the linter `%s` alone', (script) => {
    expect(check(formatOnly({ x: script }, { devDependencies: { '@biomejs/biome': '2', eslint: '9', oxlint: '1' } }))).toEqual([])
  })
  test('rejects prettier packages and names the dependency line', () => {
    expect(check(formatOnly({}, { devDependencies: { 'left-pad': '1', prettier: '3', 'prettier-plugin-tailwindcss': '1' } }))).toEqual([
      'package.json:7 depends on `prettier`, but this repo formats with Bun. Remove it with `bun remove prettier`.',
      'package.json:8 depends on `prettier-plugin-tailwindcss`, but this repo formats with Bun. Remove it with `bun remove prettier-plugin-tailwindcss`.',
    ])
  })
  test('a peer dependency is for the users of a package, not this repository', () => {
    expect(check(formatOnly({}, { peerDependencies: { prettier: '3' } }))).toEqual([])
  })
})

describe('moved linting', () => {
  test.each([
    'eslint .', 'bunx --bun eslint@9 .', 'next lint', 'bun next lint', 'biome lint', 'biome check --write', 'biome ci', 'oxlint', 'biome migrate',
  ])('rejects `%s`', (script) => {
    const problems = check(lintOnly({ x: script }))
    expect(problems).toHaveLength(1)
    expect(problems[0]).toStartWith('package.json:4 runs `')
  })
  test('Biome does not stay for formatting', () => {
    expect(check(lintOnly({ format: 'biome format' }))).toEqual([
      'package.json:4 runs `biome format`, but this repo lints with Bun. Write `bun fmt --no-script` (with `--check` in CI).',
    ])
  })
  test('leaves other formatters alone', () => {
    expect(check(lintOnly({ a: 'prettier .', b: 'oxfmt' }, { devDependencies: { prettier: '3', oxfmt: '0' } }))).toEqual([])
  })
  test('rejects ESLint and Biome packages and every biome.json', () => {
    expect(found({
      ...lintOnly({}, { dependencies: { '@biomejs/biome': '2' }, devDependencies: { eslint: '9', 'eslint-config-next': '16' } }),
      'biome.json': '{}',
      'apps/web/biome.jsonc': '// web\n{}',
    })).toEqual([
      'apps/web/biome.jsonc:1 configures Biome',
      'biome.json:1 configures Biome',
      'package.json:6 depends on `@biomejs/biome`',
      'package.json:9 depends on `eslint`',
      'package.json:10 depends on `eslint-config-next`',
    ])
  })
  test('an ESLint plugin stays only when a lint config names it', () => {
    const plugins = { 'eslint-plugin-solid': '1', 'eslint-plugin-sonarjs': '4', '@acme/eslint-plugin': '1', 'eslint-plugin-unused': '1' }
    expect(found({
      ...moved({}, { devDependencies: plugins }),
      'oxlint.config.ts': "import sonar from 'preset/sonarjs'\nexport default { extends: [sonar], jsPlugins: ['eslint-plugin-solid', '@acme/eslint-plugin'] }",
    })).toEqual(['package.json:10 depends on `eslint-plugin-unused`'])
  })
})

describe('--cwd picks the package whose scripts apply', () => {
  const web = (scripts: object, root: object = {}): Files => ({
    ...CONFIG, 'package.json': { scripts: root }, 'apps/web/package.json': { scripts },
  })
  test.each(['bun --cwd apps/web lint', 'bun --cwd=apps/web lint'])('`%s` is Bun\'s linter when only the root has a lint script', (run) => {
    const dir = repository({ ...web({}, { lint: 'eslint .' }), '.github/workflows/ci.yml': workflow(run) })
    const report = checkRepository(dir)
    expect(report.lintsWithBun).toBe(true)
    expect(report.problems.map(({ file, message }) => `${file} ${message.split(' without')[0]}`)).toEqual([
      '.github/workflows/ci.yml runs `bun lint`', 'package.json runs `eslint`, but this repo lints with Bun. Write `bun lint --no-script --threads=4`.',
    ])
  })
  test('`bun --cwd apps/web lint` starts the script of apps/web', () => {
    const dir = repository({ ...web({ lint: 'eslint .' }), '.github/workflows/ci.yml': workflow('bun --cwd apps/web lint') })
    expect(checkRepository(dir)).toEqual({ formatsWithBun: false, lintsWithBun: false, problems: [] })
  })
  test('`bun lint --cwd apps/web` still starts the root script', () => {
    const dir = repository({ ...web({}, { lint: 'eslint .' }), '.github/workflows/ci.yml': workflow('bun lint --cwd apps/web') })
    expect(checkRepository(dir).lintsWithBun).toBe(false)
  })
  test.each(['bun --cwd apps/web eslint', 'bun run --cwd apps/web eslint'])('`%s` runs a script or the tool', (run) => {
    const lint = { 'check:lint': LINT }
    expect(check({ ...web({ eslint: 'true' }, lint), '.github/workflows/ci.yml': workflow(run) })).toEqual([])
    expect(found({ ...web({}, { ...lint, eslint: 'true' }), '.github/workflows/ci.yml': workflow(run) })).toEqual(['.github/workflows/ci.yml:6 runs `eslint`'])
  })
})

test('an ESLint plugin named in package.json `eslintConfig` is in use', () => {
  const plugins = { 'eslint-plugin-solid': '1', 'eslint-plugin-unused': '1' }
  const extra = { eslintConfig: { plugins: ['solid'], extends: ['plugin:solid/recommended'] }, devDependencies: plugins }
  expect(found({ 'package.json': { scripts: { lint: LINT }, ...extra } })).toEqual(['package.json:15 depends on `eslint-plugin-unused`'])
})

describe('ESLint packages stay while `bun lint` reads an ESLint config', () => {
  const packages = { devDependencies: { eslint: '9', 'eslint-config-next': '16', 'eslint-plugin-solid': '1' } }
  const eslintrc = { extends: ['next/core-web-vitals'], plugins: ['solid'] }
  const files = (extra: object = packages, script = LINT): Files => ({ 'package.json': { scripts: { lint: script }, ...extra } })
  const all = ['eslint', 'eslint-config-next', 'eslint-plugin-solid'].map((name, i) => `package.json:${6 + i} depends on \`${name}\``)

  test.each<[string, string | object]>([
    ['.eslintrc.json', eslintrc],
    ['eslint.config.js', "const next = require('eslint-config-next/flat')\nconst solid = require('eslint-plugin-solid')"],
    ['apps/web/.eslintrc.json', eslintrc],
  ])('with %s', (file, content) => expect(found({ ...files(packages, `${LINT} --no-config-lookup`), [file]: content })).toEqual([]))
  test('with `eslintConfig` in package.json', () => expect(check(files({ eslintConfig: eslintrc, ...packages }))).toEqual([]))
  test('with a [lint] section in bunfig.toml, which Bun merges with the ESLint config', () => {
    expect(check({ ...files(), '.eslintrc.json': eslintrc, 'bunfig.toml': '[lint.rules]\neqeqeq = "error"\n' })).toEqual([])
  })
  test('a package that the ESLint config does not name is still a problem', () => {
    expect(found({ ...files(), '.eslintrc.json': { extends: ['next'] } })).toEqual([all[2] ?? ''])
    expect(found({ ...files(), '.eslintrc.json': { plugins: ['solid'] } })).toEqual([all[1] ?? ''])
  })
  test('running eslint is still a problem', () => {
    expect(found({ ...files(packages, `${LINT} && eslint .`), '.eslintrc.json': eslintrc })).toEqual(['package.json:3 runs `eslint`'])
  })
  test('without an ESLint config every package is a problem', () => {
    expect(found({ ...files(packages, `${LINT} --no-config-lookup`) })).toEqual(all)
    expect(found({ ...files(), 'bunfig.toml': '[lint]\n' })).toEqual(all)
  })
  test('an oxlint config wins, so the ESLint config and its packages are left over', () => {
    expect(found({ ...files(), '.eslintrc.json': eslintrc, ...CONFIG })).toEqual(['.eslintrc.json:1 is not read by `bun lint`', ...all])
    expect(found({ ...files(), 'apps/web/eslint.config.js': "require('eslint-config-next')", 'oxlint.config.ts': '' })).toEqual([
      'apps/web/eslint.config.js:1 is not read by `bun lint`', ...all,
    ])
    expect(found({ ...files({ eslintConfig: eslintrc }), ...CONFIG })).toEqual(['package.json:5 is not read by `bun lint`'])
  })
  test('an oxlint config in another package does not win', () => {
    expect(check({ ...files(), '.eslintrc.json': eslintrc, 'apps/web/.oxlintrc.json': '{}' })).toEqual([])
  })
  test.each(['--flavor=eslint', '-c .eslintrc.json', '--config=.eslintrc.json'])('`%s` picks the ESLint config', (flag) => {
    expect(check({ ...files(packages, `${LINT} ${flag}`), '.eslintrc.json': eslintrc, ...CONFIG })).toEqual([])
  })
  test('a leftover ESLint config is not a problem while oxlint does the linting', () => {
    expect(check({ ...formatOnly({ lint: 'oxlint' }, packages), '.eslintrc.json': eslintrc, ...CONFIG })).toEqual([])
  })
})

describe('oxlint and oxfmt packages', () => {
  const packages = { devDependencies: { oxfmt: '0', oxlint: '1', 'oxlint-tsgolint': '7' } }
  test('are problems when nothing uses them', () => expect(check(moved({}, packages))).toHaveLength(3))
  test.each([
    ['.vscode/settings.json', '{\n  // format on save\n  "editor.defaultFormatter": "oxc.oxc-vscode",\n}'],
    ['.vscode/settings.json', '{ "oxc.typeAware": true }'],
    ['.zed/settings.json', '{ "lsp": { "oxlint": {} } }'],
  ])('are allowed with %s %s', (file, text) => expect(check({ ...moved({}, packages), [file]: text })).toEqual([]))
  test('a comment about oxc does not count', () => {
    expect(check({ ...moved({}, packages), '.vscode/settings.json': '{\n  // oxc.oxc-vscode\n}' })).toHaveLength(3)
  })
  test.each([
    ['oxfmt.config.ts', "import {\n  defineConfig,\n} from 'oxfmt'\nexport default defineConfig({})", 'oxfmt'],
    ['oxlint.config.ts', 'import { defineConfig } from "oxlint"', 'oxlint'],
    ['packages/rules/test/tester.ts', "import { RuleTester } from 'oxlint/plugins-dev'", 'oxlint'],
    ['tools/run.cjs', "require('oxfmt')", 'oxfmt'],
    ['test/format.test.ts', "Bun.spawnSync([join(repo, 'node_modules/.bin/oxfmt'), '--check'])", 'oxfmt'],
  ])('%s keeps the package it uses', (file, text, name) => {
    expect(check({ ...moved({}, { devDependencies: { [name]: '1' } }), [file]: text })).toEqual([])
  })
  test.each([
    ['src/a.ts', "import x from 'oxfmt-extra'\nconst name = 'oxfmt'"],
    ['README.md', "import { defineConfig } from 'oxfmt'"],
  ])('%s that only mentions a package does not keep it', (file, text) => {
    expect(found({ ...moved({}, { devDependencies: { oxfmt: '1' } }), [file]: text })).toEqual(['package.json:7 depends on `oxfmt`'])
  })
  test('a repository that formats with Bun and lints with oxlint gets no lint warnings', () => {
    expect(check({
      ...formatOnly({ lint: 'oxlint --type-aware', x: 'bun lint' }, { devDependencies: { ...packages.devDependencies, '@oxlint/plugins': '1', 'eslint-plugin-solid': '1' } }),
      'oxfmt.config.ts': "import { defineConfig } from 'oxfmt'",
      'oxlint.config.ts': "import { defineConfig } from 'oxlint'\nexport default defineConfig({ plugins: ['jsdoc'] })",
      'lefthook.yml': 'pre-commit:\n  jobs:\n    - run: bun oxlint --fix {staged_files}\n',
    })).toEqual([])
  })
  test('running them is still a problem', () => {
    expect(check({ ...moved({ x: 'oxlint && oxfmt' }, packages), '.vscode/settings.json': '{ "oxc.enable": true }' })).toHaveLength(2)
  })
})

describe('flags for bun lint and bun fmt', () => {
  test.each([
    LINT, 'bun lint --no-script --threads 2', 'bun lint --concurrency=8 --no-script', 'bun --no-script lint --threads=4 --fix',
    'bun lint --no-script --threads=$THREADS', 'bun lint --help', 'bun lint --rules', 'bun fmt --doctor',
  ])('accepts `%s`', (script) => expect(check(moved({ x: script }))).toEqual([]))
  test.each([
    ['bun lint --threads=4', '`--no-script`'],
    ['bun lint --no-script', '`--threads=4`'],
    ['bun lint --no-script --threads=0', '`--threads=4`'],
    ['bun lint --no-script --threads', '`--threads=4`'],
    ['bun fmt --check', '`--no-script`'],
  ])('`%s` lacks %s', (script, flag) => {
    // The lint script has another name, so `bun lint` is Bun's own command.
    const problems = check({ ...CONFIG, 'package.json': { scripts: { 'check:lint': LINT, format: FMT, x: script } } })
    expect(problems).toHaveLength(1)
    expect(problems[0]).toStartWith(`package.json:5 runs \`${script.split(' ').slice(0, 2).join(' ')}\` without ${flag}:`)
  })
  test('one message lists every missing flag', () => {
    expect(check({ 'package.json': { scripts: { x: 'bun lint' } } })).toEqual([
      'package.json:3 runs `bun lint`, but this repo has no lint config, so nothing here says which rules apply. Run `bun lint --init`, which adds a `[lint]` section to bunfig.toml and keeps the default rules.',
      'package.json:3 runs `bun lint` without `--no-script`, `--threads=4`: a package script named `lint` would run instead; it takes every CPU core. Add them.',
    ])
  })
  test('`bun lint` that starts the script is ambiguous once linting moved', () => {
    const problems = check({ ...moved(), '.github/workflows/ci.yml': workflow('bun lint') })
    expect(problems).toHaveLength(1)
    expect(problems[0]).toContain('Write `bun run lint`')
  })
})

describe('lint config', () => {
  const files = { 'package.json': { scripts: { x: LINT } } }
  test('is required, or the command must pick one', () => {
    expect(check(files)).toHaveLength(1)
    // `--no-config-lookup` also turns the default rules off, so it is not the advice.
    expect(check(files)[0]).not.toContain('--no-config-lookup')
    expect(check({ ...files, 'bunfig.toml': '[lint]\n' })).toEqual([])
    expect(check({ 'package.json': { scripts: { x: `${LINT} --no-config-lookup` } } })).toEqual([])
    expect(check({ 'package.json': { scripts: { x: `${LINT} -c tools/lint.json` } } })).toEqual([])
  })
  test.each(['oxlint.config.ts', '.oxlintrc.json', 'eslint.config.mjs', '.eslintrc.cjs', '.eslintrc'])('can be %s', (file) => {
    expect(check({ ...files, [file]: '' })).toEqual([])
  })
  test('can be the [lint] section of bunfig.toml, and no other section', () => {
    expect(check({ ...files, 'bunfig.toml': '[test]\ncoverage = true\n\n[lint.rules]\neqeqeq = "error"\n' })).toEqual([])
    expect(check({ ...files, 'bunfig.toml': '[test]\ncoverage = true\n# [lint]\n' })).toHaveLength(1)
  })
  test('can sit next to the package that lints', () => {
    const app = { 'apps/web/.oxlintrc.json': '{}', 'apps/web/package.json': { scripts: { x: LINT } } }
    expect(check({ 'package.json': {}, ...app })).toEqual([])
    expect(check({ 'package.json': { scripts: { x: `cd apps/web && ${LINT}` } }, ...app })).toEqual([])
    expect(check({ 'package.json': { scripts: { x: LINT } }, ...app })).toHaveLength(1)
  })
})

describe('setup-bun', () => {
  const SHA = '0c5077e51419868618aeaa5fe8019c62421857d6'
  const PINNED = { 'package.json': { packageManager: 'bun@1.5.0' } }
  const step = (ref: string, version = '') =>
    `on: push\njobs:\n  test:\n    steps:\n      - run: echo setup\n      - uses: oven-sh/setup-bun${ref}\n${version && `        with:\n          ${version}\n`}`
  const ci = (text: string, files: Files = PINNED) => check({ ...files, '.github/workflows/ci.yml': text })

  test.each(['@v2', '@main', '@0c5077e', ''])('rejects the ref `%s`', (ref) => {
    const problems = ci(step(ref))
    expect(problems).toHaveLength(1)
    expect(problems[0]).toStartWith(`.github/workflows/ci.yml:6 uses \`oven-sh/setup-bun${ref}\``)
  })
  test('accepts a full SHA with a version comment', () => expect(ci(step(`@${SHA} # v2.2.0`))).toEqual([]))
  test.each(['bun-version: 1.5.0', 'bun-version: "1.5.0"', 'bun-version-file: ${{ inputs.file }}', 'bun-version: ${{ matrix.bun }}'])(
    'accepts `%s`', (version) => expect(ci(step(`@${SHA}`, version), { 'package.json': {} })).toEqual([]))
  test.each(['latest', 'canary', '1.5', '1.x', '^1.5.0', '1'])('rejects `bun-version: %s`, even with a pinned packageManager', (version) => {
    const problems = ci(step(`@${SHA}`, `bun-version: ${version}`))
    expect(problems).toHaveLength(1)
    expect(problems[0]).toStartWith(`.github/workflows/ci.yml:8 installs Bun \`${version}\``)
  })
  test.each([{}, { packageManager: 'bun@^1.5.0' }, { packageManager: 'pnpm@9.0.0' }])('needs an exact version, not %p', (manifest) => {
    expect(ci(step(`@${SHA}`), { 'package.json': manifest })[0]).toContain('installs Bun without an exact version')
  })
  test.each<[string, string | object]>([
    ['.bun-version', '1.5.0\n'],
    ['.tool-versions', 'nodejs 24.1.0\nbun 1.5.0\n'],
    ['package.json', { packageManager: 'bun@1.5.0' }],
    ['package.json', { engines: { bun: '1.5.0' } }],
    ['apps/web/package.json', { packageManager: 'bun@1.5.0' }],
  ])('accepts an exact version in %s %p', (file, content) => {
    expect(ci(step(`@${SHA}`, `bun-version-file: ${file}`), { [file]: content })).toEqual([])
    expect(ci(step(`@${SHA}`, `bun-version-file: ./${file}`), { [file]: content })).toEqual([])
  })
  test.each<[string, string | object, string]>([
    ['.bun-version', 'latest\n', 'latest'],
    ['.tool-versions', 'nodejs 24.1.0\nbun 1.5\n', '1.5'],
    ['package.json', { packageManager: 'bun@^1.5.0' }, '^1.5.0'],
    ['package.json', { engines: { bun: '>=1.5.0' } }, '>=1.5.0'],
  ])('rejects a loose version in %s %p', (file, content, version) => {
    const problems = ci(step(`@${SHA}`, `bun-version-file: ${file}`), { [file]: content })
    expect(problems).toHaveLength(1)
    expect(problems[0]).toStartWith(`.github/workflows/ci.yml:8 installs Bun \`${version}\` from ${file},`)
  })
  test('a version file that is not tracked, or names no Bun, falls back to package.json like setup-bun does', () => {
    const files = { '.tool-versions': 'nodejs 24.1.0\n' }
    for (const file of ['.bun-version', '.tool-versions', 'versions.txt']) {
      expect(ci(step(`@${SHA}`, `bun-version-file: ${file}`), { ...PINNED, ...files })).toEqual([])
      expect(ci(step(`@${SHA}`, `bun-version-file: ${file}`), { 'package.json': {}, ...files })[0]).toContain('installs Bun without an exact version')
    }
  })
  test('a shared action or workflow reads the version file of its caller', () => {
    const action = `runs:\n  using: composite\n  steps:\n    - uses: oven-sh/setup-bun@${SHA}\n      with:\n        bun-version-file: package.json\n`
    expect(check({ 'actions/web/action.yml': action })).toEqual([])
    const reusable = step(`@${SHA}`, 'bun-version-file: package.json').replace('on: push', 'on:\n  workflow_call:')
    expect(ci(reusable, {})).toEqual([])
    expect(ci(reusable, { 'package.json': { packageManager: 'bun@1.x' } })).toHaveLength(1)
  })
  test('is checked in composite actions', () => {
    const action = `name: Setup\nruns:\n  using: composite\n  steps:\n    - uses: oven-sh/setup-bun@v2\n`
    expect(check({ ...PINNED, '.github/actions/setup/action.yml': action })[0]).toStartWith('.github/actions/setup/action.yml:5 uses')
  })
})

describe('matches commands, not text', () => {
  test.each([
    'echo "biome"', "echo 'run eslint .'", 'echo prettier', 'grep -r eslint src', 'node tools/oxlint/run.js', './tools/oxlint',
    'sh tools/oxlint/test.sh', 'for f in tools/oxlint/*.ts; do node $f || exit 1; done', 'bun add -d eslint', 'bun remove prettier',
    'bun test eslint', 'command -v eslint', 'which biome', 'git checkout -- prettier', 'rm -rf node_modules/eslint',
    'bun run test:oxlint-plugin', 'true # eslint .', 'bun run --filter "*" lint', 'cat <<EOF\neslint .\nEOF',
    'case $1 in eslint) echo a;; prettier|biome) echo b;; esac', 'eslint() { echo no; }', 'ls > eslint', 'LINTER=eslint true',
    'npm run eslint', 'concurrently -n eslint,biome "bun run a"',
  ])('ignores `%s`', (script) => expect(check(moved({ x: script }))).toEqual([]))

  test('a script named after a tool is a script', () => {
    expect(check(moved({ eslint: LINT, x: 'bun eslint && bun run eslint && yarn eslint' }))).toEqual([])
  })

  test.each([
    'cd apps && eslint .', 'tsc || eslint .', 'tsc; eslint .', 'tsc & eslint .', 'git diff --name-only | xargs -n 10 eslint',
    'NODE_ENV=test eslint .', 'env -u CI A=1 eslint .', 'npx --yes eslint .', 'npx -p eslint eslint .', 'bun x eslint',
    'bun --bun run eslint', 'pnpm exec eslint', 'pnpm dlx eslint', 'yarn eslint', 'npm exec -- eslint .',
    'node_modules/.bin/eslint .', './node_modules/.bin/eslint', 'node node_modules/eslint/bin/eslint.js', 'bash -lc "eslint ."',
    "sh -c 'cd a && eslint .'", 'if ! eslint .; then exit 1; fi', '(eslint .)', 'echo "$(eslint .)"', 'echo `eslint .`',
    'timeout -k 5 60 eslint .', 'op run -- eslint .', 'concurrently -n a,b "bun run a" "eslint ."',
    'find . -name "*.js" -exec eslint {} +', '"eslint" .', 'bun \\\n  eslint .', 'eslint . 2>&1 >/dev/null',
    'cat <<EOF\ntext\nEOF\neslint .', 'case $1 in a) eslint .;; esac',
  ])('finds eslint in `%s`', (script) => {
    const problems = check(moved({ x: script }))
    expect(problems).toHaveLength(1)
    expect(problems[0]).toContain('runs `eslint`')
  })
})

describe('hooks and workflows', () => {
  test('a workflow points at the exact line; names, comments and other shells do not match', () => {
    expect(found({
      ...moved(),
      '.github/workflows/ci.yml': `name: eslint
on: push
jobs:
  eslint:
    name: prettier
    runs-on: ubuntu-latest
    steps:
      # - run: eslint .
      - name: biome check
        run: echo ok
      - run: |
          # eslint .

          echo "eslint ."
          bun install
          bun eslint \\
            --fix
      - shell: python
        run: |
          eslint = 1
      - run: >-
          echo folded &&
          prettier --check .
      - run: "biome lint ."
      - { name: flow, run: oxfmt }
      - run: \${{ inputs.command }}
`,
    })).toEqual([
      '.github/workflows/ci.yml:16 runs `eslint`',
      '.github/workflows/ci.yml:23 runs `prettier`',
      '.github/workflows/ci.yml:24 runs `biome lint`',
      '.github/workflows/ci.yml:25 runs `oxfmt`',
    ])
  })
  test('commands passed to the shared Bun components are commands', () => {
    expect(found({
      ...moved(),
      '.github/workflows/ci.yml': `on: push
jobs:
  bun:
    uses: darkroomengineering/.github/.github/workflows/bun-ci.yml@main
    with:
      id: eslint
      lint: bun oxlint
  web:
    steps:
      - uses: darkroomengineering/.github/actions/bun-web-ci@main
        with:
          oxlint-annotations: 'true'
`,
    })).toEqual(['.github/workflows/ci.yml:7 runs `oxlint`', '.github/workflows/ci.yml:12 runs `oxlint`'])
  })
  test.each<[string, string | object, number]>([
    ['lefthook.yml', 'pre-commit:\n  jobs:\n    - name: eslint\n      group:\n        jobs:\n          - run: eslint {staged_files}\n', 6],
    ['.husky/pre-commit', '#!/bin/sh\n# eslint\nbunx eslint .\n', 3],
    ['.lintstagedrc', '{\n  "*.ts": ["eslint --fix"]\n}', 2],
    ['.lintstagedrc.yaml', "'*.ts':\n  - eslint --fix\n", 2],
    ['.lintstagedrc.json', { '*.ts': 'eslint --fix' }, 2],
    ['lint-staged.config.mjs', "import { x } from 'eslint'\n// 'eslint .'\nexport default {\n  '*.ts': (files) => `eslint ${files.join(' ')}`,\n}\n", 4],
    ['packages/ui/package.json', { name: 'ui', scripts: { lint: 'eslint .' } }, 4],
    ['actions/lint/action.yaml', 'runs:\n  using: composite\n  steps:\n    - shell: bash\n      run: eslint .\n', 5],
  ])('reads %s', (file, content, line) => {
    const problems = check({ ...moved(), [file]: content })
    expect(problems).toHaveLength(1)
    expect(problems[0]).toStartWith(`${file}:${line} runs \`eslint\``)
  })
  test('reads lint-staged in package.json', () => {
    expect(check(moved({}, { 'lint-staged': { '*.js': 'eslint --fix' } }))[0]).toStartWith('package.json:7 runs `eslint`')
  })
})

describe('lint comments that switch React Compiler off', () => {
  const NEXT_ON = { 'next.config.ts': 'export default { reactCompiler: true }' }
  const NEXT_LINE = '// eslint-disable-next-line react-hooks/exhaustive-deps'
  const withComment = (files: Files, comment = NEXT_LINE): Files => ({ ...moved(), ...files, 'src/a.tsx': `const a = 1\n${comment}\n` })

  test('says what happens and what to write', () => {
    expect(check(withComment(NEXT_ON))).toEqual([
      'src/a.tsx:2 has an `eslint-disable-next-line react-hooks/exhaustive-deps` comment, so React Compiler skips the whole component or hook and it loses automatic memoization. Write `oxlint-disable-next-line react-hooks/exhaustive-deps` instead: the linter still obeys it and the compiler ignores it.',
    ])
  })
  test('a comment that covers a block says how far it reaches', () => {
    expect(check(withComment(NEXT_ON, '/* eslint-disable react-hooks/rules-of-hooks */'))).toEqual([
      'src/a.tsx:2 has an `eslint-disable react-hooks/rules-of-hooks` comment, so React Compiler skips every component and hook from here to the matching `eslint-enable`, or to the end of the file, and they lose automatic memoization. Write `oxlint-disable react-hooks/rules-of-hooks` instead, and `oxlint-enable` where it ends: the linter still obeys it and the compiler ignores it.',
    ])
  })
  test.each([
    `  ${NEXT_LINE} -- runs once`, '/* eslint-disable-next-line react-hooks/exhaustive-deps */', '{/* eslint-disable-next-line react-hooks/rules-of-hooks */}',
    'run() // eslint-disable-next-line react-hooks/exhaustive-deps', `log("it's") ${NEXT_LINE}`, `${NEXT_LINE} -- it's fine, isn't it`, '/*\n * eslint-disable react-hooks/exhaustive-deps\n */',
    '// eslint-disable-next-line react-hooks/exhaustive-deps, no-console', '// runs once, so eslint-disable-next-line react-hooks/exhaustive-deps',
  ])('finds %j', (comment) => expect(check(withComment(NEXT_ON, comment))).toHaveLength(1))
  // The compiler does not skip a component for any of these.
  test.each([
    '// oxlint-disable-next-line react-hooks/exhaustive-deps', '/* oxlint-disable react-hooks/rules-of-hooks */',
    '// eslint-disable-next-line no-console', '// eslint-disable-next-line', '// eslint-disable-next-line react-hooks/refs',
    '// eslint-disable-line react-hooks/exhaustive-deps', '// eslint-disable-next-line no-console, react-hooks/exhaustive-deps',
    '/* eslint-enable react-hooks/exhaustive-deps */', `const text = '${NEXT_LINE}'`, 'const rule = "eslint-disable react-hooks/exhaustive-deps"',
    `const text = "  ${NEXT_LINE}"`, `write(\`  ${NEXT_LINE}\\n\`)`,
  ])('leaves %j alone', (comment) => expect(check(withComment(NEXT_ON, comment))).toEqual([]))

  test.each<[string, string | object]>([
    ['next.config.ts', 'export default { experimental: { reactCompiler: { compilationMode: "annotation" } } }'],
    ['next.config.mjs', 'const url = "https://a.b"; const config = {}; config.reactCompiler = true'],
    ['next.config.js', 'const reactCompiler = true; module.exports = { reactCompiler }'],
    ['apps/web/next.config.js', 'module.exports = { "reactCompiler": process.env.CI === "1" }'],
    ['vite.config.ts', 'export default { plugins: [react({ babel: { plugins: ["babel-plugin-react-compiler"] } })] }'],
    ['vite.config.mts', 'import react, { reactCompilerPreset } from "@vitejs/plugin-react"'],
    ['babel.config.js', 'module.exports = { plugins: [["babel-plugin-react-compiler", {}]] }'],
    ['.babelrc', '{ "plugins": ["babel-plugin-react-compiler"] }'],
    ['app.json', { expo: { experiments: { reactCompiler: true } } }],
    ['packages/ui/package.json', { devDependencies: { 'babel-plugin-react-compiler': '1.0.0' } }],
  ])('%s turns the compiler on: %j', (file, content) => expect(check(withComment({ [file]: content }))).toHaveLength(1))
  test.each<[string, string | object]>([
    ['next.config.ts', 'export default { reactCompiler: false }'],
    ['next.config.ts', 'export default { env: { label: "reactCompiler" } }'],
    ['next.config.ts', 'export default {\n  // reactCompiler: true,\n  /* reactCompiler: true */\n}'],
    ['app.json', { expo: { experiments: { reactCompiler: false } } }],
    ['vite.config.ts', '// babel-plugin-react-compiler\nexport default {}'],
    ['docs/notes.ts', 'export const reactCompiler = true'],
    ['package.json', { scripts: { lint: LINT }, peerDependencies: { 'babel-plugin-react-compiler': '1.0.0' } }],
  ])('%s leaves the compiler off: %j', (file, content) => expect(check(withComment({ [file]: content }))).toEqual([]))
  test('Next.js ignores the installed plugin until its config turns the compiler on', () => {
    const plugin = { devDependencies: { 'babel-plugin-react-compiler': '1.0.0' } }
    const next = (config: string) => check({ ...withComment({ 'next.config.ts': config }), ...moved({}, plugin) })
    expect(next('export default {}')).toEqual([])
    expect(next('export default { reactCompiler: true }')).toHaveLength(1)
  })
  test('applies when oxlint does the linting, and not when ESLint or Biome does', () => {
    const lint = (script: string) => check({ ...withComment(NEXT_ON), 'package.json': { scripts: { lint: script } } })
    expect(lint('oxlint')).toHaveLength(1)
    expect(lint('eslint .')).toEqual([])
    expect(lint('biome lint')).toEqual([])
  })
  test('reads tracked source files only', () => {
    expect(check({ ...withComment(NEXT_ON, ''), 'node_modules/a/a.js': NEXT_LINE, 'README.md': NEXT_LINE })).toEqual([])
  })
})

describe('repositories and files the check cannot use', () => {
  test('no package.json', () => expect(check({ 'README.md': '# eslint' })).toEqual([]))
  test('no files at all', () => expect(check({})).toEqual([]))
  test.each([
    ['package.json', '{\n  "scripts": {\n    "lint": \n  }\n}', 'JSON'],
    ['.github/workflows/ci.yml', 'jobs:\n  a:\n - b: [\n', 'YAML'],
    ['lefthook.yml', 'a: [\n', 'YAML'],
  ])('malformed %s is reported', (file, text, format) => {
    const problems = check({ [file]: text })
    expect(problems).toHaveLength(1)
    expect(problems[0]).toStartWith(`${file}:`)
    expect(problems[0]).toContain(`is not valid ${format}, so it was not checked`)
  })
  test('a malformed file does not hide problems in the others', () => {
    expect(check({ ...moved({ x: 'eslint .' }), 'packages/a/package.json': '{' })).toHaveLength(2)
  })
  test.each(['[]', '"text"', '{"scripts": [], "devDependencies": null}', '{"scripts": {"a": 1}}'])('package.json with %s does not crash', (text) => {
    expect(() => check({ 'package.json': text })).not.toThrow()
  })
  test.each(['', 'jobs:', 'jobs: 1', 'jobs: { a: null }', 'jobs: { a: { steps: [null, 1, { run: 2 }] } }'])('a workflow with `%s` does not crash', (text) => {
    expect(check({ '.github/workflows/ci.yml': text })).toEqual([])
  })
  test('a file that cannot be read is reported, a deleted one is not', () => {
    const dir = repository({ ...moved(), 'a/package.json': '{}', 'b/package.json': '{}', 'lefthook.yml': 'a: 1' })
    rmSync(join(dir, 'a'), { recursive: true })
    chmodSync(join(dir, 'b/package.json'), 0)
    chmodSync(join(dir, 'lefthook.yml'), 0)
    expect(checkRepository(dir).problems).toEqual(['b/package.json', 'lefthook.yml'].map((file) => ({
      file, line: 1, message: 'could not be read, so it was not checked (EACCES). Fix the file or its permissions.',
    })))
  })
  test('untracked files, node_modules and links are not read', () => {
    expect(checkRepository(repository(moved({ x: 'eslint .' }), { track: false })).problems).toEqual([])
    expect(check({ ...moved(), 'node_modules/a/package.json': { scripts: { x: 'eslint .' } } })).toEqual([])
    const dir = repository(moved())
    const outside = join(repository({ 'package.json': { scripts: { x: 'eslint .' } } }), 'package.json')
    mkdirSync(join(dir, 'linked'))
    symlinkSync(outside, join(dir, 'linked/package.json'))
    Bun.spawnSync(['git', '-C', dir, 'add', '-A'])
    expect(checkRepository(dir).problems).toEqual([])
  })
})

describe('output', () => {
  const run = (dir: string, enforce?: string) => {
    const result = Bun.spawnSync([process.execPath, join(import.meta.dir, 'check.ts'), dir], { env: { ...process.env, ENFORCE: enforce } })
    return { code: result.exitCode, text: result.stdout.toString() }
  }
  test('warns and passes by default, fails when enforced', () => {
    const dir = repository(moved({ x: 'eslint .' }))
    const warning = run(dir)
    expect(warning.code).toBe(0)
    expect(warning.text).toStartWith('::warning file=package.json,line=5,title=Bun toolchain::package.json:5: runs `eslint`')
    const error = run(dir, 'true')
    expect(error.code).toBe(1)
    expect(error.text).toStartWith('::error file=package.json,line=5')
  })
  test('passes a clean repository when enforced', () => expect(run(repository(moved()), 'true').code).toBe(0))
  test('rejects an unknown enforce value', () => expect(run(repository({}), 'yes').code).toBe(1))
  test('a folder that is not a repository warns, and fails when enforced', () => {
    const dir = mkdtempSync(join(root, 'plain-'))
    const warning = run(dir)
    expect(warning.code).toBe(0)
    expect(warning.text).toStartWith('::warning::The Bun toolchain check could not run: git ls-files failed')
    expect(run(dir, 'true').code).toBe(1)
  })
  test('text from the repository cannot start another workflow command', () => {
    expect(annotation('warning', { file: 'a,b:c\n::error::x', line: 1, message: '100%\n::error::y' })).toBe(
      '::warning file=a%2Cb%3Ac%0A%3A%3Aerror%3A%3Ax,line=1,title=Bun toolchain::a,b:c%0A::error::x:1: 100%25%0A::error::y')
  })
})

describe('blocking in the default-branch gate', () => {
  /** What the check writes for later steps, or undefined when it writes nothing. */
  const output = (dir: string, enforce = 'false') => {
    const file = join(root, `output-${count++}`)
    Bun.spawnSync([process.execPath, join(import.meta.dir, 'check.ts'), dir], { env: { ...process.env, ENFORCE: enforce, GITHUB_OUTPUT: file } })
    return existsSync(file) ? readFileSync(file, 'utf8') : undefined
  }
  test('the check gives later steps its number of problems, enforced or not', () => {
    const dir = repository(moved({ x: 'eslint .', y: 'prettier .' }))
    expect(output(dir)).toBe('problems=2\n')
    expect(output(dir, 'true')).toBe('problems=2\n')
    expect(output(repository(moved()))).toBe('problems=0\n')
  })
  test('a check that could not run gives no number', () => {
    expect(output(mkdtempSync(join(root, 'plain-')))).toBeUndefined()
  })

  const read = (file: string) => asObject(Bun.YAML.parse(readFileSync(join(import.meta.dir, file), 'utf8')))
  const { steps } = asObject(asObject(read('../../.github/workflows/ci-gate.yml').jobs).check)
  const step = (name: string) => (Array.isArray(steps) ? steps : []).find((item) => asObject(item).name === name)
  test('the action passes the number on', () => {
    expect(read('action.yml').outputs).toMatchObject({ problems: { value: '${{ steps.check.outputs.problems }}' } })
  })
  test('only the number of problems can fail the gate, never the check itself', () => {
    expect(step('Check the Bun toolchain')).toMatchObject({ id: 'toolchain', 'continue-on-error': true, 'timeout-minutes': 3 })
    // A missing number is an empty string, which counts as 0 in this comparison.
    expect(step('Decide whether the problems block')).toMatchObject({
      if: "env.BLOCK_ON_TOOLCHAIN_PROBLEMS == 'true' && steps.toolchain.outputs.problems > 0",
    })
    expect(step('Block on Bun toolchain problems')).toMatchObject({ if: '${{ !cancelled() && steps.blocking.outputs.problems > 0 }}' })
  })
  test('the decision comes before any of the project\'s own code, which could change the switch', () => {
    const names = (Array.isArray(steps) ? steps : []).map((item) => asObject(item).name)
    const decision = names.indexOf('Decide whether the problems block')
    expect(decision).toBe(names.indexOf('Check the Bun toolchain') + 1)
    expect(decision).toBeLessThan(names.indexOf('Install dependencies'))
  })
})
