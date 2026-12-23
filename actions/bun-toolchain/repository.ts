// Reads a repository's tracked files and collects every command its scripts, hooks and workflows run.

import { lstatSync, readFileSync } from 'node:fs'
import { basename, dirname, join, normalize } from 'node:path/posix'
import { type Call, splitShell, toolCalls } from './shell'

export interface Problem {
  file: string
  line: number
  message: string
}

export interface Command {
  file: string
  line: number
  /** Directory it runs in, relative to the root. Undefined when it cannot be known. */
  dir: string | undefined
  call: Call
}

export interface SetupBunStep {
  file: string
  line: number
  /** What follows `@` in `uses`. */
  ref: string
  version: string
  versionLine: number
  versionFile: string
  /** `bun-download-url` replaces the version. */
  hasDownloadUrl: boolean
  /** Other repositories run this step on their own files. */
  isShared: boolean
}

interface Manifest {
  file: string
  text: string
  json: Json
}

type Json = Record<string, unknown>
type LineOf = (at: number) => number

export const isObject = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
export const asObject = (value: unknown): Json => (isObject(value) ? value : {})
export const asString = (value: unknown): string => (typeof value === 'string' ? value : '')
export const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')
/** A value the check cannot see: a shell variable or a workflow expression. */
export const isDynamic = (text: string) => text.includes('$')
/** `apps/web`, `apps` and `.` for `apps/web`. */
export const ancestors = (dir: string): string[] => (dir === '.' ? ['.'] : [dir, ...ancestors(dirname(dir))])
const firstWordOf = (text: string) => /\S+/.exec(text)?.[0] ?? ''
const lineAt = (text: string, index: number) => text.slice(0, Math.max(index, 0)).split('\n').length

const LINT_STAGED_CONFIG = /(?:^|\/)(?:\.lintstagedrc(?:\.\w+)?|lint-staged\.config\.\w+)$/
const WORKFLOW = /^\.github\/workflows\/[^/]+\.ya?ml$/
const ACTION = /(?:^|\/)action\.ya?ml$/
const LEFTHOOK = /(?:^|\/)\.?lefthook\.ya?ml$/
const HUSKY = /(?:^|\/)\.husky\/[^/.]+(?:\.sh)?$/
/** Inputs of the shared `bun-ci.yml` workflow that hold commands. */
const BUN_CI_COMMANDS = new Set(['setup', 'lint', 'typecheck', 'build', 'test'])

/** Finds the lines of YAML scalars. Values must be asked for in document order. */
class YamlLines {
  private readonly lines: string[]
  private cursor = 0

  constructor(text: string) {
    this.lines = text.split('\n')
  }

  /** Returns the 1-based source line for an offset in `value`, the scalar under `key`. */
  locate(key: string, value: string): LineOf {
    const from = this.cursor
    return this.search(key, value, from) ?? this.search(key, value, 0) ?? (() => from + 1)
  }

  private search(key: string, value: string, from: number): LineOf | undefined {
    const keyPattern = new RegExp(`(?:^|[\\s{,-])["']?${escapeRegExp(key)}["']?\\s*:(?:\\s+(.*))?$`)
    const valueLines = value.split('\n')
    const firstWord = firstWordOf(value)
    for (const [index, line] of this.lines.entries()) {
      const match = index < from || /^\s*#/.test(line) ? null : keyPattern.exec(line.trimEnd())
      if (!match) continue
      const isBlock = /^(?:[&!]\S+\s*)*(?:[|>][-+\d]*(?:\s+#.*)?)?$/.test(match[1] ?? '')
      let first = index
      if (isBlock) do first++; while (this.lines[first]?.trim() === '')
      if (!this.lines[first]?.includes(firstWord)) continue

      const start = first - valueLines.findIndex((line) => line.trim() !== '')
      const isLiteral = isBlock && valueLines.every((line, i) =>
        line.trim() === '' || this.lines[start + i]?.trim() === line.trim())
      if (isLiteral) {
        this.cursor = start + valueLines.length - 1
        return (at) => start + lineAt(value, at)
      }
      this.cursor = index + 1
      // A folded or quoted value: find the line that holds the command's first word.
      return (at) => {
        const word = firstWordOf(value.slice(at))
        const offset = this.lines.slice(first, first + 50).findIndex((line) => line.includes(word))
        return first + Math.max(offset, 0) + 1
      }
    }
    return undefined
  }
}

/** String and template literals in a JavaScript config, without comments and import paths. */
function javascriptStrings(text: string): { value: string; at: number }[] {
  const token = /\/\/[^\n]*|\/\*[\s\S]*?\*\/|(["'`])((?:\\[\s\S]|(?!\1)[^\\])*)\1/g
  return [...text.matchAll(token)].flatMap((match) => {
    const isImport = /(?:\bfrom|\bimport|\b(?:require|import)\s*\()\s*$/.test(text.slice(0, match.index))
    return match[2] === undefined || isImport ? [] : [{ value: match[2], at: match.index }]
  })
}

/** Position of `key` inside the `section` object of a JSON file. */
function keyIndex(text: string, section: string, key?: string): number {
  const start = Math.max(text.search(new RegExp(`"${escapeRegExp(section)}"\\s*:\\s*\\{`)), 0)
  if (key === undefined) return start
  const offset = text.slice(start).search(new RegExp(`${escapeRegExp(JSON.stringify(key))}\\s*:`))
  return start + Math.max(offset, 0)
}

export const keyLine = (text: string, section: string, key?: string) => lineAt(text, keyIndex(text, section, key))

/** `path` seen from `dir`, or undefined when it is not known or leaves the repository. */
function resolveDir(dir: string | undefined, path: string): string | undefined {
  if (dir === undefined || isDynamic(path) || /^[/~]/.test(path)) return undefined
  const result = normalize(join(dir, path)).replace(/(?<=.)\/$/, '')
  return result.startsWith('..') ? undefined : result
}

export class Repository {
  readonly files: string[]
  readonly problems: Problem[] = []
  /** package.json files by directory. */
  readonly manifests = new Map<string, Manifest>()
  readonly commands: Command[] = []
  readonly setupBunSteps: SetupBunStep[] = []

  constructor(private readonly root: string) {
    const result = Bun.spawnSync(['git', '-C', root, 'ls-files', '-z'])
    if (!result.success) throw new Error(`git ls-files failed: ${result.stderr.toString().trim()}`)
    this.files = result.stdout.toString().split('\0').filter((file) => file !== '' && !/(?:^|\/)node_modules\//.test(file))

    // Commands resolve script names, so every package.json comes first.
    for (const file of this.files) if (basename(file) === 'package.json') this.readManifest(file)
    for (const [dir, manifest] of this.manifests) this.addManifest(dir, manifest)
    for (const file of this.files) this.addFile(file)
  }

  report(file: string, line: number, message: string) {
    this.problems.push({ file, line, message })
  }

  read(file: string): string | undefined {
    try {
      // A symbolic link can point outside the repository.
      if (!lstatSync(join(this.root, file)).isFile()) return undefined
      return readFileSync(join(this.root, file), 'utf8').replace(/^\uFEFF/, '')
    } catch (error) {
      const code = isObject(error) ? asString(error.code) : ''
      // Tracked but deleted in the working tree.
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        this.report(file, 1, `could not be read, so it was not checked (${code || String(error)}). Fix the file or its permissions.`)
      }
      return undefined
    }
  }

  /** Lines that match an extended regular expression in tracked JavaScript and TypeScript files. */
  searchCode(pattern: string): { file: string; line: number; text: string }[] {
    const { output } = this.grepCode('-nzIE', pattern)
    return [...output.matchAll(/^([^\0]+)\0(\d+)[\0:](.*)$/gm)]
      .map(([, file = '', line, text = '']) => ({ file, line: Number(line), text }))
  }

  /** True when a tracked JavaScript or TypeScript file imports the package or runs its program. */
  usesPackage(name: string): boolean {
    const imported = `(from|import|require\\(|resolve\\(|import\\()[[:space:]]*["']${name}["'/]`
    return this.grepCode('-qIE', `${imported}|node_modules/\\.bin/${name}["'\`[:space:]]`).found
  }

  private grepCode(flags: string, pattern: string): { found: boolean; output: string } {
    const files = ['js', 'jsx', 'cjs', 'mjs', 'ts', 'tsx', 'cts', 'mts'].map((extension) => `*.${extension}`)
    const result = Bun.spawnSync(['git', '-C', this.root, 'grep', flags, '--no-color', '-e', pattern, '--', ...files, ':(exclude,glob)**/node_modules/**'])
    // 1 means that nothing matched.
    if (result.exitCode > 1) throw new Error(`git grep failed: ${result.stderr.toString().trim()}`)
    return { found: result.exitCode === 0, output: result.stdout.toString() }
  }

  parse(file: string, text: string, format: 'JSON' | 'YAML'): unknown {
    try {
      return format === 'JSON' ? Bun.JSONC.parse(text) : Bun.YAML.parse(text)
    } catch (error) {
      const line = typeof error === 'object' && error !== null && 'line' in error ? Number(error.line) : 1
      const reason = error instanceof Error ? error.message : String(error)
      this.report(file, line > 0 ? line : 1, `is not valid ${format}, so it was not checked (${reason}). Fix the syntax.`)
      return undefined
    }
  }

  private readManifest(file: string) {
    const text = this.read(file)
    if (text === undefined) return
    const json = this.parse(file, text, 'JSON')
    if (isObject(json)) this.manifests.set(dirname(file), { file, text, json })
    else if (json !== undefined) this.report(file, 1, 'is not a JSON object, so it was not checked. Fix the file.')
  }

  private addManifest(dir: string, { file, text, json }: Manifest) {
    for (const [name, script] of Object.entries(asObject(json.scripts))) {
      if (typeof script === 'string') this.addScript(file, script, dir, () => keyLine(text, 'scripts', name))
    }
    for (const section of ['lint-staged', 'simple-git-hooks', 'husky']) {
      if (isObject(json[section])) this.addStrings(file, text, json[section], dir, keyIndex(text, section))
    }
  }

  private addFile(file: string) {
    const isYaml = WORKFLOW.test(file) || ACTION.test(file) || LEFTHOOK.test(file)
    if (!isYaml && !HUSKY.test(file) && !LINT_STAGED_CONFIG.test(file)) return
    const text = this.read(file)
    if (text === undefined) return
    if (isYaml) {
      const document = this.parse(file, text, 'YAML')
      if (!isObject(document)) return
      const yaml = new YamlLines(text)
      if (WORKFLOW.test(file)) this.addWorkflow(file, yaml, document)
      else if (ACTION.test(file)) this.addSteps(file, yaml, asObject(document.runs).steps, '.', true)
      else this.addLefthook(file, yaml, document, '.')
    } else if (HUSKY.test(file)) this.addScript(file, text, dirname(dirname(file)), (at) => lineAt(text, at))
    else if (/\.[cm]?[jt]s$/.test(file)) {
      for (const { value, at } of javascriptStrings(text)) this.addScript(file, value, dirname(file), () => lineAt(text, at))
    } else {
      // `.lintstagedrc` holds JSON or YAML, and a YAML parser reads both.
      this.addStrings(file, text, this.parse(file, text, file.endsWith('.json') ? 'JSON' : 'YAML'), dirname(file))
    }
  }

  private addScript(file: string, script: string, startDir: string | undefined, lineOf: LineOf) {
    let dir = startDir
    for (const { words, at } of splitShell(script)) {
      if (words[0] === 'cd') dir = resolveDir(dir, words[1] ?? '~')
      for (const call of toolCalls(words, (cwd) => this.scriptsFor(cwd === undefined ? dir : resolveDir(dir, cwd)))) {
        this.commands.push({ file, line: lineOf(at), dir: call.cwd === undefined ? dir : resolveDir(dir, call.cwd), call })
      }
    }
  }

  /** Names of the package scripts that can be started from `dir`. */
  private scriptsFor(dir = '.'): Set<string> {
    const owner = ancestors(dir).find((parent) => this.manifests.has(parent))
    return new Set(Object.keys(asObject(this.manifests.get(owner ?? '')?.json.scripts)))
  }

  /** Every string in a lint-staged or hooks object. */
  private addStrings(file: string, text: string, value: unknown, dir: string, from = 0) {
    if (typeof value === 'string') {
      const quoted = text.indexOf(JSON.stringify(value), from)
      this.addScript(file, value, dir, () => lineAt(text, quoted < 0 ? text.indexOf(value, from) : quoted))
    } else if (typeof value === 'object' && value !== null) {
      for (const item of Object.values(value)) this.addStrings(file, text, item, dir, from)
    }
  }

  private addWorkflow(file: string, yaml: YamlLines, workflow: Json) {
    const defaultDir = (value: Json) => asString(asObject(asObject(value.defaults).run)['working-directory'])
    const isShared = /"workflow_call"/.test(JSON.stringify(workflow.on) ?? '')
    for (const job of Object.values(asObject(workflow.jobs)).filter(isObject)) {
      this.addSteps(file, yaml, job.steps, defaultDir(job) || defaultDir(workflow) || '.', isShared)
      if (!/\/bun-ci\.ya?ml@/.test(asString(job.uses))) continue
      for (const [input, value] of Object.entries(asObject(job.with))) {
        if (BUN_CI_COMMANDS.has(input) && typeof value === 'string') this.addScript(file, value, '.', yaml.locate(input, value))
      }
    }
  }

  private addSteps(file: string, yaml: YamlLines, steps: unknown, defaultDir: string, isShared: boolean) {
    for (const step of (Array.isArray(steps) ? steps : []).filter(isObject)) {
      if (typeof step.uses === 'string') this.addAction(file, yaml, step.uses, asObject(step.with), isShared)
      if (typeof step.run !== 'string') continue
      const lineOf = yaml.locate('run', step.run)
      // `shell: python` holds another language.
      if (!/^$|sh\b|\$\{\{/.test(asString(step.shell))) continue
      this.addScript(file, step.run, resolveDir('.', asString(step['working-directory']) || defaultDir), lineOf)
    }
  }

  private addAction(file: string, yaml: YamlLines, uses: string, inputs: Json, isShared: boolean) {
    const line = yaml.locate('uses', uses)(0)
    const [name = '', ref = ''] = uses.split('@')
    if (name.toLowerCase() === 'oven-sh/setup-bun') {
      const version = String(inputs['bun-version'] ?? '')
      const versionFile = asString(inputs['bun-version-file'])
      let versionLine = line
      if (version !== '') versionLine = yaml.locate('bun-version', version)(0)
      else if (versionFile !== '') versionLine = yaml.locate('bun-version-file', versionFile)(0)
      this.setupBunSteps.push({
        file,
        line,
        ref,
        version,
        versionLine,
        versionFile,
        hasDownloadUrl: Boolean(inputs['bun-download-url']),
        isShared,
      })
    }
    // The shared web action runs `bun oxlint` for this input.
    if (name.endsWith('/bun-web-ci') && String(inputs['oxlint-annotations']) === 'true') {
      this.addScript(file, 'bun oxlint', '.', () => yaml.locate('oxlint-annotations', 'true')(0))
    }
  }

  private addLefthook(file: string, yaml: YamlLines, value: unknown, dir: string) {
    if (Array.isArray(value)) for (const item of value) this.addLefthook(file, yaml, item, dir)
    if (!isObject(value)) return
    const root = asString(value.root) || dir
    for (const [key, item] of Object.entries(value)) {
      if (key === 'run' && typeof item === 'string') this.addScript(file, item, resolveDir('.', root), yaml.locate('run', item))
      else this.addLefthook(file, yaml, item, root)
    }
  }
}
