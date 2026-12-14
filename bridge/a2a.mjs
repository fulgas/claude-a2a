// A2A bridge for the Claude Code `a2a` plugin.
//
// Client:  a2a card   <url>
//          a2a send   <url> <text> [--transport jsonrpc|rest|grpc] [--context-id ID] [--task-id ID]
//          a2a get    <url> <taskId> [--transport ...]
//          a2a cancel <url> <taskId> [--transport ...]
//          Credentials, as the agent card asks for them: [--api-key K] (or $A2A_API_KEY), [--token T] (or $A2A_TOKEN),
//          $A2A_HTTP_USERNAME and $A2A_HTTP_PASSWORD for HTTP Basic, or $A2A_OAUTH_CLIENT_ID (with
//          $A2A_OAUTH_CLIENT_SECRET, $A2A_OAUTH_SCOPE, $A2A_OAUTH_AUDIENCE, $A2A_OAUTH_REDIRECT_PORT) for an OAuth 2.0
//          grant. TLS: $A2A_TLS_CA to trust, $A2A_TLS_CERT and $A2A_TLS_KEY to present (PEM files). Card signatures:
//          $A2A_CARD_JWKS (a key set's URL or file) to trust, $A2A_REQUIRE_SIGNED_CARDS=1 to refuse unsigned cards.
//          $A2A_TOKEN_CACHE holds tokens from earlier calls, as {"type":"token"} lines reported them.
// Server:  a2a serve  --control <unix socket> [--host 127.0.0.1] [--port 41241] [--grpc-port 41242]
//                     [--public-host NAME] [--transports all|http|grpc] [--api-key K (or $A2A_SERVE_API_KEY)]
//                     [--oidc-issuer URL --oidc-audience AUD [--required-scopes "S1 S2"]]
//                     [--tls-cert PEM --tls-key PEM [--tls-client-ca PEM]] [--card-signing-key PEM|JWK] [--card-extensions FILE]
//                     [--input-modes text/plain,application/json]
//                     [--max-concurrent-tasks 4] [--tasks-per-minute 30] [--auth-failures-per-minute 20]
//                     [--max-request-mib 16] [--outbox-max-files 15] [--outbox-max-file-mib 32] [--outbox-max-total-mib 90]
//                     [--fetch-url-hosts HOST[:PORT],...] [--task-progress summary|full|off]
//
// Output is NDJSON on stdout. `serve` prints {"type":"task",...} for every incoming
// task and waits for the plugin to POST the answer to /reply on the control socket. A client prints
// {"type":"login",url,code?} when a person must sign in, and {"type":"token",key,value} for each token it gets.
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { parseArgs } from 'node:util'
import {
  AGENT_CARD_PATH,
  AgentCard,
  CancelTaskRequest,
  GetTaskRequest,
  SendMessageRequest,
  Task,
  TaskArtifactUpdateEvent,
  TaskStatusUpdateEvent,
  taskStateToJSON,
} from '@a2a-js/sdk'
import {
  ClientFactory,
  ClientFactoryOptions,
  DefaultAgentCardResolver,
  JsonRpcTransportFactory,
  RestTransportFactory,
} from '@a2a-js/sdk/client'
import { GrpcTransportFactory } from '@a2a-js/sdk/client/grpc'
import { ContentTypeNotSupportedError } from '@a2a-js/sdk/errors'
import { AgentEvent, DefaultRequestHandler, InMemoryTaskStore } from '@a2a-js/sdk/server'
import { agentCardHandler, jsonRpcHandler, restHandler } from '@a2a-js/sdk/server/express'
import { A2AService, grpcService } from '@a2a-js/sdk/server/grpc'
import * as grpc from '@grpc/grpc-js'
import express from 'express'
import { rateLimit } from 'express-rate-limit'
import { Agent, fetch as tlsFetch } from 'undici'

import { cardSigner, clientAuth, perMinute, serverAuth, verifyCard } from './auth.mjs'
import { FETCH_DEFAULTS, urlHostList, writeInbox } from './inbox.mjs'
import { OUTBOX_LIMITS, OUTPUT_MODES, readOutbox, UPLOAD_EXTENSION, upload, uploadsFrom } from './outbox.mjs'

// Read at run time, so a release bumps package.json alone and dist/ stays as built.
// From bridge/ and from dist/ alike, package.json is one folder up.
const VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version

const TRANSPORTS = { jsonrpc: 'JSONRPC', rest: 'HTTP+JSON', grpc: 'GRPC' }
// The Secure Passport v1 extension (a2a-samples), by the URI of its folder there.
const SECURE_PASSPORT = 'https://github.com/a2aproject/a2a-samples/tree/main/extensions/secure-passport'
// How long a turn that ended without an answer keeps the agent not ready, unless one answers first.
const NOT_READY_MS = 60_000

const out = obj => process.stdout.write(`${JSON.stringify(obj)}\n`)
const stateName = s => taskStateToJSON(s).replace('TASK_STATE_', '').toLowerCase()

function partText(part) {
  const c = part.content
  if (!c) return ''
  if (c.$case === 'text' || c.$case === 'url') return c.value
  if (c.$case === 'data') return JSON.stringify(c.value)
  return `[${c.value.length} bytes ${part.mediaType || 'binary'}${part.filename ? ` ${part.filename}` : ''}]`
}
const partsText = (parts = []) => parts.map(partText).filter(Boolean).join('\n')

// ---------- client ----------

// TLS for every client connection: the CA to trust instead of the system's, and the certificate to present.
function clientTls() {
  const read = name => (process.env[name] ? readFileSync(process.env[name]) : undefined)
  const [ca, cert, key] = [read('A2A_TLS_CA'), read('A2A_TLS_CERT'), read('A2A_TLS_KEY')]
  if (Boolean(cert) !== Boolean(key)) throw new Error('A2A_TLS_CERT and A2A_TLS_KEY go together')
  const dispatcher = ca || cert ? new Agent({ connect: { ca, cert, key } }) : undefined
  return {
    fetch: dispatcher ? (input, init) => tlsFetch(input, { ...init, dispatcher }) : fetch,
    // gRPC goes over TLS when the card names it https://, or came over HTTPS, or TLS is configured.
    grpc: secure =>
      secure || ca || cert
        ? grpc.credentials.createSsl(ca ?? null, key ?? null, cert ?? null)
        : grpc.credentials.createInsecure(),
    clientCertificate: Boolean(cert),
  }
}

// The agent's card, with its signatures checked.
async function agent(url) {
  const tls = clientTls()
  const env = process.env
  const verify = card =>
    verifyCard(card, url, {
      fetch: tls.fetch,
      trustedKeys: env.A2A_CARD_JWKS || undefined,
      requireSigned: ['1', 'true'].includes(env.A2A_REQUIRE_SIGNED_CARDS),
    })
  const card = await new DefaultAgentCardResolver({ fetchImpl: tls.fetch }).resolve(url)
  return { url, card, signature: await verify(card), verify, tls }
}

// Tokens from earlier calls come in the environment; each new one is reported for the plugin to keep.
function tokenCache() {
  const cached = JSON.parse(process.env.A2A_TOKEN_CACHE || '{}')
  return {
    get: key => cached[key],
    set: (key, value) => {
      cached[key] = value
      out({ type: 'token', key, value })
    },
  }
}

// gRPC as the card names it: host:port, or with a scheme (https:// for TLS), which grpc-js does not take.
const grpcTransport = (tls, cardUrl) => ({
  protocolName: 'GRPC',
  create: (target, card) =>
    new GrpcTransportFactory({
      grpcChannelCredentials: tls.grpc(/^https:/i.test(target) || cardUrl.startsWith('https:')),
    }).create(target.replace(/^https?:\/\//i, ''), card),
})

// A client for the agent, carrying the credentials its card asks for.
async function connect({ url, card, tls }, opts, { interactive = true } = {}) {
  const { transport } = opts
  const preferred = transport ? [TRANSPORTS[transport]] : undefined
  if (transport && !preferred) throw new Error(`unknown transport "${transport}" (jsonrpc|rest|grpc)`)
  const env = process.env
  const credentials = {
    apiKey: opts['api-key'] || env.A2A_API_KEY || undefined,
    token: opts.token || env.A2A_TOKEN || undefined,
    username: env.A2A_HTTP_USERNAME || undefined,
    password: env.A2A_HTTP_PASSWORD || undefined,
    clientId: env.A2A_OAUTH_CLIENT_ID || undefined,
    clientSecret: env.A2A_OAUTH_CLIENT_SECRET || undefined,
    scope: env.A2A_OAUTH_SCOPE || undefined,
    audience: env.A2A_OAUTH_AUDIENCE || undefined,
    redirectPort: Number(env.A2A_OAUTH_REDIRECT_PORT) || 0,
    clientCertificate: tls.clientCertificate,
  }
  const { headers, query } = await clientAuth(card, credentials, {
    fetch: tls.fetch,
    tokens: tokenCache(),
    onLogin: login => out({ type: 'login', ...login }),
    interactive,
  })
  const inQuery = Object.keys(query).length > 0
  if (inQuery && transport === 'grpc') throw new Error('the agent wants its API key in the URL, which gRPC has not')
  const fetchImpl = inQuery
    ? (input, init) => {
        const at = new URL(String(input))
        for (const [name, value] of Object.entries(query)) at.searchParams.set(name, value)
        return tls.fetch(at, init)
      }
    : tls.fetch
  const factory = new ClientFactory(
    ClientFactoryOptions.createFrom(ClientFactoryOptions.default, {
      transports: [
        new JsonRpcTransportFactory({ fetchImpl }),
        new RestTransportFactory({ fetchImpl }),
        ...(inQuery ? [] : [grpcTransport(tls, url)]),
      ],
      preferredTransports: preferred,
    }),
  )
  const client = await factory.createFromAgentCard(card)
  // The SDK treats the choice as a preference; a named transport the agent lacks is an error.
  const offered = card.supportedInterfaces.map(i => i.protocolBinding)
  if (preferred && !offered.includes(preferred[0])) {
    throw new Error(`agent does not offer ${transport}; it offers ${offered.join(', ')}`)
  }
  return { client, options: Object.keys(headers).length ? { serviceParameters: headers } : undefined }
}

function summarizeTask(task) {
  return {
    taskId: task.id,
    contextId: task.contextId,
    state: task.status ? stateName(task.status.state) : 'unknown',
    status: partsText(task.status?.message?.parts),
    artifacts: task.artifacts.map(a => ({ name: a.name, text: partsText(a.parts) })),
  }
}

async function send(found, text, opts) {
  const { client, options } = await connect(found, opts)
  const request = SendMessageRequest.fromJSON({
    message: {
      messageId: randomUUID(),
      role: 'ROLE_USER',
      parts: [{ text }],
      contextId: opts['context-id'],
      taskId: opts['task-id'],
    },
  })
  const result = { taskId: '', contextId: '', state: '', status: '', artifacts: [], messages: [] }
  const artifacts = new Map()

  for await (const ev of client.sendMessageStream(request, options)) {
    const p = ev.payload
    if (!p) continue
    if (p.$case === 'message') {
      result.contextId ||= p.value.contextId
      result.messages.push(partsText(p.value.parts))
    } else if (p.$case === 'task') {
      Object.assign(result, summarizeTask(p.value), { messages: result.messages })
      for (const a of p.value.artifacts) artifacts.set(a.artifactId, { name: a.name, text: partsText(a.parts) })
    } else if (p.$case === 'statusUpdate') {
      const u = p.value
      result.taskId = u.taskId
      result.contextId = u.contextId
      result.state = stateName(u.status.state)
      result.status = partsText(u.status?.message?.parts)
      out({ type: 'progress', state: result.state, text: result.status })
    } else if (p.$case === 'artifactUpdate') {
      const { artifact, append } = p.value
      const prev = artifacts.get(artifact.artifactId)
      const chunk = partsText(artifact.parts)
      artifacts.set(artifact.artifactId, {
        name: artifact.name || prev?.name || '',
        text: append && prev ? prev.text + chunk : chunk,
      })
      out({ type: 'progress', state: result.state, text: chunk.slice(-200) })
    }
  }
  if (artifacts.size) result.artifacts = [...artifacts.values()]
  out({ type: 'result', ...result })
}

async function client(cmd, positionals, opts) {
  const [url, arg] = positionals
  if (!url) throw new Error(`usage: a2a ${cmd} <url> ...`)
  if (cmd !== 'card' && !arg) throw new Error(`usage: a2a ${cmd} <url> <${cmd === 'send' ? 'text' : 'taskId'}>`)
  const found = await agent(url)
  if (cmd === 'card') {
    // The extended card, for a client that can sign in without asking a person; the public one otherwise.
    const session = found.card.capabilities?.extendedAgentCard
      ? await connect(found, opts, { interactive: false }).catch(() => undefined)
      : undefined
    if (!session)
      return out({ type: 'result', card: AgentCard.toJSON(found.card), signature: found.signature, extended: false })
    // The SDK's client fetches the extended card when the public one says there is one.
    const card = await session.client.getAgentCard(session.options)
    return out({ type: 'result', card: AgentCard.toJSON(card), signature: await found.verify(card), extended: true })
  }
  if (cmd === 'send') return send(found, arg, opts)
  const { client: c, options } = await connect(found, opts)
  const task =
    cmd === 'get'
      ? await c.getTask(GetTaskRequest.fromJSON({ id: arg }), options)
      : await c.cancelTask(CancelTaskRequest.fromJSON({ id: arg }), options)
  out({ type: 'result', ...summarizeTask(task) })
}

// ---------- server ----------

// The authenticated caller, as the SDK carries it to the executor, with the client its token names, if any.
class Caller {
  constructor(name, client) {
    this.name = name
    this.client = client
  }
  get isAuthenticated() {
    return this.name !== 'anonymous'
  }
  get userName() {
    return this.name
  }
}

// The media types a card says it takes, from a comma-separated list: type/subtype, type/*, or */*.
function inputModes(list) {
  const modes = list.split(',').map(m => m.trim().toLowerCase())
  for (const mode of modes) {
    if (!/^([\w.+-]+\/([\w.+-]+|\*)|\*\/\*)$/.test(mode))
      throw new Error(
        `--input-modes must be media types such as text/plain or image/*, separated by commas, not "${list}"`,
      )
  }
  return modes
}

// A part's media type as A2A reads it: text is text/plain and data is application/json unless the part names one, and
// a file that names none is application/octet-stream. Parameters such as charset are not part of it.
const partType = part =>
  (
    part.mediaType ||
    { text: 'text/plain', data: 'application/json' }[part.content?.$case] ||
    'application/octet-stream'
  )
    .split(';')[0]
    .trim()
    .toLowerCase()
// A message's parts, preceded by each task it refers to (`referenceTaskIds`): its request and its answer. The SDK
// loads only the caller's own tasks, so another caller's, or one that does not exist, is left out.
const textPart = value => ({ content: { $case: 'text', value } })
// A task's progress, from the steps of its turn the plugin reports. `summary` tells a caller what the agent does, in
// one line a second at most: the text it writes, cut short, and the tools it calls, by name alone (for Bash its
// program, for Read, Write and Edit the file's name), never their input. `full` sends each step whole, as data beside
// that line: thinking, input and output included, for callers trusted with all of it. `off` sends nothing.
const PROGRESS_MODES = ['summary', 'full', 'off']
// Plain JSON: a step is known by its kind, in the shape the README documents.
const STEP_TYPE = 'application/json'
// A URL's query and fragment can hold a secret, a presigned link's signature: they never reach a line.
const noQuery = text => text.replace(/\b(https?:\/\/[^\s?#]*)[?#][^\s]*/gi, '$1')
const cut = (text, most) => (text.length > most ? `${text.slice(0, most - 1)}…` : text)
const oneLine = text => text.replace(/\s+/g, ' ').trim()
// The program a shell command runs: its first word that is not a variable set for it, without its folder.
const program = command =>
  basename(
    command
      .trim()
      .split(/\s+/)
      .find(word => !/^\w+=/.test(word)) ?? '',
  ).slice(0, 40)
const fileName = path => basename(String(path)).slice(0, 100)
// One line of a step, safe for any caller: no tool's input beyond a program's or a file's name.
function stepLine(step) {
  const input = step.input ?? {}
  if (step.kind === 'thinking') return 'thinking…'
  if (step.kind === 'text') return cut(noQuery(oneLine(String(step.text ?? ''))), 200)
  if (step.kind === 'tool_result') return `${step.tool}: ${step.error ? 'failed' : 'done'}`
  if (step.tool === 'Bash' && typeof input.command === 'string') return `Bash: ${program(input.command)}`
  if (['Read', 'Write', 'Edit'].includes(step.tool) && typeof input.file_path === 'string')
    return `${step.tool} ${fileName(input.file_path)}`
  return String(step.tool)
}
// A step as the plugin reported it, checked, with only the fields its kind has.
function stepOf(value) {
  const kind = value?.kind
  const str = v => (typeof v === 'string' ? v : undefined)
  if (kind === 'thinking' || kind === 'text') return { kind, text: str(value.text) ?? '' }
  if (kind === 'tool_call' && str(value.tool)) return { kind, tool: value.tool, input: value.input ?? {} }
  if (kind === 'tool_result' && str(value.tool))
    return { kind, tool: value.tool, output: value.output ?? '', error: value.error === true }
  return undefined
}

// A referenced task's url part, as text without its query: it was downloaded then, and a presigned URL's query is a
// secret that may have expired.
const withoutQuery = part =>
  part.content?.$case === 'url' && URL.canParse(part.content.value)
    ? textPart(new URL(part.content.value).origin + new URL(part.content.value).pathname)
    : part
const withReferences = (tasks = [], parts) =>
  tasks.length === 0
    ? parts
    : [
        ...tasks.flatMap((task, i) => {
          const answer = task.artifacts?.find(a => a.name === 'answer')
          return [
            textPart(`${i ? '\n' : ''}Task ${task.id}, which this message refers to, asked:`),
            ...(task.history?.[0]?.parts ?? []).map(withoutQuery),
            ...(answer ? [textPart('Its answer:'), ...answer.parts] : [textPart('It has no answer.')]),
          ]
        }),
        textPart('\nThe message:'),
        ...parts,
      ]
const takes = (modes, type) =>
  modes.some(m => m === '*/*' || m === type || (m.endsWith('/*') && type.startsWith(m.slice(0, -1))))

// The extensions a card declares beyond the bridge's own, from a JSON file holding an array of A2A extension
// declarations ({uri, description?, required?, params?}), checked before the card is built and signed.
function cardExtensions(path) {
  const list = JSON.parse(readFileSync(path, 'utf8'))
  const wrong = why => new Error(`--card-extensions ${path}: ${why}`)
  if (!Array.isArray(list)) throw wrong('the file must hold an array of extensions')
  return list.map((e, i) => {
    const at = `extension ${i + 1}`
    if (!e || typeof e !== 'object' || Array.isArray(e)) throw wrong(`${at} must be an object`)
    for (const key of Object.keys(e)) {
      if (!['uri', 'description', 'required', 'params'].includes(key)) throw wrong(`${at} has an unknown key "${key}"`)
    }
    if (typeof e.uri !== 'string' || !URL.canParse(e.uri)) throw wrong(`${at}: uri must be an absolute URL`)
    if (e.description !== undefined && typeof e.description !== 'string') throw wrong(`${at}: description must be text`)
    if (e.required !== undefined && typeof e.required !== 'boolean')
      throw wrong(`${at}: required must be true or false`)
    if (e.params !== undefined && (!e.params || typeof e.params !== 'object' || Array.isArray(e.params))) {
      throw wrong(`${at}: params must be an object`)
    }
    return e
  })
}

async function serve(opts) {
  const host = opts.host
  // The address the card names, when callers reach the server by another than it listens on (a container's host).
  const publicHost = opts['public-host'] || host
  const port = Number(opts.port)
  const grpcPort = Number(opts['grpc-port'])
  if (Boolean(opts['tls-cert']) !== Boolean(opts['tls-key'])) throw new Error('--tls-cert and --tls-key go together')
  if (opts['tls-client-ca'] && !opts['tls-cert']) throw new Error('--tls-client-ca needs --tls-cert and --tls-key')
  const tls = opts['tls-cert'] && { cert: readFileSync(opts['tls-cert']), key: readFileSync(opts['tls-key']) }
  const clientCa = opts['tls-client-ca'] && readFileSync(opts['tls-client-ca'])
  const auth = await serverAuth({
    apiKey: opts['api-key'] || process.env.A2A_SERVE_API_KEY || undefined,
    issuer: opts['oidc-issuer'],
    audience: opts['oidc-audience'],
    scopes: (opts['required-scopes'] ?? '').split(/[\s,]+/).filter(Boolean),
    mtls: Boolean(clientCa),
  })
  const isLoopback = ['127.0.0.1', 'localhost', '::1'].includes(host)
  if (!isLoopback && !auth.isConfigured) {
    throw new Error(
      `refusing to listen on ${host} without --api-key, --oidc-issuer or --tls-client-ca: incoming tasks run Claude Code with your tools`,
    )
  }
  if (!opts.control) throw new Error('--control <unix socket path> is required')
  if (!['all', 'http', 'grpc'].includes(opts.transports)) {
    throw new Error(`--transports must be all, http or grpc, not "${opts.transports}"`)
  }
  // The HTTP port always serves the agent card: clients discover every transport through it.
  // Each task runs a Claude turn: these keep any caller, signed in or not, from flooding the session.
  const maxConcurrent = Number(opts['max-concurrent-tasks'])
  const callerTasks = perMinute(Number(opts['tasks-per-minute']))
  const authFailuresPerMinute = Number(opts['auth-failures-per-minute'])
  const running = new Set()
  // Why Claude cannot take a task now, as the plugin last reported, until it answers a turn or NOT_READY_MS pass.
  let unready
  const notReady = () => (unready && unready.until > Date.now() ? unready.reason : undefined)
  const wholeAboveZero = flag => {
    const n = Number(opts[flag])
    if (!Number.isInteger(n) || n < 1) throw new Error(`--${flag} must be a whole number above 0, not "${opts[flag]}"`)
    return n
  }
  // The largest request taken, on every transport: the SDK's HTTP handlers take 100 KB and grpc-js 4 MiB by default.
  const maxRequestMiB = wholeAboveZero('max-request-mib')
  const outboxLimits = {
    files: wholeAboveZero('outbox-max-files'),
    fileMiB: wholeAboveZero('outbox-max-file-mib'),
    totalMiB: wholeAboveZero('outbox-max-total-mib'),
  }
  const progressMode = opts['task-progress']
  if (!PROGRESS_MODES.includes(progressMode))
    throw new Error(`--task-progress must be summary, full or off, not "${progressMode}"`)
  // The hosts url parts are downloaded from, and outbox files uploaded to: exact host[:port] values, none by default.
  const urlHosts = urlHostList(opts['fetch-url-hosts'])
  // Downloads and uploads go to stderr at info level: the part or file, size, sha256 and time, never the URL.
  const transfers = { ...FETCH_DEFAULTS, hosts: urlHosts, log: entry => console.error(`a2a: ${JSON.stringify(entry)}`) }
  // One private folder (0700) per server start for each running task's outbox, and one for its inbox.
  const outboxes = mkdtempSync(join(tmpdir(), 'a2a-outbox-'))
  const inboxes = mkdtempSync(join(tmpdir(), 'a2a-inbox-'))
  const extensions = [
    // A gateway's token names the gateway, so the caller it relays for comes in a Secure Passport.
    ...(opts['oidc-issuer']
      ? [{ uri: SECURE_PASSPORT, required: false, params: { supportedStateKeys: ['onBehalfOf'] } }]
      : []),
    // Outbox files a caller gives presigned PUT URLs for are uploaded there, and answered as links.
    ...(urlHosts.length > 0
      ? [
          {
            uri: UPLOAD_EXTENSION,
            required: false,
            description: 'Uploads named outbox files to PUT URLs on listed hosts',
          },
        ]
      : []),
    ...(opts['card-extensions'] ? cardExtensions(opts['card-extensions']) : []),
  ]
  for (const [i, { uri }] of extensions.entries()) {
    if (extensions.findIndex(e => e.uri === uri) !== i) throw new Error(`the card extension ${uri} is declared twice`)
  }
  const modes = inputModes(opts['input-modes'])
  const withHttp = opts.transports !== 'grpc'
  const withGrpc = opts.transports !== 'http'

  const base = `${tls ? 'https' : 'http'}://${publicHost}:${port}`
  const endpoints = {
    card: `${base}/${AGENT_CARD_PATH}`,
    ...(withHttp && { jsonrpc: `${base}/a2a/jsonrpc`, rest: `${base}/a2a/rest` }),
    // gRPC is named by its scheme: https:// over TLS, and host:port alone in the clear, as gRPC reads it.
    ...(withGrpc && { grpc: `${tls ? 'https://' : ''}${publicHost}:${grpcPort}` }),
  }
  const card = AgentCard.fromJSON({
    name: opts.name,
    description: 'Claude Code exposed over A2A. Each task runs in the host Claude Code session.',
    version: VERSION,
    supportedInterfaces: [
      endpoints.jsonrpc && { url: endpoints.jsonrpc, protocolBinding: 'JSONRPC', protocolVersion: '1.0' },
      endpoints.rest && { url: endpoints.rest, protocolBinding: 'HTTP+JSON', protocolVersion: '1.0' },
      endpoints.grpc && { url: endpoints.grpc, protocolBinding: 'GRPC', protocolVersion: '1.0' },
    ].filter(Boolean),
    capabilities: {
      streaming: true,
      extendedAgentCard: auth.isConfigured,
      ...(extensions.length > 0 && { extensions }),
    },
    // What a caller may send; any other part is refused before Claude sees it.
    defaultInputModes: modes,
    defaultOutputModes: OUTPUT_MODES,
    skills: [
      {
        id: 'claude-code',
        name: 'Claude Code',
        description: 'Software engineering: read, write and run code in the host workspace.',
        tags: ['coding', 'claude'],
      },
    ],
    // Any one requirement passes: each scheme is one of its own, with mutual TLS in every one when it is on.
    securitySchemes: auth.securitySchemes,
    securityRequirements: auth.securityRequirements,
  })
  const signer =
    opts['card-signing-key'] && (await cardSigner(opts['card-signing-key'], `${base}/.well-known/jwks.json`))
  const publicCard = signer ? await signer.sign(card) : card
  // A signed-in caller also learns the limits it will meet.
  const limit = (n, what) => (n > 0 ? `${n} ${what}` : `no limit on ${what}`)
  const extendedCard = AgentCard.fromJSON({
    ...AgentCard.toJSON(card),
    description: `${card.description} Limits: ${limit(maxConcurrent, 'tasks at once')}, ${limit(Number(opts['tasks-per-minute']), 'tasks a minute per caller')}.`,
  })

  // taskId -> resolve({ ok, text }) for the plugin's answer
  const pending = new Map()
  // A status, with a text and any more parts in its message.
  const status = (taskId, contextId, state, text, more = []) =>
    AgentEvent.statusUpdate(
      TaskStatusUpdateEvent.fromJSON({
        taskId,
        contextId,
        status: {
          state,
          timestamp: new Date().toISOString(),
          message: text && {
            messageId: randomUUID(),
            role: 'ROLE_AGENT',
            parts: [{ text }, ...more],
            taskId,
            contextId,
          },
        },
      }),
    )

  // What a running task does with each step the plugin reports, by task id; gone once the task ends.
  const stepping = new Map()
  // A task's steps as working statuses, as progressMode says. In summary, a second's steps go as one line.
  const reporter = (taskId, contextId, bus) => {
    if (progressMode === 'full')
      return step =>
        bus.publish(
          status(taskId, contextId, 'TASK_STATE_WORKING', stepLine(step), [{ data: step, mediaType: STEP_TYPE }]),
        )
    let lines = []
    let last = 0
    let timer
    const flush = () => {
      timer = undefined
      last = Date.now()
      if (lines.length === 0) return
      bus.publish(status(taskId, contextId, 'TASK_STATE_WORKING', cut(lines.join(' · '), 300)))
      lines = []
    }
    const report = step => {
      if (step.kind !== 'text' && step.kind !== 'tool_call') return
      const line = stepLine(step)
      if (!line) return
      lines.push(line)
      timer ??= setTimeout(flush, Math.max(0, last + 1000 - Date.now()))
    }
    // At the task's end, what is still waiting goes at once, before the final state: no line after it.
    report.stop = () => {
      clearTimeout(timer)
      flush()
    }
    report.drop = () => clearTimeout(timer)
    return report
  }

  // The caller a gateway says it relays for, in a Secure Passport's onBehalfOf. It is the gateway's word, not proof:
  // taken only from the gateway the token names (the passport's clientId is the token's client), and only as a name,
  // since it goes into the prompt. A passport that is used is echoed in the response's A2A-Extensions.
  const relayedCaller = (message, user, context) => {
    const passport = message.metadata?.[SECURE_PASSPORT]
    if (!passport) return undefined
    const onBehalfOf = passport.state?.onBehalfOf
    if (
      !user?.client ||
      passport.clientId !== user.client ||
      typeof onBehalfOf?.sub !== 'string' ||
      !/^[\w.@:+-]{1,128}$/.test(onBehalfOf.sub)
    ) {
      console.error("a2a: ignoring a Secure Passport: not from the token's client, or onBehalfOf.sub is not a name")
      return undefined
    }
    context.addActivatedExtension(SECURE_PASSPORT)
    return `${onBehalfOf.sub} via ${user.client}${onBehalfOf.verified === false ? ' (unverified)' : ''}`
  }

  // The outbox uploads a message asks for: only when the card declares the extension and the message names it (in its
  // extensions, or the A2A-Extensions header), from its metadata under the extension's URI. Throws why they are refused.
  const uploadsAsked = (message, context) => {
    const asked = message.metadata?.[UPLOAD_EXTENSION]
    const named =
      message.extensions?.includes(UPLOAD_EXTENSION) || context?.requestedExtensions?.includes(UPLOAD_EXTENSION)
    if (urlHosts.length === 0 || !named || asked === undefined) return {}
    context?.addActivatedExtension(UPLOAD_EXTENSION)
    return uploadsFrom(asked, urlHosts)
  }

  const executor = {
    async execute(ctx, bus) {
      const { taskId, contextId, userMessage } = ctx
      const caller = ctx.context?.user?.userName ?? 'anonymous'
      // Limits stay on the authenticated caller; the relayed one is only how the task is named.
      const shown = relayedCaller(userMessage, ctx.context?.user, ctx.context) ?? caller
      if (!ctx.task) {
        const task = Task.fromJSON({ id: taskId, contextId, status: { state: 'TASK_STATE_SUBMITTED' } })
        task.history = [userMessage]
        bus.publish(AgentEvent.task(task))
      }
      // Refused before Claude runs it, so a refused task costs nothing.
      const refusal =
        maxConcurrent > 0 && running.size >= maxConcurrent
          ? `busy: ${running.size} tasks are running, the most this agent takes at once; try again later`
          : callerTasks.isFull(caller)
            ? 'rate limit: too many tasks from this caller in the last minute; try again later'
            : undefined
      if (refusal) {
        bus.publish(status(taskId, contextId, 'TASK_STATE_FAILED', refusal))
        bus.finished()
        return
      }
      callerTasks.add(caller)
      running.add(taskId)
      bus.publish(status(taskId, contextId, 'TASK_STATE_WORKING'))
      // A cancel resolves the answer, and stops a download or upload under way: the task ends CANCELED alone.
      const cancel = new AbortController()
      const answer = new Promise(resolve =>
        pending.set(taskId, result => {
          if (result.canceled) cancel.abort()
          resolve(result)
        }),
      )
      const moving = { ...transfers, signal: cancel.signal }
      // Named by the bridge, never by the task id a client may choose, so it cannot point outside the outboxes.
      const outbox = join(outboxes, randomUUID())
      mkdirSync(outbox, { mode: 0o700 })
      // The message's large parts go to the inbox as files, so they reach the task without entering the prompt.
      const inbox = join(inboxes, randomUUID())
      mkdirSync(inbox, { mode: 0o700 })
      // The uploads the message asks for, and its url parts downloaded: either failing fails the task before Claude.
      let uploads = {}
      let text
      try {
        uploads = uploadsAsked(userMessage, ctx.context)
        text = await writeInbox(inbox, withReferences(ctx.referenceTasks, userMessage.parts), moving)
      } catch (err) {
        if (!cancel.signal.aborted) bus.publish(status(taskId, contextId, 'TASK_STATE_FAILED', err.message))
      }
      // Cancelled or failed while its links came in: Claude never sees it.
      if (text === undefined || cancel.signal.aborted) {
        rmSync(inbox, { recursive: true, force: true })
        rmSync(outbox, { recursive: true, force: true })
        pending.delete(taskId)
        running.delete(taskId)
        bus.finished()
        return
      }
      if (progressMode !== 'off') stepping.set(taskId, reporter(taskId, contextId, bus))
      out({ type: 'task', taskId, contextId, caller: shown, text, outbox })
      let { ok, text: answerText, canceled } = await answer
      const reported = stepping.get(taskId)
      stepping.delete(taskId)
      // A cancelled task says no more after CANCELED.
      if (canceled) reported?.drop?.()
      else reported?.stop?.()
      rmSync(inbox, { recursive: true, force: true })
      let artifacts = []
      let refused = "the task's outbox was refused"
      try {
        if (ok && !canceled) {
          artifacts = readOutbox(outbox, outboxLimits, uploads)
          refused = "the task's outbox could not be uploaded"
          for (const artifact of artifacts) {
            if (!artifact.upload) continue
            artifact.parts = [await upload(artifact.upload, moving)]
            delete artifact.upload
          }
        }
      } catch (err) {
        ok = false
        answerText = `${refused}: ${err.message}`
      } finally {
        rmSync(outbox, { recursive: true, force: true })
        pending.delete(taskId)
        running.delete(taskId)
      }
      // A cancel during the uploads ends the task CANCELED, never COMPLETED after it.
      canceled ||= cancel.signal.aborted
      if (canceled) {
        // The cancel already ended the task.
      } else if (ok) {
        for (const artifact of artifacts) {
          bus.publish(
            AgentEvent.artifactUpdate(
              TaskArtifactUpdateEvent.fromJSON({
                taskId,
                contextId,
                artifact: { artifactId: randomUUID(), ...artifact },
                lastChunk: true,
              }),
            ),
          )
        }
        bus.publish(
          AgentEvent.artifactUpdate(
            TaskArtifactUpdateEvent.fromJSON({
              taskId,
              contextId,
              artifact: { artifactId: randomUUID(), name: 'answer', parts: [{ text: answerText }] },
              lastChunk: true,
            }),
          ),
        )
        bus.publish(status(taskId, contextId, 'TASK_STATE_COMPLETED'))
      } else {
        // A failure is no answer: its reason goes in the status alone.
        bus.publish(status(taskId, contextId, 'TASK_STATE_FAILED', answerText))
      }
      bus.finished()
    },
    async cancelTask(taskId, bus) {
      pending.get(taskId)?.({ canceled: true })
      out({ type: 'cancel', taskId })
      bus.publish(status(taskId, '', 'TASK_STATE_CANCELED'))
      bus.finished()
    },
  }

  const requestHandler = new DefaultRequestHandler(
    card,
    new InMemoryTaskStore(),
    executor,
    undefined,
    undefined,
    undefined,
    async ctx => (ctx.user?.isAuthenticated ? extendedCard : card),
    signer?.sign,
  )
  // Every transport sends a message through the request handler, so a part of a type the card does not name is
  // refused here, on all of them, before a task starts.
  const checkParts = message => {
    for (const part of message?.parts ?? []) {
      const type = partType(part)
      if (!takes(modes, type))
        throw new ContentTypeNotSupportedError(
          `a part of type ${type} is not one this agent takes: ${modes.join(', ')}`,
        )
    }
  }
  const sendMessage = requestHandler.sendMessage.bind(requestHandler)
  const sendMessageStream = requestHandler.sendMessageStream.bind(requestHandler)
  requestHandler.sendMessage = async (request, context) => {
    checkParts(request.message)
    return sendMessage(request, context)
  }
  requestHandler.sendMessageStream = async function* (request, context) {
    checkParts(request.message)
    yield* sendMessageStream(request, context)
  }

  const app = express()
  // The agent card stays public: it is how clients learn which credentials to send. The handler sends what the
  // provider returns as is, so it gets the card's wire JSON, not the SDK's in-memory form.
  // A refusal says what to send (WWW-Authenticate); a token without the scopes needed is forbidden, not unknown.
  const peerName = socket => (socket.authorized ? (socket.getPeerCertificate().subject?.CN ?? 'client') : undefined)
  // A refusal made before the SDK sees the request is an error in the binding's own form: application/a2a+json with a
  // status name over REST, a JSON-RPC error over JSON-RPC (A2A 1.0, 9.1 and 11.1).
  const refuse = (req, res, code, status, message, rpcCode = -32600) =>
    req.originalUrl.startsWith('/a2a/rest')
      ? res
          .status(code)
          .type('application/a2a+json')
          .send(JSON.stringify({ error: { code, status, message } }))
      : res.status(code).json({ jsonrpc: '2.0', id: null, error: { code: rpcCode, message } })
  const authenticated = (req, res, nextMw) =>
    auth.authenticate({ headers: req.headers, peer: peerName(req.socket) }).then(
      ({ caller, client, error }) => {
        if (!caller) {
          for (const challenge of auth.challenges(error)) res.append('WWW-Authenticate', challenge)
          return error === 'insufficient_scope'
            ? refuse(req, res, 403, 'PERMISSION_DENIED', 'forbidden: the token lacks a scope this agent requires')
            : refuse(req, res, 401, 'UNAUTHENTICATED', 'unauthorized')
        }
        req.caller = caller
        req.client = client
        nextMw()
      },
      err => nextMw(err),
    )
  const userBuilder = async req => new Caller(req.caller, req.client)
  // Refuses a client that keeps failing to authenticate, so a key cannot be guessed; successful calls do not count.
  const limited =
    authFailuresPerMinute > 0
      ? rateLimit({
          windowMs: 60_000,
          limit: authFailuresPerMinute,
          skipSuccessfulRequests: true,
          standardHeaders: 'draft-8',
          legacyHeaders: false,
          handler: (req, res) =>
            refuse(req, res, 429, 'RESOURCE_EXHAUSTED', 'too many failed attempts to sign in; try again in a minute'),
        })
      : (_req, _res, nextMw) => nextMw()
  app.use(`/${AGENT_CARD_PATH}`, agentCardHandler({ agentCardProvider: async () => AgentCard.toJSON(publicCard) }))
  if (signer) app.get('/.well-known/jwks.json', (_req, res) => res.json(signer.jwks))
  if (withHttp) {
    // Parsed here, after the credential check, up to maxRequestMiB; the SDK's own parser then leaves the body be.
    const body = express.json({ limit: `${maxRequestMiB}mb`, type: ['application/json', 'application/a2a+json'] })
    // While Claude cannot answer, a new task is refused with the reason (503), rather than started to fail.
    const available = (req, res, nextMw) => {
      const reason = notReady()
      const sends = req.originalUrl.startsWith('/a2a/rest')
        ? /\/message:(send|stream)$/.test(req.path)
        : ['SendMessage', 'SendStreamingMessage'].includes(req.body?.method)
      return reason && sends ? refuse(req, res, 503, 'UNAVAILABLE', `not ready: ${reason}`, -32603) : nextMw()
    }
    app.use('/a2a/jsonrpc', limited, authenticated, body, available, jsonRpcHandler({ requestHandler, userBuilder }))
    app.use('/a2a/rest', limited, authenticated, body, available, restHandler({ requestHandler, userBuilder }))
    // Every error that reaches here is a JSON error too, never Express's own page, which can carry a stack trace: the
    // body parser's refusals keep their status (413 over maxRequestMiB, 415 for an encoding it cannot read, 400 for
    // anything that is not JSON), and anything else is a 500 that says nothing more.
    app.use('/a2a', (err, req, res, _nextMw) => {
      if (err.type === 'entity.too.large')
        return refuse(req, res, 413, 'RESOURCE_EXHAUSTED', `the request is over ${maxRequestMiB} MiB`)
      if (err.expose && err.status >= 400 && err.status < 500)
        return refuse(
          req,
          res,
          err.status,
          'INVALID_ARGUMENT',
          err.status === 400 ? 'the request is not JSON' : err.message,
        )
      console.error(`a2a: ${err?.stack ?? err}`)
      return refuse(req, res, 500, 'INTERNAL', 'internal error')
    })
  }
  // With a client CA the TLS layer refuses any connection without a certificate it signed, on both ports.
  const httpServer = tls
    ? https
        .createServer({ ...tls, ...(clientCa && { ca: clientCa, requestCert: true, rejectUnauthorized: true }) }, app)
        .listen(port, host)
    : app.listen(port, host)
  const httpUp = new Promise(resolve => httpServer.once('listening', resolve))

  const grpcFailures = perMinute(authFailuresPerMinute)
  const grpcServer = new grpc.Server({ 'grpc.max_receive_message_length': maxRequestMiB * 1024 * 1024 })
  const grpcUser = async call => {
    const peer = call.getPeer().replace(/:\d+$/, '')
    if (grpcFailures.isFull(peer)) {
      throw Object.assign(new Error('too many failed attempts'), { code: grpc.status.RESOURCE_EXHAUSTED })
    }
    const header = name => call.metadata.get(name)[0]?.toString()
    const { caller, client, error } = await auth.authenticate({
      headers: { 'x-api-key': header('x-api-key'), authorization: header('authorization') },
      peer: call.getAuthContext?.()?.sslPeerCertificate?.subject?.CN,
    })
    if (!caller) {
      grpcFailures.add(peer)
      throw error === 'insufficient_scope'
        ? Object.assign(new Error('forbidden: the token lacks a scope this agent requires'), {
            code: grpc.status.PERMISSION_DENIED,
          })
        : Object.assign(new Error('unauthorized'), { code: grpc.status.UNAUTHENTICATED })
    }
    return new Caller(caller, client)
  }
  const service = grpcService({ requestHandler, userBuilder: grpcUser })
  // The same refusal over gRPC, as UNAVAILABLE, and after the credential check, as over HTTP: a caller that fails it
  // gets its own refusal, counted against the sign-in limit, and never learns why the agent is not ready.
  for (const method of ['sendMessage', 'sendStreamingMessage']) {
    const handle = service[method]
    service[method] = async (call, callback) => {
      // The reason as the call arrived: the agent may turn ready while the caller is checked.
      const reason = notReady()
      if (!reason) return handle(call, callback)
      const error = await grpcUser(call).then(
        () => ({ code: grpc.status.UNAVAILABLE, details: `not ready: ${reason}` }),
        err => ({ code: err.code ?? grpc.status.UNKNOWN, details: err.message }),
      )
      if (callback) return callback(error, null)
      call.emit('error', error)
      call.end()
    }
  }
  grpcServer.addService(A2AService, service)

  // The plugin answers tasks here: POST /reply {taskId, ok, text}
  rmSync(opts.control, { force: true })
  const control = http.createServer((req, res) => {
    let body = ''
    req.on('data', d => (body += d))
    req.on('end', () => {
      try {
        const report = JSON.parse(body)
        // The plugin says whether Claude answered its last turn: a plain line it can show, never an error's text.
        if (req.url === '/health') {
          if (report.ready === true) unready = undefined
          else if (typeof report.reason === 'string' && /^[^\r\n]{1,200}$/.test(report.reason))
            unready = { reason: report.reason, until: Date.now() + NOT_READY_MS }
          else return res.writeHead(400).end('ready must be true, or reason one line of at most 200 characters')
          return res.writeHead(204).end()
        }
        // A step of a running task's turn; one for a task that has ended is dropped.
        if (req.url === '/progress') {
          const step = stepOf(report.step)
          if (!step) return res.writeHead(400).end('step must be thinking, text, tool_call or tool_result')
          stepping.get(report.taskId)?.(step)
          return res.writeHead(204).end()
        }
        const { taskId, ok, text } = report
        const resolve = pending.get(taskId)
        if (!resolve) return res.writeHead(404).end('no such pending task')
        resolve({ ok: ok !== false, text: String(text ?? '') })
        res.writeHead(204).end()
      } catch (err) {
        res.writeHead(400).end(String(err))
      }
    })
  })
  control.listen(opts.control)

  const grpcUp =
    withGrpc &&
    new Promise((resolve, reject) =>
      grpcServer.bindAsync(
        `${host}:${grpcPort}`,
        tls
          ? grpc.ServerCredentials.createSsl(
              clientCa || null,
              [{ cert_chain: tls.cert, private_key: tls.key }],
              Boolean(clientCa),
            )
          : grpc.ServerCredentials.createInsecure(),
        err => (err ? reject(err) : resolve()),
      ),
    )
  Promise.all([httpUp, grpcUp]).then(
    () => out({ type: 'ready', ...endpoints }),
    err => {
      throw err
    },
  )

  const stop = () => {
    rmSync(outboxes, { recursive: true, force: true })
    rmSync(inboxes, { recursive: true, force: true })
    grpcServer.forceShutdown()
    httpServer.close()
    control.close()
    rmSync(opts.control, { force: true })
    process.exit(0)
  }
  process.on('SIGTERM', stop)
  process.on('SIGINT', stop)
}

// ---------- main ----------

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    transport: { type: 'string' },
    'context-id': { type: 'string' },
    'task-id': { type: 'string' },
    token: { type: 'string' },
    'api-key': { type: 'string' },
    'oidc-issuer': { type: 'string' },
    'oidc-audience': { type: 'string' },
    'required-scopes': { type: 'string' },
    'tls-cert': { type: 'string' },
    'tls-key': { type: 'string' },
    'tls-client-ca': { type: 'string' },
    'card-signing-key': { type: 'string' },
    'max-concurrent-tasks': { type: 'string', default: '4' },
    'tasks-per-minute': { type: 'string', default: '30' },
    'auth-failures-per-minute': { type: 'string', default: '20' },
    'max-request-mib': { type: 'string', default: '16' },
    'outbox-max-files': { type: 'string', default: String(OUTBOX_LIMITS.files) },
    'outbox-max-file-mib': { type: 'string', default: String(OUTBOX_LIMITS.fileMiB) },
    'outbox-max-total-mib': { type: 'string', default: String(OUTBOX_LIMITS.totalMiB) },
    host: { type: 'string', default: '127.0.0.1' },
    'public-host': { type: 'string' },
    'card-extensions': { type: 'string' },
    'fetch-url-hosts': { type: 'string' },
    'task-progress': { type: 'string', default: 'summary' },
    'input-modes': { type: 'string', default: 'text/plain,application/json' },
    port: { type: 'string', default: '41241' },
    'grpc-port': { type: 'string', default: '41242' },
    transports: { type: 'string', default: 'all' },
    name: { type: 'string', default: 'Claude Code' },
    control: { type: 'string' },
  },
})
const [cmd, ...rest] = positionals

// Listen failures (port in use, bad socket path) arrive as async errors.
process.on('uncaughtException', err => {
  out({ type: 'error', error: err?.message ?? String(err) })
  process.exit(1)
})

try {
  if (cmd === 'serve') await serve(values)
  else if (['card', 'send', 'get', 'cancel'].includes(cmd)) await client(cmd, rest, values)
  else throw new Error('usage: a2a card|send|get|cancel|serve ...')
} catch (err) {
  out({ type: 'error', error: err?.message ?? String(err) })
  process.exitCode = 1
}
