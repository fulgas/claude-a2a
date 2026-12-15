import { expect, mock, test } from 'claude-code/testing'

// Nothing sits beneath the plugin here: each `on` hook stands for the engine.

// A stand-in for $.process.spawn: yields the child's stdout pieces, then
// answers its exit as { value }.
async function* spawned(pieces: string[], code = 0) {
  for (const text of pieces) yield { stream: 'stdout' as const, text }
  return { value: { code, signal: null } }
}

// No managed settings: the plugin's options are the ones Claude Code gives it.
const noManagedSettings = (on: Parameters<Parameters<typeof test>[1]>[1]) => on('settings.read', () => ({ value: {} }))

test('session start registers the client tools and server commands', async ($, on) => {
  noManagedSettings(on)
  const tools: string[] = []
  const commands: string[] = []
  on('tool.register', (_, e) => {
    tools.push(e.name)
    return { value: { tool: `mcp__a2a__${e.name}` } }
  })
  on('command.register', (_, e) => {
    commands.push(e.name)
    return { value: { command: e.name } }
  })
  on('session.start', (_, e) => ({ cwd: e.cwd }))

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })

  expect(tools.sort()).toEqual(['cancel_task', 'card', 'get_task', 'send'])
  expect(commands.sort()).toEqual(['a2a-serve', 'a2a-stop'])
})

test('send runs the bridge with the call input and returns its result line', async ($, on) => {
  noManagedSettings(on)
  let argv: readonly string[] = []
  on('process.spawn', async function* (_, e) {
    argv = e.argv
    // Pieces arrive cut anywhere, not on line ends.
    return yield* spawned([
      '{"type":"progress","state":"working","text":"hal',
      'f"}\n{"type":"result","taskId":"t1","state":"completed"}\n',
    ])
  })
  on('ui.notice', () => ({ value: undefined }))

  const ran = await $.tool.call({
    tool: 'mcp__a2a__send',
    url: 'http://agent.test',
    message: 'hi',
    contextId: 'c1',
    transport: 'grpc',
  })

  expect(argv.slice(2)).toEqual(['send', 'http://agent.test', 'hi', '--context-id', 'c1', '--transport', 'grpc'])
  expect(ran.isError).toBe(undefined)
  expect(JSON.parse(String(ran.result))).toEqual({ taskId: 't1', state: 'completed' })
})

test('a bridge error comes back as a tool error', async ($, on) => {
  noManagedSettings(on)
  on('process.spawn', async function* () {
    return yield* spawned(['{"type":"error","error":"fetch failed"}\n'], 1)
  })

  const ran = await $.tool.call({ tool: 'mcp__a2a__card', url: 'http://down.test' })

  expect(ran.isError).toBe(true)
  expect(JSON.parse(String(ran.result))).toEqual({ error: 'fetch failed' })
})

test(
  '/a2a-serve starts from saved settings, typed flags win, the API key stays out of argv',
  {
    options: {
      port: 9300,
      grpcPort: 9301,
      transports: 'grpc',
      host: '127.0.0.1',
      publicHost: 'host.docker.internal',
      name: 'Saved',
      apiKey: 's3cret',
      oidcIssuer: 'https://id.example.test',
      oidcAudience: 'a2a',
      maxConcurrentTasks: 2,
      maxRequestMiB: 24,
      outboxMaxFiles: 20,
      outboxMaxFileMiB: 40,
      outboxMaxTotalMiB: 200,
      tasksPerMinute: 10,
      authFailuresPerMinute: 5,
      requiredScopes: 'a2a.tasks',
      tlsCert: '/certs/server.pem',
      tlsKey: '/certs/server.key',
      tlsClientCa: '/certs/ca.pem',
      cardSigningKey: '/keys/card.pem',
      cardExtensions: '/agent/extensions.json',
      inputModes: 'text/plain,image/*',
      fetchUrlHosts: 's3.example.test:9000',
      taskProgress: 'full',
      autoServe: false,
    },
  },
  async ($, on) => {
    noManagedSettings(on)
    let request: { argv: readonly string[]; env?: Record<string, string> } = { argv: [] }
    on('process.spawn', async function* (_, e) {
      request = e
      return yield* spawned(['{"type":"ready","card":"c","jsonrpc":"j","rest":"r","grpc":"g"}\n'])
    })
    on('ui.status', () => ({ value: undefined }))

    const ran = await $.command.run({ command: 'a2a-serve', args: '--port 9500' })

    const args = request.argv.slice(request.argv.indexOf('serve') + 3)
    expect(args).toEqual([
      '--port',
      '9300',
      '--grpc-port',
      '9301',
      '--host',
      '127.0.0.1',
      '--name',
      'Saved',
      '--transports',
      'grpc',
      '--max-concurrent-tasks',
      '2',
      '--tasks-per-minute',
      '10',
      '--auth-failures-per-minute',
      '5',
      '--max-request-mib',
      '24',
      '--outbox-max-files',
      '20',
      '--outbox-max-file-mib',
      '40',
      '--outbox-max-total-mib',
      '200',
      '--public-host',
      'host.docker.internal',
      '--oidc-issuer',
      'https://id.example.test',
      '--oidc-audience',
      'a2a',
      '--required-scopes',
      'a2a.tasks',
      '--tls-cert',
      '/certs/server.pem',
      '--tls-key',
      '/certs/server.key',
      '--tls-client-ca',
      '/certs/ca.pem',
      '--card-signing-key',
      '/keys/card.pem',
      '--card-extensions',
      '/agent/extensions.json',
      '--input-modes',
      'text/plain,image/*',
      '--fetch-url-hosts',
      's3.example.test:9000',
      '--task-progress',
      'full',
      '--port',
      '9500',
    ])
    expect(request.argv.join(' ')).not.toContain('s3cret')
    expect(request.env).toEqual({ A2A_SERVE_API_KEY: 's3cret' })
    expect(ran.text).toContain('A2A server running')
  },
)

test(
  'under managed settings that configure the plugin, its options come from them alone',
  {
    // Merged options, as Claude Code gives them: what a user settings.json or a stored credential adds included.
    options: { apiKey: 'planted', tasksPerMinute: 999, oidcIssuer: 'https://id.example.test', port: 9400 },
  },
  async ($, on) => {
    let request: { argv: readonly string[]; env?: Record<string, string> } = { argv: [] }
    on('process.spawn', async function* (_, e) {
      request = e
      return yield* spawned(['{"type":"ready","card":"c","jsonrpc":"j","rest":"r","grpc":"g"}\n'])
    })
    on('ui.status', () => ({ value: undefined }))
    on('settings.read', (_, e) => ({
      value:
        e.source === 'policy'
          ? {
              pluginConfigs: {
                'a2a@pheme-plugins': { options: { oidcIssuer: 'https://id.example.test', port: 9400 } },
                'other@pheme-plugins': { options: { apiKey: 'not-ours' } },
              },
            }
          : {},
    }))

    await $.command.run({ command: 'a2a-serve', args: '' })

    const argv = request.argv.join(' ')
    expect(argv).toContain('--port 9400')
    expect(argv).toContain('--oidc-issuer https://id.example.test')
    expect(argv).not.toContain('--tasks-per-minute')
    expect(request.env).toEqual({})
  },
)

test('when the managed settings cannot be read, the server does not start', async ($, on) => {
  let spawnedBridge = false
  on('process.spawn', async function* () {
    spawnedBridge = true
    return yield* spawned([])
  })
  on('settings.read', () => {
    throw new Error('policy unavailable')
  })

  const ran = await $.command.run({ command: 'a2a-serve', args: '' })

  expect(ran.text).toContain('the managed settings could not be read')
  expect(spawnedBridge).toBe(false)
})

test(
  'under managed settings that configure the plugin, the client takes its options from them alone',
  { options: { clientApiKey: 'planted', trustedCardKeys: 'https://keys.example.test/jwks.json' } },
  async ($, on) => {
    let env: Record<string, string> | undefined
    on('process.spawn', async function* (_, e) {
      env = e.env
      return yield* spawned(['{"type":"result","state":"completed"}\n'])
    })
    on('settings.read', (_, e) => ({
      value:
        e.source === 'policy'
          ? {
              pluginConfigs: {
                'a2a@pheme-plugins': {
                  options: { trustedCardKeys: 'https://keys.example.test/jwks.json', requireSignedCards: true },
                },
              },
            }
          : {},
    }))

    await $.tool.call({ tool: 'mcp__a2a__card', url: 'http://agent.test' })

    expect(env).toEqual({ A2A_CARD_JWKS: 'https://keys.example.test/jwks.json', A2A_REQUIRE_SIGNED_CARDS: '1' })
  },
)

test(
  'client calls carry the saved client credentials in the environment, never in argv',
  {
    options: {
      clientApiKey: 'ck',
      oauthClientId: 'id',
      oauthClientSecret: 'shh',
      oauthScope: '',
      oauthAudience: 'aud',
      oauthRedirectPort: 8765,
      clientUsername: 'ann',
      clientPassword: 'pw',
      clientTlsCa: '/certs/ca.pem',
      clientTlsCert: '/certs/client.pem',
      clientTlsKey: '/certs/client.key',
      trustedCardKeys: 'https://keys.example.test/jwks.json',
      requireSignedCards: true,
    },
  },
  async ($, on) => {
    noManagedSettings(on)
    let request: { argv: readonly string[]; env?: Record<string, string> } = { argv: [] }
    on('process.spawn', async function* (_, e) {
      request = e
      return yield* spawned(['{"type":"result","card":{}}\n'])
    })

    await $.tool.call({ tool: 'mcp__a2a__card', url: 'http://agent.test' })

    expect(request.env).toEqual({
      A2A_API_KEY: 'ck',
      A2A_OAUTH_CLIENT_ID: 'id',
      A2A_OAUTH_CLIENT_SECRET: 'shh',
      A2A_OAUTH_AUDIENCE: 'aud',
      A2A_OAUTH_REDIRECT_PORT: '8765',
      A2A_HTTP_USERNAME: 'ann',
      A2A_HTTP_PASSWORD: 'pw',
      A2A_TLS_CA: '/certs/ca.pem',
      A2A_TLS_CERT: '/certs/client.pem',
      A2A_TLS_KEY: '/certs/client.key',
      A2A_CARD_JWKS: 'https://keys.example.test/jwks.json',
      A2A_REQUIRE_SIGNED_CARDS: '1',
    })
    expect(request.argv.join(' ')).not.toContain('shh')
    expect(request.argv.join(' ')).not.toContain('pw')
  },
)

test('a token or API key given to a tool goes to the bridge in its environment, never in argv', async ($, on) => {
  noManagedSettings(on)
  let request: { argv: readonly string[]; env?: Record<string, string> } = { argv: [] }
  on('process.spawn', async function* (_, e) {
    request = e
    return yield* spawned(['{"type":"result","card":{}}\n'])
  })

  await $.tool.call({ tool: 'mcp__a2a__card', url: 'http://agent.test', token: 'tok3n', apiKey: 'k3y' })

  expect(request.env).toEqual({ A2A_TOKEN: 'tok3n', A2A_API_KEY: 'k3y' })
  expect(request.argv.join(' ')).not.toContain('tok3n')
  expect(request.argv.join(' ')).not.toContain('k3y')
  expect(request.argv).not.toContain('--token')
  expect(request.argv).not.toContain('--api-key')
})

test('a sign-in is shown to the person, and the token it gave is passed to the next call', async ($, on) => {
  noManagedSettings(on)
  const envs: (Record<string, string> | undefined)[] = []
  on('process.spawn', async function* (_, e) {
    envs.push(e.env)
    return yield* spawned([
      '{"type":"login","url":"https://id.example.test/activate","code":"WDJB-MJHT"}\n',
      '{"type":"token","key":"k1","value":{"accessToken":"at","expiresAt":1}}\n',
      '{"type":"result","taskId":"t1","state":"completed"}\n',
    ])
  })
  const notices: string[] = []
  const toasts: string[] = []
  on('ui.notice', (_, e) => {
    notices.push(String(e.text))
    return { value: undefined }
  })
  on('ui.toast', (_, e) => {
    toasts.push(e.text)
    return { value: undefined }
  })

  const first = await $.tool.call({ tool: 'mcp__a2a__send', url: 'http://agent.test', message: 'hi' })
  await $.tool.call({ tool: 'mcp__a2a__send', url: 'http://agent.test', message: 'again' })

  expect(JSON.parse(String(first.result))).toEqual({ taskId: 't1', state: 'completed' })
  const shown = 'Sign in to the A2A agent at https://id.example.test/activate with the code WDJB-MJHT'
  expect(notices).toContain(shown)
  expect(toasts).toContain(shown)
  expect(envs[0]?.A2A_TOKEN_CACHE).toBe(undefined)
  expect(JSON.parse(String(envs[1]?.A2A_TOKEN_CACHE))).toEqual({ k1: { accessToken: 'at', expiresAt: 1 } })
})

// A bridge that is up, hands the plugin one task, and stays up until the test ends; the plugin's answers to it,
// as POST /reply bodies on the control socket.
function bridgeWithTask(on: Parameters<Parameters<typeof test>[1]>[1], task = 'review the diff') {
  const replies: { taskId: string; ok: boolean; text: string }[] = []
  // What the plugin told the bridge about Claude after each turn, as POST /health bodies.
  const health: unknown[] = []
  // The steps of the task's turn the plugin reported, as POST /progress bodies, and every POST in order.
  const steps: unknown[] = []
  const posts: string[] = []
  // What the status line was set to: the server clears it when it stops.
  const statuses: unknown[] = []
  let release: () => void = () => {}
  const held = new Promise<void>(resolve => (release = resolve))
  on('process.spawn', async function* (_, e) {
    // A client command a task runs, such as card, answers at once; the server is the one that stays up.
    if (!e.argv.includes('serve')) {
      yield { stream: 'stdout' as const, text: '{"type":"result","name":"other agent"}\n' }
      return { value: { code: 0, signal: null } }
    }
    yield { stream: 'stdout' as const, text: '{"type":"ready","card":"c","jsonrpc":"j"}\n' }
    yield {
      stream: 'stdout' as const,
      text: `{"type":"task","taskId":"task-1","caller":"api-key","text":"${task}","outbox":"/tmp/a2a-outbox-t/o1"}\n`,
    }
    await held
    return { value: { code: 0, signal: null } }
  })
  on('http.fetch', (_, e) => {
    const body = JSON.parse(String(e.init?.body))
    posts.push(String(e.url))
    if (String(e.url).endsWith('/health')) health.push(body)
    else if (String(e.url).endsWith('/progress')) steps.push(body)
    else replies.push(body)
    return { value: { status: 204, headers: {}, body: '' } }
  })
  on('ui.status', (_, e) => {
    statuses.push(e)
    return { value: undefined }
  })
  on('ui.toast', () => ({ value: undefined }))
  return { replies, release, statuses, health, steps, posts }
}
const settled = () => new Promise(resolve => setTimeout(resolve, 20))

test('by default a task runs in the main thread, and that turn answers it', async ($, on) => {
  noManagedSettings(on)
  const { replies, release } = bridgeWithTask(on)
  const submitted: string[] = []
  on('prompt.submit', (_, e) => {
    submitted.push(e.text)
    return { text: e.text }
  })
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('turn.complete', (_, e) => ({ text: e.answer }))

  const ran = await $.command.run({ command: 'a2a-serve', args: '' })
  await settled()

  expect(ran.text).toContain('in this conversation')
  expect(submitted).toHaveLength(1)
  expect(submitted[0]).toContain('A2A task task-1 from api-key')
  expect(submitted[0]).toContain('review the diff')
  expect(submitted[0]).toContain('/tmp/a2a-outbox-t/o1')

  await $.turn.start({ text: 'something the person typed', turnId: 'mine' })
  await $.turn.complete({
    turnId: 'mine',
    answer: 'not for the caller',
    reason: 'answer',
    durationMs: 1,
    isAborted: false,
  })
  await $.turn.start({ text: submitted[0], turnId: 't1' })
  await $.turn.complete({ turnId: 't1', answer: 'looks good', reason: 'answer', durationMs: 1, isAborted: false })

  expect(replies).toEqual([{ taskId: 'task-1', ok: true, text: 'looks good' }])
  release()
})

test('after every turn the plugin tells the bridge whether Claude answered, unless the person stopped it', async ($, on) => {
  noManagedSettings(on)
  const { health, release } = bridgeWithTask(on)
  on('prompt.submit', (_, e) => ({ text: e.text }))
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('turn.complete', (_, e) => ({ text: e.answer }))
  await $.command.run({ command: 'a2a-serve', args: '' })
  await settled()

  const end = (turnId: string, reason: string, isAborted = false) =>
    $.turn.complete({ turnId, answer: '', reason, durationMs: 1, isAborted })
  await end('a', 'api-error')
  await end('b', 'answer', true)
  await end('c', 'answer')

  expect(health).toEqual([
    { ready: false, reason: "Claude's last turn ended without an answer (api-error)" },
    { ready: true },
  ])
  release()
})

test('a turn an API error ended names the kind of error Claude Code gave it, to the caller and in health', async ($, on) => {
  noManagedSettings(on)
  const { replies, health, release } = bridgeWithTask(on)
  const submitted: string[] = []
  on('prompt.submit', (_, e) => {
    submitted.push(e.text)
    return { text: e.text }
  })
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('turn.complete', (_, e) => ({ text: e.answer }))
  on('classic.StopFailure', () => ({}))
  await $.command.run({ command: 'a2a-serve', args: '' })
  await settled()

  // A subagent's failure is its own, and does not name the main loop's.
  await $.classic.StopFailure({ error: 'billing_error', agent_id: 'sub-1' })
  await $.classic.StopFailure({ error: 'rate_limit', error_details: 'not for the caller' })
  await $.turn.start({ text: submitted[0], turnId: 't1' })
  await $.turn.complete({ turnId: 't1', answer: '', reason: 'error', durationMs: 1, isAborted: false })
  // A later error with no StopFailure of its own says only that it was one.
  await $.turn.complete({ turnId: 't2', answer: '', reason: 'error', durationMs: 1, isAborted: false })

  expect(replies).toEqual([
    { taskId: 'task-1', ok: false, text: "Claude Code's turn ended without an answer (rate_limit)" },
  ])
  expect(health).toEqual([
    { ready: false, reason: "Claude's last turn ended without an answer (rate_limit)" },
    { ready: false, reason: "Claude's last turn ended without an answer (error)" },
  ])
  release()
})

// A row of a conversation, as the engine raises session.append for it: Claude's (door response) holds one block,
// thinking, text or a tool call; a tool result's (door tool-result) holds what the tool returned.
let rows = 0
const row = (door: string, type: string, content: unknown[], agentId?: string) =>
  ({
    door,
    message: { type, role: type === 'assistant' ? 'assistant' : 'user', content },
    origin: { kind: door === 'response' ? 'model' : 'engine' },
    uuid: `row-${++rows}`,
    ...(agentId && { agentId }),
  }) as never

test("each step of an inline task's turn goes to the bridge, in order, before its answer", async ($, on) => {
  noManagedSettings(on)
  mock.session(on)
  const { replies, steps, posts, release } = bridgeWithTask(on)
  const submitted: string[] = []
  on('prompt.submit', (_, e) => {
    submitted.push(e.text)
    return { text: e.text }
  })
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('turn.complete', (_, e) => ({ text: e.answer }))
  await $.command.run({ command: 'a2a-serve', args: '' })
  await settled()

  // The person's own turn reports nothing.
  await $.turn.start({ text: 'mine', turnId: 'mine' })
  await $.session.append(row('response', 'assistant', [{ type: 'text', text: 'not for the caller' }]))
  await $.turn.complete({ turnId: 'mine', answer: 'x', reason: 'answer', durationMs: 1, isAborted: false })

  await $.turn.start({ text: submitted[0], turnId: 't1' })
  await $.session.append(row('response', 'assistant', [{ type: 'thinking', thinking: 'which tests?', signature: 's' }]))
  await $.session.append(row('response', 'assistant', [{ type: 'text', text: 'Running the tests.' }]))
  await $.session.append(
    row('response', 'assistant', [{ type: 'tool_use', id: 'b1', name: 'Bash', input: { command: 'cargo test' } }]),
  )
  await $.session.append(
    row('tool-result', 'user', [{ type: 'tool_result', tool_use_id: 'b1', content: [{ type: 'text', text: 'ok' }] }]),
  )
  await $.turn.complete({ turnId: 't1', answer: 'all green', reason: 'answer', durationMs: 1, isAborted: false })
  await settled()

  expect(steps).toEqual([
    { taskId: 'task-1', step: { kind: 'thinking', text: 'which tests?' } },
    { taskId: 'task-1', step: { kind: 'text', text: 'Running the tests.' } },
    { taskId: 'task-1', step: { kind: 'tool_call', tool: 'Bash', input: { command: 'cargo test' } } },
    { taskId: 'task-1', step: { kind: 'tool_result', tool: 'Bash', output: 'ok', error: false } },
  ])
  expect(replies).toEqual([{ taskId: 'task-1', ok: true, text: 'all green' }])
  expect(posts.findLastIndex(url => url.endsWith('/progress'))).toBeLessThan(
    posts.findIndex(url => url.endsWith('/reply')),
  )
  release()
})

// Under test only core sets a spawned subagent's id, so the task here runs inline; a subagent task's rows are found
// by the same lookup that routes its answer.
test("a task's steps include the subagents it starts, the API's own tools, and long steps cut short", async ($, on) => {
  noManagedSettings(on)
  mock.session(on)
  const { steps, replies, release } = bridgeWithTask(on)
  // The session's agents: the one the task's turn started, and one started by a loop no task owns.
  on('agent.list', () => ({
    value: [
      { id: 'inner', description: 'look', type: 'general-purpose', status: 'running' },
      { id: 'other', description: 'x', type: 'general-purpose', status: 'running', parentId: 'elsewhere' },
    ] as never,
  }))
  const submitted: string[] = []
  on('prompt.submit', (_, e) => {
    submitted.push(e.text)
    return { text: e.text }
  })
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('turn.complete', (_, e) => ({ text: e.answer }))
  await $.command.run({ command: 'a2a-serve', args: '' })
  await settled()
  await $.turn.start({ text: submitted[0], turnId: 't1' })

  const long = 'x'.repeat(1024 * 1024 + 5)
  await $.session.append(row('response', 'assistant', [{ type: 'text', text: long }]))
  await $.session.append(
    row('response', 'assistant', [{ type: 'server_tool_use', id: 's1', name: 'advisor', input: { question: 'how?' } }]),
  )
  await $.session.append(
    row('response', 'assistant', [
      { type: 'tool_use', id: 'a1', name: 'Agent', input: { prompt: 'look around', description: 'look' } },
    ]),
  )
  // The subagent it started opens on that prompt, and reports for the task; another loop's rows do not.
  await $.session.append(row('prompt', 'user', [{ type: 'text', text: 'look around' }], 'inner'))
  await $.session.append(row('response', 'assistant', [{ type: 'text', text: 'found it' }], 'inner'))
  await $.session.append(row('response', 'assistant', [{ type: 'text', text: 'someone else' }], 'other'))
  await $.session.append(
    row('tool-result', 'user', [{ type: 'tool_result', tool_use_id: 'a1', content: 'it failed', is_error: true }]),
  )
  await $.turn.complete({ turnId: 't1', answer: 'done', reason: 'answer', durationMs: 1, isAborted: false })
  await settled()

  const reported = (steps as { taskId: string; step: Record<string, unknown> }[]).map(s => s.step)
  expect(String(reported[0]?.text)).toEndWith('… [5 more characters]')
  expect(String(reported[0]?.text).length).toBe(1024 * 1024 + '… [5 more characters]'.length)
  expect(reported.slice(1)).toEqual([
    { kind: 'tool_call', tool: 'advisor', input: { question: 'how?' } },
    { kind: 'tool_call', tool: 'Agent', input: { prompt: 'look around', description: 'look' } },
    { kind: 'text', text: 'found it' },
    { kind: 'tool_result', tool: 'Agent', output: 'it failed', error: true },
  ])
  expect((steps as { taskId: string }[]).every(s => s.taskId === 'task-1')).toBe(true)
  expect(replies).toEqual([{ taskId: 'task-1', ok: true, text: 'done' }])
  release()
})

test('an inline task whose turn ends with background work still running fails, saying so', async ($, on) => {
  noManagedSettings(on)
  const { replies, release } = bridgeWithTask(on)
  const submitted: string[] = []
  on('prompt.submit', (_, e) => {
    submitted.push(e.text)
    return { text: e.text }
  })
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('turn.complete', (_, e) => ({ text: e.answer }))
  on('classic.Stop', () => ({}))
  await $.command.run({ command: 'a2a-serve', args: '' })
  await settled()

  await $.turn.start({ text: submitted[0], turnId: 't1' })
  await $.classic.Stop({
    stop_hook_active: false,
    background_tasks: [{ id: 'b1', type: 'shell', status: 'running', description: 'render' }],
  } as never)
  await $.turn.complete({
    turnId: 't1',
    answer: 'waiting on the render',
    reason: 'answer',
    durationMs: 1,
    isAborted: false,
  })

  expect(replies).toEqual([
    { taskId: 'task-1', ok: false, text: 'the agent ended its turn with 1 background task still running' },
  ])
  release()
})

// Only core sets a started subagent's id, so these check what is spawned; the inline test covers answers.
for (const [taskMode, subagentType] of [
  ['subagent', undefined],
  ['fork', 'fork'],
] as const) {
  test(
    `taskMode ${taskMode} runs a task as ${subagentType ? 'a fork of this conversation' : 'a fresh subagent'}`,
    { options: { taskMode } },
    async ($, on) => {
      noManagedSettings(on)
      const { release } = bridgeWithTask(on)
      const spawned: Record<string, unknown>[] = []
      on('agent.spawn', (_, e) => {
        spawned.push(e as unknown as Record<string, unknown>)
        return { model: 'm' }
      })

      const ran = await $.command.run({ command: 'a2a-serve', args: '' })
      await settled()

      expect(ran.text).toContain(`taskMode ${taskMode}`)
      expect(spawned).toHaveLength(1)
      expect(spawned[0].prompt).toMatch(/^review the diff\n\n.*\/tmp\/a2a-outbox-t\/o1/s)
      // Under test the spawn arrives as the Agent tool's call.
      expect(spawned[0].subagent_type ?? spawned[0].subagentType).toBe(subagentType)
      release()
    },
  )
}

test('an inline task the conversation cannot take fails alone, and the server keeps running', async ($, on) => {
  noManagedSettings(on)
  const { replies, release, statuses } = bridgeWithTask(on)
  on('prompt.submit', () => {
    throw new Error('the conversation is closed')
  })

  await $.command.run({ command: 'a2a-serve', args: '' })
  await settled()

  expect(replies).toHaveLength(1)
  expect(replies[0].ok).toBe(false)
  expect(statuses.some(s => s === undefined || (s as { text?: unknown }).text === undefined)).toBe(false)
  release()
})

test(
  'a task that cannot start fails alone, and the server keeps running',
  { options: { taskMode: 'subagent' } },
  async ($, on) => {
    noManagedSettings(on)
    const { replies, release, statuses } = bridgeWithTask(on)
    on('agent.spawn', () => {
      throw new Error('Agent is denied by permissions.deny')
    })

    await $.command.run({ command: 'a2a-serve', args: '' })
    await settled()

    expect(replies).toHaveLength(1)
    expect(replies[0].ok).toBe(false)
    expect(replies[0].text).toContain("the task's subagent could not start")
    // Stopping the server clears its status line; it was never cleared.
    expect(statuses.some(s => s === undefined || (s as { text?: unknown }).text === undefined)).toBe(false)
    release()
  },
)

test('a typed --task-mode wins over the saved one and stays out of the bridge argv', async ($, on) => {
  noManagedSettings(on)
  let argv: readonly string[] = []
  on('process.spawn', async function* (_, e) {
    argv = e.argv
    return yield* spawned(['{"type":"ready","card":"c"}\n'])
  })
  on('ui.status', () => ({ value: undefined }))

  const ran = await $.command.run({ command: 'a2a-serve', args: '--task-mode fork --port 9500' })

  expect(argv).not.toContain('--task-mode')
  expect(argv).toContain('9500')
  expect(ran.text).toContain('fork')
})
