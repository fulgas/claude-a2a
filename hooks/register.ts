import type { EngineInterface, PluginOptions, Register } from 'claude-code'

// The wire protocols (JSON-RPC + SSE, HTTP+JSON, gRPC) live in a Node bridge,
// dist/a2a.mjs: a hooks module has no sockets and $.http.fetch reads whole bodies.
const TOOL = (name: string) => `mcp__a2a__${name}`

type BridgeLine = { type: string; [key: string]: unknown }

async function* lines(stream: AsyncIterable<{ stream: string; text: string }>) {
  let buffered = ''
  for await (const { stream: pipe, text } of stream) {
    if (pipe !== 'stdout') continue
    buffered += text
    for (let at = buffered.indexOf('\n'); at >= 0; at = buffered.indexOf('\n')) {
      const line = buffered.slice(0, at).trim()
      buffered = buffered.slice(at + 1)
      if (line) yield JSON.parse(line) as BridgeLine
    }
  }
}

const bridge = ($: EngineInterface, args: string[], env?: Record<string, string>) =>
  $.process.spawn({ argv: ['node', `${$.plugin.root}/dist/a2a.mjs`, ...args], env })

const transportSchema = {
  type: 'string',
  enum: ['jsonrpc', 'rest', 'grpc'],
  description:
    "Wire protocol. jsonrpc = JSON-RPC over HTTP with SSE streaming. Default: the agent card's preferred one.",
}
const tokenSchema = {
  type: 'string',
  description:
    'Bearer token (a JWT), if the agent needs one and no saved OAuth client can fetch it. Default: $A2A_TOKEN.',
}
const apiKeySchema = {
  type: 'string',
  description:
    "API key, if the agent's card asks for one and it is not the saved client API key. Default: $A2A_API_KEY.",
}

// Tokens the bridge got, by its cache key, so a sign-in lasts the session. Kept in memory only, never on disk.
const tokens: Record<string, unknown> = {}

// Saved client credentials go to the bridge in its environment, over any the host sets; unset ones fall back to it.
function clientEnv(options: PluginOptions) {
  const env: Record<string, string> = {}
  const set = (name: string, value: unknown) => {
    if (value) env[name] = String(value)
  }
  set('A2A_API_KEY', options.clientApiKey)
  set('A2A_OAUTH_CLIENT_ID', options.oauthClientId)
  set('A2A_OAUTH_CLIENT_SECRET', options.oauthClientSecret)
  set('A2A_OAUTH_SCOPE', options.oauthScope)
  set('A2A_OAUTH_AUDIENCE', options.oauthAudience)
  set('A2A_OAUTH_REDIRECT_PORT', options.oauthRedirectPort)
  set('A2A_HTTP_USERNAME', options.clientUsername)
  set('A2A_HTTP_PASSWORD', options.clientPassword)
  set('A2A_TLS_CA', options.clientTlsCa)
  set('A2A_TLS_CERT', options.clientTlsCert)
  set('A2A_TLS_KEY', options.clientTlsKey)
  set('A2A_CARD_JWKS', options.trustedCardKeys)
  set('A2A_REQUIRE_SIGNED_CARDS', options.requireSignedCards && '1')
  if (Object.keys(tokens).length) env.A2A_TOKEN_CACHE = JSON.stringify(tokens)
  return env
}

// Where an incoming task runs: as a prompt in this conversation, in a subagent with a fresh context, or in a
// subagent that starts with a copy of this conversation.
const TASK_MODES = {
  inline: 'in this conversation, one at a time',
  subagent: 'as subagents with a fresh context',
  fork: 'as subagents that start with a copy of this conversation',
}
type TaskMode = keyof typeof TASK_MODES

// Server state lives in module variables: a reload kills the bridge child anyway.
let server:
  | { stop: () => Promise<unknown>; socket: string; info: BridgeLine; taskMode: TaskMode; progress: string }
  | undefined
// The A2A task each answer goes back to: by subagent id, or by the id of the main-thread turn that runs it.
const running = new Map<string, string>()
// The main thread's turn running now, for the tool calls in it, which carry no turn id.
let mainTurn: string | undefined
// Subagents seen working for no task, so the agent list is read once for each.
const strangers = new Set<string>()
// The task a subagent works for when a task's loop started it, or one that loop started, found by its parents in the
// session's agent list; a parent the main loop started is the inline task running now, if any.
async function ownerOf($: EngineInterface, agentId: string) {
  if (strangers.has(agentId)) return undefined
  const agents = await $.agent.list()
  let taskId: string | undefined
  for (let id: string | undefined = agentId, hops = 0; id !== undefined && !taskId && hops < 16; hops++) {
    const agent = agents.find(a => a.id === id)
    if (!agent) break
    taskId =
      agent.parentId === undefined
        ? taskOf(undefined, mainTurn)
        : (running.get(agent.parentId) ?? nested.get(agent.parentId))
    id = agent.parentId
  }
  if (taskId) nested.set(agentId, taskId)
  else strangers.add(agentId)
  return taskId
}
// The main loop's background work still in flight as its turn ended (a command run in the background, a monitor),
// from Stop, which comes just before that turn's turn.complete; a new main turn starts it at 0.
let mainBackground = 0
// Subagents a task's own loop started, and theirs in turn, by id: their steps are the task's too.
const nested = new Map<string, string>()
// The A2A task a loop's step belongs to: a subagent's by its id, or the task's it was started in; an inline task's by
// its turn.
const taskOf = (agentId: string | undefined, turnId: string | undefined) =>
  agentId !== undefined
    ? (running.get(agentId) ?? nested.get(agentId))
    : turnId !== undefined
      ? running.get(turnId)
      : undefined
// Inline tasks submitted to this conversation but not started yet, by the line their prompt opens with.
const queued = new Map<string, string>()
const inlineHeader = (taskId: string, caller: unknown) =>
  `A2A task ${taskId} from ${caller}. Your final reply this turn goes back to them as the task's answer.`

// Where a task may leave files to answer with, each sent back as an artifact of its own.
const withOutbox = (text: string, outbox: unknown) =>
  outbox
    ? `${text}\n\nTo answer with files as well as text, write them directly in ${outbox}: each file becomes an artifact named after it without its extension, and a .json file must hold one JSON object, sent as data. No links or folders there; anything else fails the task.`
    : text

// Whether Claude answered its last turn, so the bridge knows whether to refuse new tasks. A turn's end reason is a
// short word from Claude Code; it is cut to letters, digits and dashes, so no error text can reach a caller.
async function reportHealth($: EngineInterface, reason: string) {
  if (!server) return
  const word = reason.replace(/[^\w-]/g, '').slice(0, 40)
  const body =
    reason === 'answer'
      ? { ready: true }
      : { ready: false, reason: `Claude's last turn ended without an answer (${word})` }
  await $.http
    .fetch('http://a2a/health', { method: 'POST', socketPath: server.socket, body: JSON.stringify(body) })
    .catch(() => undefined)
}

// A step of a task's turn, as the bridge takes it: what the model thought or wrote, a tool it called, or what the tool
// returned. All of it goes to the bridge, which decides what a caller sees (taskProgress); none of it is a protocol's.
type Step =
  | { kind: 'thinking' | 'text'; text: string }
  | { kind: 'tool_call'; tool: string; input: unknown }
  | { kind: 'tool_result'; tool: string; output: string; error: boolean }
// Each task's steps go one after another, so the caller sees them in the order they happened.
const sending = new Map<string, Promise<unknown>>()
// A step's text, input or output is cut at STEP_MOST characters, saying how much was left out: a whole file read
// would otherwise go out as one status.
const STEP_MOST = 1024 * 1024
const capped = (text: string) =>
  text.length > STEP_MOST ? `${text.slice(0, STEP_MOST)}… [${text.length - STEP_MOST} more characters]` : text
function bounded(step: Step): Step {
  if (step.kind === 'tool_call') {
    const json = JSON.stringify(step.input ?? {})
    return json.length > STEP_MOST ? { ...step, input: { truncated: capped(json) } } : step
  }
  return step.kind === 'tool_result' ? { ...step, output: capped(step.output) } : { ...step, text: capped(step.text) }
}
function progress($: EngineInterface, taskId: string, whole: Step) {
  const s = server
  if (!s || s.progress === 'off') return
  const step = bounded(whole)
  const sent = (sending.get(taskId) ?? Promise.resolve()).then(() =>
    $.http
      .fetch('http://a2a/progress', { method: 'POST', socketPath: s.socket, body: JSON.stringify({ taskId, step }) })
      .catch(() => undefined),
  )
  sending.set(taskId, sent)
  void sent.then(() => sending.get(taskId) === sent && sending.delete(taskId))
}

async function reply($: EngineInterface, taskId: string, ok: boolean, text: string) {
  // Its steps first: none may reach the caller after the answer.
  await sending.get(taskId)
  if (!server) return
  await $.http.fetch('http://a2a/reply', {
    method: 'POST',
    socketPath: server.socket,
    body: JSON.stringify({ taskId, ok, text }),
  })
}

// The plugin's options, for the server and the client alike. Claude Code merges a plugin's options from every source,
// so under managed settings a user settings.json or a stored credential could add one the managed file leaves out: an
// apiKey beside OIDC, a higher limit, or requireSignedCards turned off. When managed settings configure this plugin,
// their options are the only ones.
async function pluginOptions($: EngineInterface, options: PluginOptions): Promise<PluginOptions> {
  const policy = (await $.settings.read({ source: 'policy' })) as {
    pluginConfigs?: Record<string, { options?: PluginOptions }>
  }
  const managed = Object.entries(policy?.pluginConfigs ?? {}).filter(([id]) => id.split('@')[0] === $.plugin.name)
  return managed.length === 0 ? options : Object.assign({}, ...managed.map(([, config]) => config.options ?? {}))
}

// Saved settings (userConfig) first; flags typed after /a2a-serve win, as the
// bridge's parseArgs keeps the last value. The API key travels in env, not argv.
// --task-mode is the plugin's, not the bridge's, so it is taken out here.
function serveArgs(options: PluginOptions, typedArgs: string[]) {
  let taskMode = String(options.taskMode || 'inline')
  const typed: string[] = []
  for (let i = 0; i < typedArgs.length; i++) {
    if (typedArgs[i] === '--task-mode') taskMode = typedArgs[++i] ?? ''
    else typed.push(typedArgs[i])
  }
  const saved = [
    '--port',
    String(options.port ?? 41241),
    '--grpc-port',
    String(options.grpcPort ?? 41242),
    '--host',
    String(options.host || '127.0.0.1'),
    '--name',
    String(options.name || 'Claude Code'),
    '--transports',
    String(options.transports || 'all'),
  ]
  for (const [flag, option] of [
    ['--max-concurrent-tasks', 'maxConcurrentTasks'],
    ['--tasks-per-minute', 'tasksPerMinute'],
    ['--auth-failures-per-minute', 'authFailuresPerMinute'],
    ['--max-request-mib', 'maxRequestMiB'],
    ['--outbox-max-files', 'outboxMaxFiles'],
    ['--outbox-max-file-mib', 'outboxMaxFileMiB'],
    ['--outbox-max-total-mib', 'outboxMaxTotalMiB'],
  ] as const) {
    if (options[option] !== undefined) saved.push(flag, String(options[option]))
  }
  if (options.publicHost) saved.push('--public-host', String(options.publicHost))
  if (options.oidcIssuer) saved.push('--oidc-issuer', String(options.oidcIssuer))
  for (const [flag, option] of [
    ['--oidc-audience', 'oidcAudience'],
    ['--required-scopes', 'requiredScopes'],
    ['--tls-cert', 'tlsCert'],
    ['--tls-key', 'tlsKey'],
    ['--tls-client-ca', 'tlsClientCa'],
    ['--card-signing-key', 'cardSigningKey'],
    ['--card-extensions', 'cardExtensions'],
    ['--input-modes', 'inputModes'],
    ['--fetch-url-hosts', 'fetchUrlHosts'],
    ['--task-progress', 'taskProgress'],
  ] as const) {
    if (options[option]) saved.push(flag, String(options[option]))
  }
  const env: Record<string, string> = options.apiKey ? { A2A_SERVE_API_KEY: String(options.apiKey) } : {}
  return { args: [...saved, ...typed], env, taskMode }
}

function startServer(
  $: EngineInterface,
  { args, env, taskMode: mode }: { args: string[]; env: Record<string, string>; taskMode: string },
): Promise<BridgeLine> {
  if (!(mode in TASK_MODES)) {
    return Promise.resolve({ type: 'error', error: `taskMode must be inline, subagent or fork, not "${mode}"` })
  }
  const taskMode = mode as TaskMode
  const socket = `/tmp/claude-a2a-${crypto.randomUUID().slice(0, 8)}.sock`
  const child = bridge($, ['serve', '--control', socket, ...args], env)
  return new Promise(resolve => {
    void (async () => {
      try {
        for await (const msg of lines(child)) {
          if (msg.type === 'ready') {
            // The last --task-progress wins, as in the bridge: with off, no step leaves the session.
            const at = args.lastIndexOf('--task-progress')
            const progress = at >= 0 ? String(args[at + 1]) : 'summary'
            server = { stop: () => child.return(undefined as never), socket, info: msg, taskMode, progress }
            $.ui.status(`A2A ${[msg.jsonrpc, msg.grpc && `gRPC ${msg.grpc}`].filter(Boolean).join(' · ')}`)
            resolve(msg)
          } else if (msg.type === 'error') {
            resolve(msg)
          } else if (msg.type === 'task') {
            const taskId = String(msg.taskId)
            const text = withOutbox(String(msg.text), msg.outbox)
            $.ui.toast(`A2A task from ${msg.caller}: ${text.slice(0, 60)}`)
            if (taskMode === 'inline') {
              // The prompt waits its turn while the person is working; turn.start ties it to the turn that runs it.
              const header = inlineHeader(taskId, msg.caller)
              queued.set(header, taskId)
              void $.prompt.submit({ text: `${header}\n\n${text}` }).then(
                entered => {
                  if (entered.drop === undefined) return
                  queued.delete(header)
                  return reply($, taskId, false, entered.drop)
                },
                // A task the conversation cannot take fails alone; the server goes on.
                err => {
                  queued.delete(header)
                  return reply($, taskId, false, `the conversation could not take the task: ${err}`)
                },
              )
            } else {
              // A task that cannot start (the Agent tool denied, say) fails alone; the server goes on.
              try {
                const spawned = await $.agent.spawn({
                  prompt: text,
                  description: `A2A ${msg.caller} ${taskId.slice(0, 8)}`,
                  ...(taskMode === 'fork' && { subagentType: 'fork' }),
                })
                if (spawned.deny !== undefined) await reply($, taskId, false, spawned.deny)
                else if (spawned.agentId) running.set(spawned.agentId, taskId)
              } catch (err) {
                await reply($, taskId, false, `the task's subagent could not start: ${err}`)
              }
            }
          } else if (msg.type === 'cancel') {
            for (const [header, taskId] of queued) if (taskId === msg.taskId) queued.delete(header)
            for (const [key, taskId] of running) {
              if (taskId !== msg.taskId) continue
              running.delete(key)
              // An inline task's key is its turn: stop it. A subagent is left to finish, unheard.
              if (taskMode === 'inline') await $.turn.abort({ turnId: key }).catch(() => undefined)
            }
          }
        }
      } catch (err) {
        resolve({ type: 'error', error: String(err) })
      } finally {
        server = undefined
        running.clear()
        queued.clear()
        $.ui.status(undefined)
      }
    })()
  })
}

const describeServer = (info: BridgeLine, taskMode: TaskMode) =>
  [
    `A2A server running. Incoming tasks run ${TASK_MODES[taskMode]} (taskMode ${taskMode}).`,
    `  card:     ${info.card}`,
    info.jsonrpc && `  jsonrpc:  ${info.jsonrpc}  (HTTP + SSE)`,
    info.rest && `  rest:     ${info.rest}`,
    info.grpc && `  grpc:     ${info.grpc}`,
  ]
    .filter(Boolean)
    .join('\n')

export const register: Register = (on, options) => {
  on('session.start', async ($, e, next) => {
    const started = await next(e)
    await Promise.all([
      $.tool.register({
        name: 'card',
        description:
          "Fetch a remote A2A agent's agent card (name, skills, transports, security) from its base URL. " +
          'Returns the extended card when the saved credentials can sign in, and whether the card is signed and verified.',
        inputSchema: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] },
      }),
      $.tool.register({
        name: 'send',
        description:
          'Send a message to a remote A2A agent and wait for the result (streams progress). ' +
          'Pass contextId to continue a conversation, taskId to answer a task in input-required or auth-required state. ' +
          'If the agent needs a person to sign in, the call shows them a URL and waits.',
        inputSchema: {
          type: 'object',
          properties: {
            url: { type: 'string', description: 'Agent base URL (the agent card is at /.well-known/agent-card.json).' },
            message: { type: 'string' },
            contextId: { type: 'string' },
            taskId: { type: 'string' },
            transport: transportSchema,
            token: tokenSchema,
            apiKey: apiKeySchema,
          },
          required: ['url', 'message'],
        },
      }),
      $.tool.register({
        name: 'get_task',
        description: 'Get the state and artifacts of a task on a remote A2A agent.',
        inputSchema: {
          type: 'object',
          properties: {
            url: { type: 'string' },
            taskId: { type: 'string' },
            transport: transportSchema,
            token: tokenSchema,
            apiKey: apiKeySchema,
          },
          required: ['url', 'taskId'],
        },
      }),
      $.tool.register({
        name: 'cancel_task',
        description: 'Cancel a task on a remote A2A agent.',
        inputSchema: {
          type: 'object',
          properties: {
            url: { type: 'string' },
            taskId: { type: 'string' },
            transport: transportSchema,
            token: tokenSchema,
            apiKey: apiKeySchema,
          },
          required: ['url', 'taskId'],
        },
      }),
      $.command.register({
        name: 'a2a-serve',
        description: 'Expose this session as an A2A agent (JSON-RPC/SSE, HTTP+JSON, gRPC)',
        argumentHint:
          '[--port 41241] [--grpc-port 41242] [--transports all|http|grpc] [--host 127.0.0.1] [--public-host NAME] [--api-key K] [--oidc-issuer URL --oidc-audience AUD [--required-scopes S]] [--tls-cert PEM --tls-key PEM [--tls-client-ca PEM]] [--card-signing-key PEM] [--max-concurrent-tasks 4] [--tasks-per-minute 30] [--task-mode inline|subagent|fork] [--name N]',
      }),
      $.command.register({ name: 'a2a-stop', description: 'Stop the A2A server' }),
    ])
    void pluginOptions($, options).then(
      serving => {
        if (!serving.autoServe) return
        void startServer($, serveArgs(serving, [])).then(info => {
          if (info.type !== 'ready') $.ui.toast(`A2A server failed: ${info.error}`)
        })
      },
      err => $.ui.toast(`A2A server failed: the managed settings could not be read: ${err?.message ?? err}`),
    )
    return started
  })

  // Client: every tool runs one bridge command and returns its result line.
  on('tool.call', async ($, e, next) => {
    const cmd = {
      [TOOL('card')]: 'card',
      [TOOL('send')]: 'send',
      [TOOL('get_task')]: 'get',
      [TOOL('cancel_task')]: 'cancel',
    }[e.tool]
    if (!cmd) return next(e)

    const input = e as unknown as Record<string, string | undefined>
    const args = [cmd, String(input.url)]
    if (cmd === 'send') args.push(String(input.message))
    if (cmd === 'get' || cmd === 'cancel') args.push(String(input.taskId))
    if (input.contextId) args.push('--context-id', input.contextId)
    if (cmd === 'send' && input.taskId) args.push('--task-id', input.taskId)
    if (input.transport) args.push('--transport', input.transport)

    let last: BridgeLine = { type: 'error', error: 'bridge exited without a result' }
    // A token or API key the call names goes in the environment, over the saved one: never in argv, which any local
    // user can read.
    const env = clientEnv(await pluginOptions($, options))
    if (input.token) env.A2A_TOKEN = input.token
    if (input.apiKey) env.A2A_API_KEY = input.apiKey
    for await (const msg of lines(bridge($, args, env))) {
      if (msg.type === 'progress') $.ui.notice(e.tool_use_id, `${msg.state}: ${String(msg.text).slice(0, 120)}`)
      else if (msg.type === 'login') {
        // The call waits until the person signs in: on a device page with a code, or in the browser.
        const text = `Sign in to the A2A agent at ${msg.url}${msg.code ? ` with the code ${msg.code}` : ''}`
        $.ui.notice(e.tool_use_id, text)
        $.ui.toast(text)
      } else if (msg.type === 'token') tokens[String(msg.key)] = msg.value
      else last = msg
    }
    const { type, ...rest } = last
    const result = JSON.stringify(rest, null, 2)
    return type === 'error' ? { result, isError: true as const } : { result }
  }).catch(($, e, next) => (next.called ? next(e) : { deny: `${$.plugin.name}: the A2A bridge failed.` }))

  // Server, inline: the main-thread turn an A2A prompt starts is the one that answers it.
  on('turn.start', async (_$, e, next) => {
    if (e.agentId === undefined) {
      mainTurn = e.turnId
      mainBackground = 0
      for (const [header, taskId] of queued) {
        if (!e.text.includes(header)) continue
        queued.delete(header)
        running.set(e.turnId, taskId)
      }
    }
    return next(e)
  })

  // Server: the steps of a task's turn, from the rows its conversation keeps, as each is written. Rows, not turn.step
  // or tool.call: the engine skips a plugin's own hooks for those events of a subagent the plugin spawned, which every
  // task in subagent or fork mode is, while session.append reaches it for every loop. Claude's rows hold its thinking,
  // text and tool calls, one block each; a tool-result row holds what a tool returned.
  const toolNames = new Map<string, string>()
  on('session.append', async ($, e, next) => {
    const done = await next(e)
    const blocks = Array.isArray(e.message.content) ? (e.message.content as Record<string, unknown>[]) : []
    const taskId =
      taskOf(e.agentId, e.agentId === undefined ? mainTurn : undefined) ??
      (e.agentId !== undefined ? await ownerOf($, e.agentId) : undefined)
    if (!taskId) return done
    for (const block of blocks) {
      if (e.door === 'response') {
        if (block.type === 'thinking' && typeof block.thinking === 'string' && block.thinking)
          progress($, taskId, { kind: 'thinking', text: block.thinking })
        else if (block.type === 'text' && typeof block.text === 'string' && block.text)
          progress($, taskId, { kind: 'text', text: block.text })
        else if ((block.type === 'tool_use' || block.type === 'server_tool_use') && typeof block.name === 'string') {
          if (typeof block.id === 'string') toolNames.set(block.id, block.name)
          progress($, taskId, { kind: 'tool_call', tool: block.name, input: block.input ?? {} })
        }
      } else if (e.door === 'tool-result' && block.type === 'tool_result') {
        const id = String(block.tool_use_id ?? '')
        const tool = toolNames.get(id) ?? 'tool'
        toolNames.delete(id)
        const content = block.content
        const output =
          typeof content === 'string'
            ? content
            : Array.isArray(content)
              ? (content as Record<string, unknown>[]).map(c => (typeof c.text === 'string' ? c.text : '')).join('\n')
              : ''
        progress($, taskId, { kind: 'tool_result', tool, output, error: block.is_error === true })
      }
    }
    return done
  })

  // turn.complete says only 'error' of a turn an API error ended; StopFailure, raised before it, says which kind
  // (rate_limit, overloaded, billing_error, ...). Kept per loop, a subagent's id or '' for the main one, until that
  // loop's turn ends. The word alone goes on: never the error's details.
  const failures = new Map<string, string>()
  on('classic.StopFailure', (_$, e, next) => {
    failures.set(e.agent_id ?? '', e.error)
    return next(e)
  })

  on('classic.Stop', (_$, e, next) => {
    mainBackground = e.agent_id === undefined ? (e.background_tasks?.length ?? 0) : mainBackground
    return next(e)
  })

  // Server: hand each finished subagent's or inline turn's answer back to its A2A task.
  on('turn.complete', async ($, e, next) => {
    const done = await next(e)
    const loop = e.agentId ?? ''
    const why = (e.reason === 'error' && failures.get(loop)) || String(e.reason)
    failures.delete(loop)
    const key = e.agentId ?? e.turnId
    const taskId = running.get(key)
    // A turn that ended to wait on its own background work is not the task's end: the subagent wakes when that
    // work is done, and the turn that ends with nothing pending answers. Meanwhile the outbox stays, and the steps go on.
    if (taskId && e.agentId !== undefined && e.reason === 'answer') {
      const status = (await $.agent.list()).find(a => a.id === e.agentId)?.status
      if (status === 'waiting') return done
    }
    // An inline turn cannot be followed into the turn its background work wakes, which the person's prompts may come
    // before: it fails, saying why, rather than answering before its work is done.
    const pending = taskId && e.agentId === undefined && e.reason === 'answer' ? mainBackground : 0
    if (taskId) {
      running.delete(key)
      // The task is answered: the subagents it started work for no task now.
      for (const [id, owner] of nested) if (owner === taskId) nested.delete(id)
      if (pending > 0)
        await reply(
          $,
          taskId,
          false,
          `the agent ended its turn with ${pending} background task${pending === 1 ? '' : 's'} still running`,
        )
      else
        await reply($, taskId, e.reason === 'answer', e.answer || `Claude Code's turn ended without an answer (${why})`)
    }
    // Every turn, a task's or the person's own, says whether Claude can answer; one the person stopped says nothing.
    if (!e.isAborted) await reportHealth($, why)
    return done
  })

  on('command.run', { command: 'a2a-serve' }, async ($, e) => {
    if (server) return { text: describeServer(server.info, server.taskMode) }
    let serving: PluginOptions
    try {
      serving = await pluginOptions($, options)
    } catch (err) {
      return { text: `A2A server failed: the managed settings could not be read: ${(err as Error)?.message ?? err}` }
    }
    const info = await startServer($, serveArgs(serving, e.args.split(/\s+/).filter(Boolean)))
    return {
      text:
        info.type === 'ready' && server ? describeServer(info, server.taskMode) : `A2A server failed: ${info.error}`,
    }
  })

  on('command.run', { command: 'a2a-stop' }, async () => {
    if (!server) return { text: 'A2A server is not running.' }
    await server.stop()
    return { text: 'A2A server stopped.' }
  })
}
