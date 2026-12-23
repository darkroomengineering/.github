// Reports where a repository that formats or lints with Bun has drifted back to another tool.
//
//   bun check.ts <repository>     (ENFORCE=true makes problems errors and exits 1)
//
// It reads tracked files only and never runs anything from the repository.

import { appendFileSync } from 'node:fs'
import { basename, dirname, normalize } from 'node:path/posix'
import {
  ancestors, asObject, asString, type Command, escapeRegExp, isDynamic, keyLine, type Problem, Repository, type SetupBunStep,
} from './repository'
import { flagName, flagValue } from './shell'

interface Report {
  formatsWithBun: boolean
  lintsWithBun: boolean
  problems: Problem[]
}

const OXLINT_CONFIG = /(?:^|\/)(?:oxlint\.config\.\w+|\.oxlintrc\.jsonc?)$/
const ESLINT_CONFIG = /(?:^|\/)(?:eslint\.config\.\w+|\.eslintrc(?:\.\w+)?)$/
const BIOME_CONFIG = /(?:^|\/)\.?biome\.jsonc?$/
const EXACT_VERSION = /^(?:bun-)?v?\d+\.\d+\.\d+(?:[-+][\w.+-]+)?$/

const NEXT_CONFIG = /(?:^|\/)next\.config\.\w+$/
/** Expo's `app.json`, Babel, and the bundlers that take Babel plugins. */
const COMPILER_CONFIG = /(?:^|\/)(?:app\.(?:json|config\.\w+)|\.babelrc(?:\.\w+)?|(?:babel|vite|astro|electron\.vite|webpack|rspack|rsbuild|rollup|rolldown)\.config\.\w+)$/
const COMPILER_PLUGIN = 'babel-plugin-react-compiler'
/** The option in Next.js and Expo, unless it is switched off. */
const COMPILER_OPTION = /\breactCompiler(?:["']?\s*[:=](?!=|\s*(?:false|null|undefined)\b)|\s*[,}])/

const FORMATTERS = new Set(['prettier', 'oxfmt', 'biome format', 'biome check', 'biome ci'])
const LINTERS = new Set(['eslint', 'next lint', 'oxlint', 'biome lint', 'biome check', 'biome ci'])
const USE_FMT = '`bun fmt --no-script` (with `--check` in CI)'
const USE_LINT = '`bun lint --no-script --threads=4`'

export function checkRepository(root: string): Report {
  const repository = new Repository(root)
  const { commands, setupBunSteps, problems } = repository
  const hasMovedTo = (tool: string) => commands.some(({ call }) => call.tool === tool && !call.runsScript)
  const moved = { formatsWithBun: hasMovedTo('bun fmt'), lintsWithBun: hasMovedTo('bun lint') }

  for (const step of setupBunSteps) checkSetupBun(repository, step)
  if (moved.formatsWithBun || moved.lintsWithBun) {
    const lintConfigs = readLintConfigs(repository)
    for (const command of commands) {
      if (command.call.tool.startsWith('bun ')) checkBunCommand(repository, moved, lintConfigs, command)
      else checkRetiredTool(repository, moved, command)
    }
    checkDependencies(repository, moved, lintConfigs)
    for (const { file, line } of moved.lintsWithBun ? lintConfigs.unread : []) {
      repository.report(file, line, 'is not read by `bun lint`, because an oxlint config wins over an ESLint config. Move the rules you need to the oxlint config and delete this one.')
    }
  }
  if (moved.lintsWithBun) {
    for (const file of repository.files.filter((name) => BIOME_CONFIG.test(name))) {
      repository.report(file, 1, 'configures Biome, but this repo lints with Bun, which does not read this file. Move the rules you need to `[lint]` in bunfig.toml and delete it.')
    }
  }

  // ESLint does not read `oxlint-disable`, so the advice only works where oxlint or Bun lints.
  if ((moved.lintsWithBun || hasMovedTo('oxlint')) && usesReactCompiler(repository)) checkCompilerComments(repository)

  const unique = new Map(problems.map((problem) => [`${problem.file}\0${problem.line}\0${problem.message}`, problem]))
  const sorted = [...unique.values()].sort((a, b) => (a.file === b.file ? a.line - b.line : a.file < b.file ? -1 : 1))
  return { ...moved, problems: sorted }
}

type Moved = Omit<Report, 'problems'>

function checkSetupBun(repository: Repository, step: SetupBunStep) {
  const { file, line, ref, version } = step
  if (!/^[0-9a-f]{40}$/i.test(ref)) {
    repository.report(file, line, `uses \`oven-sh/setup-bun${ref && `@${ref}`}\`, which can change without a commit here. Write \`oven-sh/setup-bun@<40-character commit SHA> # vX.Y.Z\`.`)
  }
  if (version.includes('${{') || step.versionFile.includes('${{') || step.hasDownloadUrl) return
  const versionFile = normalize(step.versionFile)
  // In a shared action or workflow, an untracked file belongs to the caller.
  if (version === '' && step.versionFile !== '' && step.isShared && !repository.files.includes(versionFile)) return

  const fromFile = version === '' && step.versionFile !== '' ? readBunVersion(repository, versionFile) : undefined
  const given = version || fromFile
  if (given) {
    if (EXACT_VERSION.test(given)) return
    const source = fromFile ? ` from ${versionFile}` : ''
    repository.report(file, step.versionLine, `installs Bun \`${given}\`${source}, which is not one exact version. Write \`bun-version: x.y.z\`, or \`bun-version-file: package.json\` with \`"packageManager": "bun@x.y.z"\`.`)
    return
  }
  if (EXACT_VERSION.test(readBunVersion(repository, 'package.json') ?? '')) return
  repository.report(file, line, 'installs Bun without an exact version. Write `"packageManager": "bun@x.y.z"` in the root package.json, or `bun-version: x.y.z` in this step.')
}

/** The version setup-bun reads from a tracked file: a version file, `packageManager` or `engines.bun`. */
function readBunVersion(repository: Repository, file: string): string | undefined {
  if (basename(file) === 'package.json') {
    const { packageManager, engines } = asObject(repository.manifests.get(dirname(file))?.json)
    return asString(packageManager).split('bun@')[1] ?? asString(asObject(engines).bun)
  }
  if (!repository.files.includes(file)) return undefined
  if (basename(file) === '.tool-versions') return /^bun\s+(.*)$/m.exec(repository.read(file) ?? '')?.[1]?.trim()
  return basename(file) === '.bun-version' || basename(file) === '.bumrc' ? repository.read(file)?.trim() : undefined
}

interface LintConfigs {
  dirs: Set<string>
  /** Contents of the configs that `bun lint` reads. */
  texts: string[]
  readsEslint: boolean
  /** ESLint configs that `bun lint` ignores because an oxlint config wins. */
  unread: { file: string; line: number }[]
}

/** Finds the configs `bun lint` looks for, and the ones it ignores. */
function readLintConfigs(repository: Repository): LintConfigs {
  const configs: LintConfigs = { dirs: new Set(), texts: [], readsEslint: false, unread: [] }
  const eslint: { file: string; line: number; text: string }[] = []
  for (const file of repository.files) {
    const isBunfig = basename(file) === 'bunfig.toml'
    const isEslint = ESLINT_CONFIG.test(file)
    const text = isBunfig || isEslint || OXLINT_CONFIG.test(file) ? repository.read(file) : undefined
    if (text === undefined) continue
    const start = isBunfig ? text.search(/^\s*(?:\[+\s*lint\s*[.\]]|lint\s*[.=])/m) : 0
    if (start < 0) continue
    configs.dirs.add(dirname(file))
    if (isEslint) eslint.push({ file, line: 1, text })
    else configs.texts.push(text.slice(start))
  }
  for (const [dir, { file, text, json }] of repository.manifests) {
    if (json.eslintConfig === undefined) continue
    configs.dirs.add(dir)
    eslint.push({ file, line: keyLine(text, 'eslintConfig'), text: JSON.stringify(json.eslintConfig) })
  }

  // An oxlint config in the same folder or above wins. A `[lint]` section in bunfig.toml is merged instead.
  const oxlintDirs = new Set(repository.files.filter((file) => OXLINT_CONFIG.test(file)).map((file) => dirname(file)))
  const picksEslint = repository.commands.some(({ call: { tool, args } }) => tool === 'bun lint' &&
    (flagValue(args, ['--flavor']) === 'eslint' || ESLINT_CONFIG.test(flagValue(args, ['--config', '-c']) ?? '')))
  for (const { file, line, text } of eslint) {
    if (!picksEslint && ancestors(dirname(file)).some((dir) => oxlintDirs.has(dir))) configs.unread.push({ file, line })
    else {
      configs.readsEslint = true
      configs.texts.push(text)
    }
  }
  return configs
}

function checkBunCommand(repository: Repository, moved: Moved, configs: LintConfigs, { file, line, dir, call }: Command) {
  const isLint = call.tool === 'bun lint'
  const script = isLint ? 'lint' : 'fmt'
  if (call.runsScript) {
    if (isLint ? moved.lintsWithBun : moved.formatsWithBun) {
      repository.report(file, line, `\`${call.tool}\` runs the package script named \`${script}\` here, not Bun's own command. Write \`bun run ${script}\` for the script, or add \`--no-script\` for Bun's command.`)
    }
    return
  }
  const missing: { flag: string; reason: string }[] = []
  if (!call.args.includes('--no-script')) {
    missing.push({ flag: '--no-script', reason: `a package script named \`${script}\` would run instead` })
  }
  if (isLint) {
    const threads = flagValue(call.args, ['--threads', '--concurrency']) ?? ''
    if (!/^[1-9]\d*$/.test(threads) && !isDynamic(threads)) {
      missing.push({ flag: '--threads=4', reason: 'it takes every CPU core' })
    }
    const hasConfig = dir === undefined || ancestors(dir).some((parent) => configs.dirs.has(parent))
    const picksConfig = call.args.some((word) => ['--no-config-lookup', '--config', '-c'].includes(flagName(word)))
    if (!hasConfig && !picksConfig) {
      repository.report(file, line, 'runs `bun lint`, but this repo has no lint config, so nothing here says which rules apply. Run `bun lint --init`, which adds a `[lint]` section to bunfig.toml and keeps the default rules.')
    }
  }
  if (missing.length === 0) return
  const flags = missing.map(({ flag }) => `\`${flag}\``).join(', ')
  const reasons = missing.map(({ reason }) => reason).join('; ')
  repository.report(file, line, `runs \`${call.tool}\` without ${flags}: ${reasons}. Add ${missing.length > 1 ? 'them' : 'it'}.`)
}

function checkRetiredTool(repository: Repository, moved: Moved, { file, line, call: { tool } }: Command) {
  // Bun's linter replaces Biome as a whole, so its formatter does not stay either.
  const lints = moved.lintsWithBun && (LINTERS.has(tool) || tool.startsWith('biome'))
  const formats = moved.formatsWithBun && FORMATTERS.has(tool)
  if (!lints && !formats) return
  const doesBoth = FORMATTERS.has(tool) && LINTERS.has(tool)
  let advice = 'Remove it'
  if (doesBoth) advice = lints ? `Write ${USE_FMT} and ${USE_LINT}` : `Write ${USE_FMT}, and \`biome lint\` for the linting`
  else if (LINTERS.has(tool)) advice = `Write ${USE_LINT}`
  else if (FORMATTERS.has(tool)) advice = `Write ${USE_FMT}`
  const purpose = lints && formats ? 'formats and lints' : lints ? 'lints' : 'formats'
  repository.report(file, line, `runs \`${tool}\`, but this repo ${purpose} with Bun. ${advice}.`)
}

function checkDependencies(repository: Repository, moved: Moved, configs: LintConfigs) {
  const editorUsesOxc = ['.vscode/settings.json', '.zed/settings.json'].some((file) => {
    const text = repository.files.includes(file) ? repository.read(file) : undefined
    return text !== undefined && mentionsOxc(repository.parse(file, text, 'JSON'))
  })
  /** Why the package has to go, or undefined when it can stay. */
  const problemWith = (name: string): string | undefined => {
    const isFormatter = name === 'prettier' || name.startsWith('prettier-plugin-') || name === 'oxfmt'
    const isEslintPart = /^(?:@[^/]+\/)?eslint-plugin(?:-|$)|^eslint-config-/.test(name)
    const isOxlint = name === 'oxlint' || name === 'oxlint-tsgolint'
    const isLinter = isEslintPart || isOxlint || name === 'eslint' || name === '@biomejs/biome'
    if (!(isFormatter && moved.formatsWithBun) && !(isLinter && moved.lintsWithBun)) return undefined
    const isOxc = isOxlint || name === 'oxfmt'
    if ((isOxc && (editorUsesOxc || repository.usesPackage(name))) || (isEslintPart && isLoaded(name, configs))) return undefined
    if (name === 'eslint' && configs.readsEslint) return undefined
    let detail = ''
    if (isEslintPart) detail = ', and no config that `bun lint` reads names this package'
    if (name === 'eslint') detail = ', and `bun lint` reads no ESLint config here'
    if (isOxc) detail = ', and no code or editor setting here uses the package'
    return `depends on \`${name}\`, but this repo ${isFormatter ? 'formats' : 'lints'} with Bun${detail}. Remove it with \`bun remove ${name}\`.`
  }
  for (const { file, text, json } of repository.manifests.values()) {
    for (const section of ['dependencies', 'devDependencies', 'optionalDependencies']) {
      for (const name of Object.keys(asObject(json[section]))) {
        const message = problemWith(name)
        if (message) repository.report(file, keyLine(text, section, name), message)
      }
    }
  }
}

/** True when a config that `bun lint` reads names the ESLint plugin or shared config. */
function isLoaded(name: string, configs: LintConfigs): boolean {
  // Configs and presets often leave out the prefix: `react`, `@scope/react`, `preset/sonarjs`, `next/core-web-vitals`.
  const short = name.replace(/^eslint-(?:plugin|config)-|\/eslint-plugin$/, '').replace('/eslint-plugin-', '/')
  const shortName = new RegExp(`(?<![\\w-])${escapeRegExp(short)}(?![\\w-])`)
  return configs.texts.some((text) => text.includes(name) || shortName.test(text))
}

/** True when a tracked config turns React Compiler on. */
function usesReactCompiler(repository: Repository): boolean {
  const isOn = (file: string) => {
    const isNext = NEXT_CONFIG.test(file)
    const text = isNext || COMPILER_CONFIG.test(file) ? withoutComments(repository.read(file) ?? '') : ''
    return COMPILER_OPTION.test(text) || (!isNext && (text.includes(COMPILER_PLUGIN) || text.includes('reactCompilerPreset')))
  }
  if (repository.files.some(isOn)) return true
  // Next.js needs the package and the option, so there the package alone says nothing.
  const nextDirs = new Set(repository.files.filter((file) => NEXT_CONFIG.test(file)).map((file) => dirname(file)))
  return [...repository.manifests].some(([dir, { json }]) => !nextDirs.has(dir) &&
    ['dependencies', 'devDependencies', 'optionalDependencies'].some((section) => COMPILER_PLUGIN in asObject(json[section])))
}

const STRING_OR_COMMENT = /(["'`])(?:\\[\s\S]|(?!\1)[^\\])*\1|\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)/g
const withoutComments = (text: string) => text.replace(STRING_OR_COMMENT, (token) => (token.startsWith('/') ? '' : token))
const withoutStrings = (text: string) => text.replace(STRING_OR_COMMENT, (token) => (token.startsWith('/') ? token : ''))

/** Finds the comments React Compiler looks for. It wants one of the rules directly after the directive. */
function checkCompilerComments(repository: Repository) {
  const directive = 'eslint-disable(-next-line)? react-hooks/(exhaustive-deps|rules-of-hooks)'
  for (const { file, line, text } of repository.searchCode(directive)) {
    // The same text in a string is not a comment. A line that starts with `*` continues one.
    const code = /^\s*\*/.test(text) ? `/*${text}` : withoutStrings(text)
    const comment = new RegExp(`(?://|/\\*).*?(${directive})`).exec(code)?.[1]
    if (comment === undefined) continue
    const isBlock = !comment.includes('-next-line')
    const effect = isBlock
      ? 'every component and hook from here to the matching `eslint-enable`, or to the end of the file, and they lose'
      : 'the whole component or hook and it loses'
    const end = isBlock ? ', and `oxlint-enable` where it ends' : ''
    repository.report(file, line, `has an \`${comment}\` comment, so React Compiler skips ${effect} automatic memoization. Write \`${comment.replace('eslint', 'oxlint')}\` instead${end}: the linter still obeys it and the compiler ignores it.`)
  }
}

/** True when an editor setting names the oxc extension or one of its language servers. */
function mentionsOxc(value: unknown): boolean {
  if (typeof value === 'string') return /^(?:oxc(?:[.-].*)?|oxlint|oxfmt)$/.test(value)
  if (Array.isArray(value)) return value.some(mentionsOxc)
  return Object.entries(asObject(value)).some(([key, item]) => mentionsOxc(key) || mentionsOxc(item))
}

// File names and messages hold text from the repository, so a line break must not start a new workflow command.
const escapeData = (text: string) => text.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A')
const escapeProperty = (text: string) => escapeData(text).replaceAll(':', '%3A').replaceAll(',', '%2C')

export function annotation(level: 'warning' | 'error', { file, line, message }: Problem): string {
  return `::${level} file=${escapeProperty(file)},line=${line},title=Bun toolchain::${escapeData(`${file}:${line}: ${message}`)}`
}

function main(): number {
  const enforce = process.env.ENFORCE ?? 'false'
  const root = process.argv[2]
  if (root === undefined || (enforce !== 'true' && enforce !== 'false')) {
    console.log('::error::Usage: ENFORCE=true|false bun check.ts <repository>')
    return 1
  }
  const level = enforce === 'true' ? 'error' : 'warning'
  try {
    const { formatsWithBun, lintsWithBun, problems } = checkRepository(root)
    for (const problem of problems) console.log(annotation(level, problem))
    const answer = (value: boolean) => (value ? 'yes' : 'no')
    console.log(`Formats with Bun: ${answer(formatsWithBun)}. Lints with Bun: ${answer(lintsWithBun)}. Problems: ${problems.length}.`)
    // Written last: a check that could not run gives no number, so the gate cannot block on it.
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `problems=${problems.length}\n`)
    return enforce === 'true' && problems.length > 0 ? 1 : 0
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    console.log(`::${level}::${escapeData(`The Bun toolchain check could not run: ${reason}`)}`)
    return enforce === 'true' ? 1 : 0
  }
}

if (import.meta.main) process.exit(main())
