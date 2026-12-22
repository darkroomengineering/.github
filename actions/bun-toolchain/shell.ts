// Splits a shell script into simple commands and finds the linter or formatter each one runs.

export interface ShellCommand {
  words: string[]
  /** Offset of the first word in the script. */
  at: number
}

/** Index of the bracket that closes the one opened just before `from`. */
function closing(text: string, from: number, open: string, close: string): number {
  let depth = 1
  let quote = ''
  for (let i = from; i < text.length; i++) {
    const char = text[i]
    if (char === '\\' && quote !== "'") i++
    else if (quote) {
      if (char === quote) quote = ''
    } else if (char === "'" || char === '"') quote = char
    else if (char === open) depth++
    else if (char === close && --depth === 0) return i
  }
  return text.length
}

export function splitShell(text: string, base = 0): ShellCommand[] {
  const commands: ShellCommand[] = []
  const heredocs: { end: string; indented: boolean }[] = []
  let words: string[] = []
  let at = 0
  let word: string | undefined
  let skipWord = false
  let parens = 0
  // Where the current `a | b` pipeline starts in `commands`, to drop `a|b)` case patterns.
  let pipeline = 0

  const add = (part: string, index: number) => {
    if (word === undefined && words.length === 0) at = base + index
    word = (word ?? '') + part
  }
  const endWord = () => {
    if (word === undefined) return
    if (skipWord) skipWord = false
    else words.push(word)
    word = undefined
  }
  const endCommand = (isPipe = false) => {
    endWord()
    skipWord = false
    if (words.length > 0) commands.push({ words, at })
    words = []
    if (!isPipe) pipeline = commands.length
  }
  /** Adds the variable, expression or substitution at `i` and returns the index of its last character. */
  const dollar = (i: number): number => {
    if (text.startsWith('${{', i)) {
      const end = text.indexOf('}}', i)
      add('${{}}', i)
      return end < 0 ? text.length : end + 1
    }
    if (text[i + 1] === '{') {
      const end = closing(text, i + 2, '{', '}')
      add(text.slice(i, end + 1), i)
      return end
    }
    if (text[i + 1] === '(') {
      const end = closing(text, i + 2, '(', ')')
      add('$()', i)
      commands.push(...splitShell(text.slice(i + 2, end), base + i + 2))
      return end
    }
    add('$', i)
    return i
  }
  const backticks = (i: number): number => {
    const end = text.indexOf('`', i + 1)
    const stop = end < 0 ? text.length : end
    add('$()', i)
    commands.push(...splitShell(text.slice(i + 1, stop), base + i + 1))
    return stop
  }

  for (let i = 0; i < text.length; i++) {
    const char = text.charAt(i)
    if (char === '\\') {
      if (text[i + 1] === '\n') i++
      else if (text.startsWith('\r\n', i + 1)) i += 2
      else add(text[++i] ?? '', i)
    } else if (char === "'") {
      const end = text.indexOf("'", i + 1)
      const stop = end < 0 ? text.length : end
      add(text.slice(i + 1, stop), i)
      i = stop
    } else if (char === '"') {
      add('', i)
      for (i++; i < text.length && text[i] !== '"'; i++) {
        if (text[i] === '\\') {
          i++
          const escaped = text.charAt(i)
          if (escaped !== '\n') add(/["\\$`]/.test(escaped) ? escaped : `\\${escaped}`, i)
        } else if (text[i] === '$') i = dollar(i)
        else if (text[i] === '`') i = backticks(i)
        else add(text.charAt(i), i)
      }
    } else if (char === '$') i = dollar(i)
    else if (char === '`') i = backticks(i)
    else if (char === '#' && word === undefined) {
      const end = text.indexOf('\n', i)
      i = end < 0 ? text.length : end - 1
    } else if (char === '\n') {
      endCommand()
      for (const { end, indented } of heredocs.splice(0)) {
        while (i < text.length) {
          const next = text.indexOf('\n', i + 1)
          const stop = next < 0 ? text.length : next
          const line = text.slice(i + 1, stop)
          i = stop
          if ((indented ? line.trim() : line.trimEnd()) === end) break
        }
      }
    } else if (/\s/.test(char)) endWord()
    else if (char === '<' || char === '>') {
      const heredoc = /^<<(-?)\s*(["']?)([\w-]+)\2/.exec(text.slice(i, i + 200))
      if (word !== undefined && /^\d+$/.test(word)) word = undefined
      endWord()
      if (heredoc) {
        heredocs.push({ end: heredoc[3] ?? '', indented: heredoc[1] === '-' })
        i += heredoc[0].length - 1
      } else if (text[i + 1] === '(') {
        const end = closing(text, i + 2, '(', ')')
        add('$()', i)
        commands.push(...splitShell(text.slice(i + 2, end), base + i + 2))
        i = end
      } else {
        while (/[<>&|]/.test(text[i + 1] ?? '')) i++
        skipWord = true
      }
    } else if (char === '&' && text[i + 1] === '>') endWord()
    else if (char === '|') {
      if (text[i + 1] === '|') {
        i++
        endCommand()
      } else endCommand(true)
    } else if (char === ';' || char === '&') endCommand()
    else if (char === '(') {
      const definition = /^\(\s*\)/.exec(text.slice(i, i + 20))
      if (definition) {
        // `name() {` defines a function, it does not run `name`.
        word = undefined
        words = []
        i += definition[0].length - 1
      } else {
        parens++
        endCommand()
      }
    } else if (char === ')') {
      if (parens > 0) {
        parens--
        endCommand()
      } else {
        // `pattern)` or `a|b)` in a case statement.
        word = undefined
        words = []
        commands.length = Math.min(commands.length, pipeline)
      }
    } else add(char, i)
  }
  endCommand()
  return commands
}

const PREFIXES = new Set(['if', 'then', 'else', 'elif', 'do', 'while', 'until', '!', '{', 'time', 'exec', 'nohup', 'builtin'])
/** Programs that run the command in their arguments, with the flags that take a separate value. */
const WRAPPERS: Record<string, string[]> = {
  command: [],
  env: ['-u', '--unset', '-C', '--chdir'],
  'cross-env': [],
  nice: ['-n'],
  sudo: ['-u', '-g'],
  timeout: ['-s', '-k', '--signal', '--kill-after'],
  xargs: ['-n', '-P', '-I', '-L', '-d', '-s', '-a', '-E', '--max-args', '--max-procs', '--delimiter'],
}
/** Programs that run the command after `--`. */
const DASH_WRAPPERS = new Set(['dotenv', 'dotenvx', 'op', 'doppler', 'infisical'])
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash'])
const RUNNER_VALUES = new Set([
  '--cwd', '--filter', '-F', '--config', '--env-file', '-r', '--preload', '--require', '--import', '--shell',
  '--elide-lines', '-p', '--package', '-C', '--dir', '-w', '--workspace',
])
const CONCURRENTLY_VALUES = new Set([
  '-n', '--names', '-c', '--prefix-colors', '-p', '--prefix', '-m', '--max-processes', '-s', '--success', '--restart-tries',
])
/** Flags that print information and check no files. */
const INFO_FLAGS = new Set([
  '-h', '--help', '--help-all', '-v', '--version', '--init', '--doctor', '--rules', '--explain', '--env-info',
])
const PLAIN_TOOLS = new Set(['prettier', 'eslint', 'oxlint', 'oxfmt'])
const BIOME_COMMANDS = new Set(['format', 'lint', 'check', 'ci'])

export interface Call {
  /** `prettier`, `eslint`, `oxlint`, `oxfmt`, `next lint`, `biome`, `biome <command>`, `bun lint` or `bun fmt`. */
  tool: string
  args: string[]
  /** `bun lint` or `bun fmt` that starts the package script of that name. */
  runsScript: boolean
  /** Directory set by `--cwd`. */
  cwd?: string
}

export const flagName = (word: string) => word.replace(/=.*$/s, '')

/** The program a package runs: `@biomejs/biome@2` is biome. */
function packageBin(spec: string): string {
  const name = spec.replace(/(?<=.)@.*$/, '')
  return name === '@biomejs/biome' ? 'biome' : name
}

/** `eslint`, `node_modules/.bin/eslint` and `node_modules/eslint/bin/eslint.js` are eslint. `tools/eslint` is not. */
function programName(word: string): string {
  const installed = /(?:^|\/)node_modules\/(?:\.bin\/([^/]+)$|(@biomejs\/biome|[^/@]+)\/)/.exec(word)
  return installed ? packageBin(installed[1] ?? installed[2] ?? '') : word
}

/** Index of the first word that is not a flag or the value of one. */
function firstPositional(words: string[], valued: ReadonlySet<string>): number {
  let i = 0
  for (let word = words[0]; word?.startsWith('-') && word !== '--'; word = words[i]) i += valued.has(word) ? 2 : 1
  return words[i] === '--' ? i + 1 : i
}

export function flagValue(words: string[], names: string[]): string | undefined {
  for (const [i, word] of words.entries()) {
    if (names.includes(word)) return words[i + 1]
    if (names.includes(flagName(word))) return word.slice(word.indexOf('=') + 1)
  }
  return undefined
}

/** Names of the package scripts that can be started from the current directory, or from `cwd` seen from it. */
type ScriptLookup = (cwd?: string) => ReadonlySet<string>

/** The linters and formatters one simple command runs. */
export function toolCalls(allWords: string[], scripts: ScriptLookup): Call[] {
  const start = allWords.findIndex((word) => !PREFIXES.has(word) && !/^[A-Za-z_]\w*\+?=/.test(word))
  const program = allWords[start]
  if (program === undefined) return []
  const name = programName(program)
  const args = allWords.slice(start + 1)
  const call = (tool: string): Call[] => [{ tool, args, runsScript: false }]
  const nested = (script: string) => splitShell(script).flatMap(({ words }) => toolCalls(words, scripts))

  if (PLAIN_TOOLS.has(name)) return call(name)
  if (name === 'next') return args[firstPositional(args, new Set())] === 'lint' ? call('next lint') : []
  if (name === 'biome') {
    const command = args[firstPositional(args, new Set(['--config-path']))] ?? ''
    return call(BIOME_COMMANDS.has(command) ? `biome ${command}` : 'biome')
  }

  if (Object.hasOwn(WRAPPERS, name)) {
    if (name === 'command' && /^-[vV]/.test(args[0] ?? '')) return []
    const rest = args.slice(firstPositional(args, new Set(WRAPPERS[name])))
    return toolCalls(name === 'timeout' ? rest.slice(1) : rest, scripts)
  }
  if (DASH_WRAPPERS.has(name)) {
    const dashes = args.indexOf('--')
    return dashes < 0 ? [] : toolCalls(args.slice(dashes + 1), scripts)
  }
  if (SHELLS.has(name)) {
    const flag = args.findIndex((word) => /^-[a-z]*c$/.test(word))
    return flag < 0 ? [] : nested(args[flag + 1] ?? '')
  }
  if (name === 'eval') return nested(args.join(' '))
  if (name === 'concurrently') {
    return args.flatMap((word, i) =>
      word.startsWith('-') || CONCURRENTLY_VALUES.has(args[i - 1] ?? '') ? [] : nested(word))
  }
  if (name === 'find' || name === 'fd') {
    const exec = args.findIndex((word) => ['-exec', '-execdir', '-x', '-X', '--exec', '--exec-batch'].includes(word))
    return exec < 0 ? [] : toolCalls(args.slice(exec + 1), scripts)
  }

  const packageProgram = (words: string[]): Call[] => {
    const [spec, ...rest] = words.slice(firstPositional(words, RUNNER_VALUES))
    return spec === undefined ? [] : toolCalls([packageBin(spec), ...rest], scripts)
  }
  if (name === 'bunx' || name === 'npx') return packageProgram(args)
  if (name === 'node') {
    const script = args.slice(firstPositional(args, RUNNER_VALUES))
    return script[0]?.includes('node_modules/') ? toolCalls(script, scripts) : []
  }
  if (name !== 'bun' && name !== 'yarn' && name !== 'pnpm' && name !== 'npm') return []

  const index = firstPositional(args, RUNNER_VALUES)
  const command = args[index]
  const rest = args.slice(index + 1)
  if (command === undefined) return []
  if (command === 'x' || command === 'dlx' || (command === 'exec' && name !== 'bun')) return packageProgram(rest)
  if (command === 'exec') return nested(rest.join(' '))
  // `npm run` starts package scripts only.
  if (name === 'npm') return []
  // A `--cwd` in front of the script name picks the package. `bun lint --cwd web` still starts the script of this one.
  const before = args.slice(0, index)
  const cwdFlags = ['--cwd', '-C', '--dir']
  if (name === 'bun' && (command === 'lint' || command === 'fmt')) {
    const flags = [...before, ...rest]
    if (flags.some((word) => INFO_FLAGS.has(flagName(word)))) return []
    const isFiltered = flagValue(before, ['--filter', '-F']) !== undefined
    return [{
      tool: `bun ${command}`,
      args: flags,
      runsScript: !flags.includes('--no-script') && (isFiltered || scripts(flagValue(before, cwdFlags)).has(command)),
      cwd: flagValue(flags, ['--cwd']),
    }]
  }
  const skipped = command === 'run' ? firstPositional(rest, RUNNER_VALUES) : 0
  const target = command === 'run' ? rest.slice(skipped) : args.slice(index)
  const cwd = flagValue([...before, ...rest.slice(0, skipped)], cwdFlags)
  // A package script is checked where package.json defines it.
  return scripts(cwd).has(target[0] ?? '') ? [] : toolCalls(target, scripts)
}
