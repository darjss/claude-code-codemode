import type { Register, ToolCallArgs } from 'claude-code'
import {
  callKey,
  execute,
  nextHelpers,
  nextNotebook,
  shellQuote,
  shellSegments,
  type Result,
  type Speculate,
} from './runtime.js'

const SELF = 'mcp__cc-codemod__run'
const RETURN_NUDGE = 8_000
// Images nested calls return reach the model with the run's result, up to this many.
const MAX_IMAGES = 20
// Tools whose effect is the host drawing the model's own tool call. T3 Code shows an html_render page only beside a
// direct call, so the same call made from a script returns an attachment id and shows nothing.
const DIRECT_ONLY = /__html_render$/
const NOTEBOOK = { plugin: 'cc-codemod', key: 'notebook' } as const
const HELPERS = { plugin: 'cc-codemod', key: 'helpers' } as const
// The longest a background run may take, which is also the longest Bash lets a background command run.
const BACKGROUND_MS = 7_200_000
const STOP_POLL_MS = 2_000
// A background run is held open by a background command of Claude Code's own. That gives it a task id, a wake-up when it
// ends and TaskStop, and shows it as running wherever the session is watched. The command waits for the run to write its
// exit code, prints the answer and cleans up. Stopped first, it leaves a `stopped` file, which ends the run.
const waiter = (dir: string) =>
  [
    `cd ${shellQuote([dir])} || exit 1`,
    'trap "touch stopped; exit 143" TERM INT HUP',
    'until [ -e code ]; do sleep 1; done',
    'code=$(cat code); cat answer; rm -f answer code',
    'cd / && rmdir ' + shellQuote([dir]),
    'exit "$code"',
  ].join('\n')
// Tools whose every call is a read, so one with a computed argument doesn't stop later calls from starting early.
const READS = new Set(['Read', 'Grep', 'Glob', 'WebFetch', 'WebSearch'])
// A command that waits for something has to run in its place, after what came before it.
const WAITS = /\b(sleep|until|while|wait|watch|timeout)\b/
// Reads core won't vouch for because they go over the network: gh views and lists, gh api without a write flag, and
// package registry lookups.
const LISTED_READS: ReadonlyArray<(words: ReadonlyArray<string>) => boolean> = [
  ([cmd, noun, verb]) =>
    cmd === 'gh' &&
    ['pr', 'run', 'issue', 'repo', 'release', 'workflow'].includes(noun ?? '') &&
    ['view', 'list', 'checks', 'diff', 'status'].includes(verb ?? ''),
  ([cmd, noun, ...rest]) =>
    cmd === 'gh' && noun === 'api' && !rest.some(word => /^(-X|--method|-f|-F|--field|--raw-field|--input)/.test(word)),
  ([cmd, noun]) => cmd === 'gh' && noun === 'search',
  ([cmd, verb]) => cmd === 'npm' && ['view', 'info', 'ls', 'list', 'outdated'].includes(verb ?? ''),
  ([cmd, verb]) => cmd === 'pnpm' && ['ls', 'list', 'why'].includes(verb ?? ''),
  ([cmd, noun, verb]) => cmd === 'bun' && noun === 'pm' && verb === 'ls',
]
// Core won't call git read-only in another directory, since that repo's own config can run commands. Repos under
// these roots are ones the person cloned or made, so git there reads like it does in the working directory.
const isOwnRepo = (path: string, home: string) => {
  const full = path === '~' || path.startsWith('~/') ? home + path.slice(1) : path
  if (full.split('/').includes('..')) return false
  return !full.startsWith('/') || [`${home}/dev/`, `${home}/.t3/worktrees/`].some(root => `${full}/`.startsWith(root))
}

const DESCRIPTION = `Run JavaScript that calls your other tools and return only what answers the question. Reach for it when one call's output decides the next (rg, then read around the hits; list, then fetch each), when you need a slice of a big output (a thread, logs, JSON, a long file), or to fan out over many files or repos. Each turn re-reads your whole context, and every output stays in it, so a chain of reads in one script costs one turn and only what it returns. For one call whose whole output you need, or a few independent calls, call the tools directly.
- \`code\` is an async function body: top-level await and return work. The language is a JavaScript subset: no classes, imports, timers or fetch.
- \`await tools.Bash({ command })\`, \`tools.Read({ file_path, offset, limit })\`, \`tools["mcp__server__tool"]({...})\` take the same arguments as the direct tools. Each resolves to \`{ text, isError, result }\`: \`text\` is what you would have read, but whole where a direct call gets a saved-to-file notice, \`result\` the tool's structured output. A failing call resolves with isError true; it does not throw.
- Read-only calls with literal arguments at the top level start before the program reaches them, so sequential \`await\`s of independent reads run in parallel. Use \`Promise.all\` for calls built at run time.
- Top-level \`const\` and \`let\` values are kept for the session as JSON, and top-level functions as source. A later run can use them by name, so fetch once and filter again without re-reading.
- Set \`background: true\` when the script may take over a minute, such as a build, a test suite or a wait. You get a task id at once, and the answer arrives as a background task's does. Work it runs can overlap yours, so don't edit the same files.
- Filter before returning: slice lines, match a regex, count, pick fields. The return value and console.log lines are all that reaches your context, plus any images the nested calls returned, such as html_preview screenshots.
- \`search({ query: "words" })\` finds a tool and its exact path.
- Call html_render directly. A page rendered from a script never shows.
- A chain: \`const hits = (await tools.Bash({ command: "rg -n -m2 'createUser' src" })).text.trim().split("\\n"); return Promise.all(hits.map(h => { const [f, n] = h.split(":"); return tools.Bash({ command: "sed -n " + Math.max(1, n - 5) + "," + (+n + 15) + "p " + f }).then(r => h + "\\n" + r.text) }))\`
- A slice: \`const t = JSON.parse((await tools["mcp__t3-code__t3_thread_read"]({ threadId, limit: 30 })).text); return t.items.at(-1)?.text.slice(0, 3000)\``

// After a direct call, a one-line hint where a script would have cost less: the big-output one once in each agent loop,
// the chain one on each new streak of single reads, up to CHAIN_HINTS times, since long loops keep chaining after one.
const HINT_CHARS = 10_000
const HINT_STREAK = 3
const CHAIN_HINTS = 3
// The chain seen most in Bash: rg, then sed -n around a hit, then again.
const BASH_CHAIN = ' Its description has the recipe for rg and then sed -n around every hit, in one call.'
// Their output can't be sliced by a script that calls them.
const NO_HINT = new Set([SELF, 'Agent', 'Task', 'TaskOutput', 'Skill', 'AskUserQuestion', 'ToolSearch'])
type Loop = { inFlight: number; calls: number; streak: number; big: boolean; chains: number }
// The notice core answers with in place of an output too big for the model, which it saved to the file named here.
const SPILL =
  /^(?:<persisted-output>\nOutput too large \([^)]*\)\. Full output saved to: |Error: result \([\d,]+ characters\) exceeds maximum allowed tokens\. Output has been saved to )(\S+?)\.?\n/

// Bash ends its output with this line whenever the command changed directory. A script would parse it as data.
const CWD_NOTE = /(?:^|\n)Shell cwd was reset to [^\n]*\n?$/

type Block = { readonly type: string }
const isImage = (block: unknown): block is Block =>
  typeof block === 'object' && block !== null && 'type' in block && block.type === 'image'
// The script sees where an image was, not its base64, so a saved value doesn't carry the bytes.
const plain = (value: unknown) =>
  value === undefined
    ? null
    : JSON.parse(
        JSON.stringify(
          Array.isArray(value) ? value.map(b => (isImage(b) ? { type: 'image', attached: true } : b)) : value,
        ),
      )

// A return that carries a nested tool's output unchanged and large is the waste worth flagging.
// A script that sliced or filtered what it read is left alone, however long its answer.
const passedThrough = (returned: string, outputs: ReadonlyArray<string>) =>
  outputs.some(t => t.length > RETURN_NUDGE / 2 && returned.includes(t.slice(t.length / 2 - 250, t.length / 2 + 250)))

// What to do about a name the script used and nothing declared.
const unknownName = (message: string) => {
  const name = /Unknown identifier '([^']+)'/.exec(message)?.[1]
  if (name === undefined) return ''
  return name === 'globalThis'
    ? ' There is no global object. Top-level values and functions carry over to later runs by themselves.'
    : ` This run doesn't declare ${name}, and no earlier run saved it. A run that fails saves only its functions, and a value over 100 KB isn't saved.`
}

const render = (
  r: Result,
  kept: { readonly saved: ReadonlyArray<string>; readonly tooBig: ReadonlyArray<string> },
  outputs: ReadonlyArray<string>,
  failed: number,
  images: number,
  attached: number,
) => {
  const out: string[] = []
  if (r.ok) out.push(typeof r.value === 'string' ? r.value : JSON.stringify(r.value, null, 1))
  else out.push(`${r.error.kind}: ${r.error.message}${unknownName(r.error.message)}`)
  if (r.logs?.length) out.push(`<console>\n${r.logs.join('\n')}\n</console>`)
  if (r.ok && r.warnings?.length) out.push(`warnings: ${r.warnings.map(w => `${w.kind}: ${w.message}`).join('; ')}`)
  if (r.truncated) out.push('(output truncated at 100 KB)')
  const text = out.join('\n')
  const footer = [
    `${r.toolCalls.length} tool calls`,
    failed > 0 && `${failed} failed`,
    attached > 0 && `${attached} images attached`,
    images > attached && `${images - attached} images left out`,
    r.early > 0 && `${r.early} started early`,
    r.unused > 0 && `${r.unused} started early and unused`,
    kept.saved.length > 0 && `saved ${kept.saved.join(', ')}`,
    kept.tooBig.length > 0 && `not saved, over 100 KB: ${kept.tooBig.join(', ')}`,
    text.length > RETURN_NUDGE &&
      passedThrough(text, outputs) &&
      `returned ${text.length} chars of raw tool output: slice or filter it in the script next time`,
  ].filter(part => typeof part === 'string')
  return `${text}\n[${footer.join(' · ')}]`
}

export const register: Register = on => {
  // Core's read-only verdict for an input reaches only tool.check hooks, so a query of our own records it here.
  const readOnly = new Map<string, boolean>()
  on('tool.check', async ($, e, next) => {
    const verdict = await next(e)
    if (e.tool_use_id === undefined && next.origin.plugin === $.plugin.name)
      readOnly.set(callKey(e.tool, e.input), e.isReadOnly === true)
    return verdict
  })

  // A turn is the calls that overlap in one loop. Read-only calls of one turn run together, so a turn with a single
  // read that follows two others like it is a chain a script would fold.
  const loops = new Map<string, Loop>()
  on('tool.call', async ($, e, next) => {
    if (next.origin.plugin === $.plugin.name) return next(e)
    const key = e.agentId ?? ''
    const loop = loops.get(key) ?? { inFlight: 0, calls: 0, streak: 0, big: false, chains: 0 }
    loops.set(key, loop)
    if (loop.inFlight === 0) loop.calls = 0
    loop.inFlight += 1
    loop.calls += 1
    const r = await next(e).finally(() => {
      loop.inFlight -= 1
    })
    if (loop.inFlight === 0) loop.streak = loop.calls === 1 && r.isReadOnly === true ? loop.streak + 1 : 0
    if (r.deny !== undefined || NO_HINT.has(e.tool)) return r
    const hints: string[] = []
    const chars = r.text?.length ?? 0
    const persisted = SPILL.test(r.text ?? '')
    if ((chars > HINT_CHARS || persisted) && !loop.big) {
      loop.big = true
      hints.push(
        `cc-codemod: that ${e.tool} output ${persisted ? 'was too big to show' : `was ${chars} characters`}, and what you read stays in your context for the rest of the session. When you need only part of an output this size, call the tool inside mcp__cc-codemod__run and return the slice.`,
      )
    }
    if (loop.streak === HINT_STREAK && loop.chains < CHAIN_HINTS) {
      loop.chains += 1
      hints.push(
        `cc-codemod: that was ${HINT_STREAK} single reads in ${HINT_STREAK} turns, and each turn re-read your whole context. Reads that don't depend on each other go in one turn as parallel calls. When the next read depends on this output, write the steps as one mcp__cc-codemod__run script.${e.tool === 'Bash' ? BASH_CHAIN : ''}`,
      )
    }
    return hints.length > 0 ? { ...r, context: [...(r.context ?? []), ...hints] } : r
  })

  on('session.start', async ($, e, next) => {
    const started = await next(e)
    await $.tool.register({
      name: 'run',
      description: DESCRIPTION,
      inputSchema: {
        type: 'object',
        properties: {
          code: { type: 'string', description: 'JavaScript source, run as an async function body' },
          background: {
            type: 'boolean',
            description: 'Return a task id at once and run in the background, for a script that may take over a minute',
          },
        },
        required: ['code'],
      },
      isDeferred: false,
    })
    return started
  })

  on('tool.call', { tool: /^mcp__cc-codemod__run$/ }, async ($, e, next) => {
    const { code, background } = e as { code?: unknown; background?: unknown }
    if (typeof code !== 'string' || code.trim() === '') return { deny: 'cc-codemod: pass JavaScript source as `code`.' }

    const listed = (await $.tool.list()).filter(t => t.name !== SELF)
    const direct = listed.filter(t => DIRECT_ONLY.test(t.name) && code.includes(t.name.split('__').at(-1) ?? t.name))
    if (direct.length > 0)
      return {
        deny: `cc-codemod: call ${direct.map(t => t.name).join(', ')} directly. The page shows only beside a direct call. Nothing ran.`,
      }
    const tools = listed
      .filter(t => !DIRECT_ONLY.test(t.name))
      .map(t => ({ name: t.name, description: (t.description.split('\n')[0] ?? '').slice(0, 200) }))

    const check = async (tool: string, input: unknown) => {
      const { decision } = await $.tool.check({ tool, input })
      const key = callKey(tool, input)
      const isReadOnly = readOnly.get(key) === true
      readOnly.delete(key)
      return { decision, isReadOnly }
    }
    const home = await $.env.get('HOME')
    // Core cuts a nested call's big output to a notice as it does a direct one's. The script is there to slice that
    // output, so it gets the whole file core saved.
    const unspill = async (text: string) => {
      const path = SPILL.exec(text)?.[1]
      return home !== undefined && path?.startsWith(`${home}/`) && path.includes('/tool-results/')
        ? $.fs.read(path).catch(() => text)
        : text
    }
    // Core judges a shell line whole. Where it won't vouch for one, each simple command in it still counts as a read
    // when core holds it read-only on its own, it's a listed read, or it's git in one of the person's own repos.
    const bashReadOnly = async (command: string) => {
      const segments = home === undefined ? undefined : shellSegments(command, home)
      if (home === undefined || segments === undefined) return false
      // Where the line has moved to, undefined while it's still in the working directory.
      let dir: string | undefined
      const resolve = (path: string) => (dir === undefined || /^[/~]/.test(path) ? path : `${dir}/${path}`)
      for (const { words, text } of segments) {
        const [cmd, flag, path, ...rest] = words
        if (cmd === 'cd') {
          dir = resolve(flag ?? '~')
          continue
        }
        if (LISTED_READS.some(read => read(words))) continue
        const gitDir = cmd === 'git' ? (flag === '-C' ? resolve(path ?? '') : dir) : undefined
        if (gitDir !== undefined && !isOwnRepo(gitDir, home)) return false
        const own = cmd === 'git' && flag === '-C' ? shellQuote(['git', ...rest]) : text
        if (!(await check('Bash', { command: own })).isReadOnly) return false
      }
      return true
    }
    // A call starts early only where core holds it read-only and doesn't refuse it. Core answers `ask` for most Bash
    // reads, which auto mode's classifier settles, and which would be asked anyway once the program got there.
    const speculate: Speculate = async (name, input) => {
      if (input === undefined) return READS.has(name) ? 'pass' : 'stop'
      if (!READS.has(name) && name !== 'Bash') return 'stop'
      if (name === 'Bash' && WAITS.test(JSON.stringify(input))) return 'stop'
      const { decision, isReadOnly } = await check(name, input)
      if (decision === 'deny') return 'stop'
      if (isReadOnly) return 'start'
      const command = typeof input === 'object' && input !== null && 'command' in input ? input.command : undefined
      return name === 'Bash' && typeof command === 'string' && (await bashReadOnly(command)) ? 'start' : 'stop'
    }
    const { value: notebook = {} } = await $.state.get(NOTEBOOK)
    const { value: helpers = {} } = await $.state.get(HELPERS)

    let started = 0
    let done = 0
    let failed = 0
    const outputs: string[] = []
    const images: Block[] = []
    const run = (signal: AbortSignal, maxImages: number) =>
      execute(
        code,
        tools,
        async (name, input) => {
          started += 1
          $.ui.status(`codemode ${done}/${started} · ${name}`)
          const args = typeof input === 'object' && input !== null ? input : {}
          // The script's arguments are only known at run time. Core checks them against the tool's own schema.
          const ran = await $.tool.call({ ...args, tool: name } as ToolCallArgs)
          done += 1
          $.ui.status(`codemode ${done}/${started} · ${name}`)
          if (ran.deny !== undefined) {
            failed += 1
            return { text: ran.deny, isError: true, result: null }
          }
          if (ran.isError === true) failed += 1
          if (Array.isArray(ran.result)) images.push(...ran.result.filter(isImage))
          const shown = await unspill(ran.text ?? JSON.stringify(ran.result))
          const text = name === 'Bash' ? shown.replace(CWD_NOTE, '') : shown
          outputs.push(text)
          return { text, isError: ran.isError === true, result: plain(ran.result) }
        },
        { signal, notebook, helpers, speculate },
      )
        .then(
          async result => {
            // Another run may have saved since this one started, so its values join what is there now.
            const kept = nextNotebook((await $.state.get(NOTEBOOK)).value ?? {}, result.values, result.helpers)
            await $.state.set(NOTEBOOK, kept.notebook)
            const { value: before = {} } = await $.state.get(HELPERS)
            await $.state.set(HELPERS, nextHelpers(before, result.helpers, Object.keys(result.values)))
            const text = render(result, kept, outputs, failed, images.length, Math.min(images.length, maxImages))
            return { ok: result.ok, text }
          },
          // An abort or an interpreter crash rejects, and fails the call the same way. An abort reads as Effect's fiber
          // interruption, so it's named for what happened.
          (error: unknown) => {
            const message = error instanceof Error ? error.message : String(error)
            return {
              ok: false,
              text:
                signal.aborted || message.startsWith('All fibers interrupted')
                  ? `cc-codemod: run interrupted after ${done} of ${started} tool calls finished.`
                  : `cc-codemod: ${message}`,
            }
          },
        )
        .finally(() => $.ui.status(undefined))

    if (background !== true) {
      const { ok, text } = await run(next.signal, MAX_IMAGES)
      // A deny is how a hook marks its answer an error, so a failed program reads as a failed call.
      if (!ok) return { deny: text }
      return { result: images.length > 0 ? [{ type: 'text', text }, ...images.slice(0, MAX_IMAGES)] : text }
    }

    // A subagent is gone by the time a background run ends, and nobody would read the answer.
    if (e.agentId !== undefined)
      return { deny: 'cc-codemod: a subagent has no background runs. Run the script without `background`.' }
    if (home === undefined) return { deny: 'cc-codemod: background runs need HOME to be set. Nothing ran.' }
    const dir = `${home}/.cache/cc-codemod/${await $.clock.now()}-${Math.random().toString(36).slice(2, 8)}`
    await $.fs.write(`${dir}/answer`, '')
    const held = await $.tool.call({
      tool: 'Bash',
      command: waiter(dir),
      description: 'Wait for a background codemod script',
      run_in_background: true,
      timeout: BACKGROUND_MS,
    })
    const task: unknown = held.result
    const id =
      typeof task === 'object' && task !== null && 'backgroundTaskId' in task ? task.backgroundTaskId : undefined
    if (typeof id !== 'string') {
      await $.fs.remove(`${dir}/answer`).catch(() => {})
      return { deny: `cc-codemod: could not start a background task, so nothing ran. ${held.deny ?? held.text ?? ''}` }
    }
    const stop = new AbortController()
    const poll = $.clock.every(STOP_POLL_MS, async () => {
      if (await $.fs.exists(`${dir}/stopped`)) stop.abort()
    })
    // A timer outlives this call, so the run goes on after the answer below.
    $.clock.after(0, async () => {
      const { ok, text } = await run(stop.signal, 0).finally(() => poll.cancel())
      if (stop.signal.aborted) {
        await Promise.all(['answer', 'stopped'].map(name => $.fs.remove(`${dir}/${name}`).catch(() => {})))
        await $.fs.remove(dir).catch(() => {})
        return
      }
      await $.fs.write(`${dir}/answer`, `${text}\n`)
      await $.fs.write(`${dir}/code`, ok ? '0' : '1')
    })
    return {
      result: `Running in the background as task ${id}. You'll be notified when it ends, and its output file holds the answer. TaskStop with that id stops it before its next tool call.`,
    }
  })
}
