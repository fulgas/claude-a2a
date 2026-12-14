// End-to-end tests of the shipped bridge (dist/a2a.mjs): a real server, real clients,
// and this file playing the plugin's part of answering tasks over the control socket.
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { generateKeyPairSync, randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, test } from 'node:test'
import { promisify } from 'node:util'

import { SendMessageRequest, taskStateToJSON } from '@a2a-js/sdk'
import { ClientFactory, ClientFactoryOptions, DefaultAgentCardResolver } from '@a2a-js/sdk/client'
import { GrpcTransportFactory } from '@a2a-js/sdk/client/grpc'
import * as grpc from '@grpc/grpc-js'
import { flattenedVerify, importJWK } from 'jose'

import { authServer, certificates, freePort } from './test-support.mjs'

const BRIDGE = new URL('../dist/a2a.mjs', import.meta.url).pathname
const run = promisify(execFile)

// Runs a client command with no credentials from the environment but `env`; returns its last NDJSON line, or
// every line with `linesWith`.
const NO_CREDENTIALS = Object.fromEntries(
  [
    'A2A_TOKEN',
    'A2A_API_KEY',
    'A2A_OAUTH_CLIENT_ID',
    'A2A_OAUTH_CLIENT_SECRET',
    'A2A_TLS_CA',
    'A2A_TLS_CERT',
    'A2A_TLS_KEY',
    'A2A_CARD_JWKS',
    'A2A_REQUIRE_SIGNED_CARDS',
    'A2A_TOKEN_CACHE',
  ].map(name => [name, '']),
)
async function linesWith(env, ...args) {
  const options = { env: { ...process.env, ...NO_CREDENTIALS, ...env } }
  const { stdout } = await run('node', [BRIDGE, ...args], options).catch(e => e)
  return stdout
    .trim()
    .split('\n')
    .map(line => JSON.parse(line))
}
const clientWith = async (env, ...args) => (await linesWith(env, ...args)).at(-1)
const client = (...args) => clientWith({}, ...args)

// Starts `serve` and answers every task with "echo: <text>", as the plugin would; a leading
// `{ replyAfterMs }` holds each answer back, to keep tasks running, `{ ok: false }` fails each one, and `{ files }`
// leaves those files in each task's outbox before answering. `{ steps }` reports each step of the task's turn on the
// control socket before the answer, as the plugin does; a `{ wait }` among them pauses that long.
async function serve(...args) {
  const options = typeof args[0] === 'object' ? args.shift() : {}
  // A free port can be taken by another test between freePort() and the bridge binding it: then try fresh ones.
  for (let attempt = 1; ; attempt++) {
    try {
      return await serveOn(await freePort(), await freePort(), options, args)
    } catch (err) {
      if (attempt === 5 || !/EADDRINUSE/.test(err.message)) throw err
    }
  }
}

async function serveOn(port, grpcPort, { replyAfterMs = 0, ok = true, files = {}, steps = [] }, args) {
  const control = `/tmp/a2a-test-${randomUUID().slice(0, 8)}.sock`
  const child = spawn('node', [BRIDGE, 'serve', '--control', control, '--port', port, '--grpc-port', grpcPort, ...args])
  after(() => child.kill())

  let buffered = ''
  const callers = []
  const outboxes = []
  // Each task's prompt text, and the inbox files it names, read while the task runs.
  const tasks = []
  const ready = new Promise((resolve, reject) => {
    child.stdout.on('data', chunk => {
      buffered += chunk
      for (let at = buffered.indexOf('\n'); at >= 0; at = buffered.indexOf('\n')) {
        const msg = JSON.parse(buffered.slice(0, at))
        buffered = buffered.slice(at + 1)
        if (msg.type === 'ready') resolve(msg)
        if (msg.type === 'error') reject(new Error(msg.error))
        if (msg.type === 'task') {
          callers.push(msg.caller)
          outboxes.push(msg.outbox)
          const named = [...msg.text.matchAll(/ in (\/\S+)\]/g)].map(([, path]) => path)
          tasks.push({
            taskId: msg.taskId,
            text: msg.text,
            files: named.map(path => ({ path, content: readFileSync(path, 'utf8') })),
          })
          for (const [name, content] of Object.entries(files)) writeFileSync(join(msg.outbox, name), content)
          const post = (path, body) =>
            new Promise(resolve =>
              http
                .request({ socketPath: control, path, method: 'POST' }, res => res.resume().on('end', resolve))
                .end(JSON.stringify(body)),
            )
          const stepped = (async () => {
            for (const step of steps) {
              if (step.wait) await new Promise(resolve => setTimeout(resolve, step.wait))
              else await post('/progress', { taskId: msg.taskId, step })
            }
          })()
          stepped.then(() =>
            setTimeout(
              () =>
                http
                  .request({ socketPath: control, path: '/reply', method: 'POST' }, res => res.resume())
                  .end(
                    JSON.stringify({
                      taskId: msg.taskId,
                      ok,
                      text: ok ? `echo: ${msg.text.slice(0, 1000)}` : 'the turn failed',
                    }),
                  ),
              replyAfterMs,
            ),
          )
        }
      }
    })
  })
  const up = await ready
  return { url: new URL(up.card).origin, ready: up, control, callers, outboxes, tasks }
}

describe('transports all', async () => {
  const { url, ready } = await serve()

  test('ready names every endpoint', () => {
    assert.ok(ready.jsonrpc && ready.rest && ready.grpc)
  })

  for (const transport of ['jsonrpc', 'rest', 'grpc']) {
    test(`send over ${transport} completes with the answer as an artifact`, async () => {
      const r = await client('send', url, `hi ${transport}`, '--transport', transport)
      assert.equal(r.type, 'result')
      assert.equal(r.state, 'completed')
      assert.deepEqual(r.artifacts, [{ name: 'answer', text: `echo: hi ${transport}` }])
    })
  }

  test('get returns a finished task over gRPC', async () => {
    const sent = await client('send', url, 'remember me')
    const got = await client('get', url, sent.taskId, '--transport', 'grpc')
    assert.equal(got.state, 'completed')
    assert.equal(got.artifacts[0].text, 'echo: remember me')
  })
})

describe('transports http', async () => {
  const { url, ready } = await serve('--transports', 'http')

  test('the card lists no gRPC interface', async () => {
    assert.equal(ready.grpc, undefined)
    const { card } = await client('card', url)
    assert.deepEqual(
      card.supportedInterfaces.map(i => i.protocolBinding),
      ['JSONRPC', 'HTTP+JSON'],
    )
  })

  test('gRPC is refused, JSON-RPC works', async () => {
    assert.equal((await client('send', url, 'x', '--transport', 'grpc')).type, 'error')
    assert.equal((await client('send', url, 'x', '--transport', 'jsonrpc')).state, 'completed')
  })
})

describe('public host', async () => {
  // Listening on every address, as for a caller in a container, while the card names the one it reaches.
  const { url, ready } = await serve('--host', '0.0.0.0', '--public-host', 'localhost', '--api-key', 'k3y')

  test('the card names the public host, and a caller reaches every transport through it', async () => {
    assert.equal(new URL(ready.jsonrpc).hostname, 'localhost')
    assert.match(ready.grpc, /^localhost:\d+$/)
    for (const transport of ['jsonrpc', 'rest', 'grpc']) {
      const r = await clientWith({ A2A_API_KEY: 'k3y' }, 'send', url, 'x', '--transport', transport)
      assert.equal(r.state, 'completed', `${transport}: ${r.error}`)
    }
  })
})

describe('transports grpc', async () => {
  const { url, ready } = await serve('--transports', 'grpc')

  test('the HTTP port serves only the card, which lists gRPC alone', async () => {
    assert.equal(ready.jsonrpc, undefined)
    const { card } = await client('card', url)
    assert.deepEqual(
      card.supportedInterfaces.map(i => i.protocolBinding),
      ['GRPC'],
    )
    const res = await fetch(`${url}/a2a/jsonrpc`, { method: 'POST', body: '{}' })
    assert.equal(res.status, 404)
  })

  test('send over gRPC completes', async () => {
    assert.equal((await client('send', url, 'x', '--transport', 'grpc')).state, 'completed')
  })
})

describe('api key', async () => {
  const { url, callers } = await serve('--api-key', 'k3y')

  test('the card asks for it in the X-API-Key header', async () => {
    const { card } = await client('card', url)
    assert.deepEqual(card.securitySchemes, {
      apiKey: { apiKeySecurityScheme: { location: 'header', name: 'X-API-Key' } },
    })
  })

  for (const transport of ['jsonrpc', 'rest', 'grpc']) {
    test(`${transport} refuses a call without the key or with a wrong one, and takes the right one`, async () => {
      assert.match((await client('send', url, 'x', '--transport', transport)).error, /none of them is configured/)
      assert.match(
        (await client('send', url, 'x', '--transport', transport, '--api-key', 'nope')).error,
        /401|unauthorized/i,
      )
      const r = await clientWith({ A2A_API_KEY: 'k3y' }, 'send', url, 'x', '--transport', transport)
      assert.equal(r.state, 'completed')
      assert.equal(callers.at(-1), 'api-key')
    })
  }

  for (const transport of ['jsonrpc', 'grpc']) {
    test(`${transport} refuses a client that keeps guessing, even with the right key`, async () => {
      const guessed = await serve('--api-key', 'k3y')
      const guesses = Array.from({ length: 20 }, (_, i) =>
        client('send', guessed.url, 'x', '--transport', transport, '--api-key', `guess-${i}`),
      )
      await Promise.all(guesses)
      const r = await client('send', guessed.url, 'x', '--transport', transport, '--api-key', 'k3y')
      assert.match(r.error, /429 Too Many Requests|too many failed attempts/)
    })
  }

  test('a non-loopback host with no API key and no OIDC issuer is refused', async () => {
    const r = await client('serve', '--control', '/tmp/a2a-unused.sock', '--host', '0.0.0.0')
    assert.match(r.error, /refusing to listen/)
  })
})

describe('oidc', async () => {
  const provider = await authServer()
  const { url, callers } = await serve('--oidc-issuer', provider.issuer, '--oidc-audience', 'a2a-test')

  test('the card names the OIDC discovery document', async () => {
    const { card } = await client('card', url)
    assert.equal(
      card.securitySchemes.oidc.openIdConnectSecurityScheme.openIdConnectUrl,
      `${provider.issuer}/.well-known/openid-configuration`,
    )
  })

  for (const transport of ['jsonrpc', 'rest', 'grpc']) {
    test(`${transport} takes a valid JWT and names its subject as the caller`, async () => {
      assert.match((await client('send', url, 'x', '--transport', transport)).error, /none of them is configured/)
      const r = await client('send', url, 'x', '--transport', transport, '--token', await provider.sign())
      assert.equal(r.state, 'completed')
      assert.equal(callers.at(-1), 'oidc:agent-x')
    })
  }

  test('a token without a subject names its client, and a delegated one the party it acts for', async () => {
    const named = async claims => {
      await client('send', url, 'x', '--token', await provider.sign({ claims }))
      return callers.at(-1)
    }
    // Rauthy's client credentials: no sub, the client in azp. RFC 9068: client_id.
    assert.equal(await named({ azp: 'alva' }), 'oidc:alva')
    assert.equal(await named({ client_id: 'alva' }), 'oidc:alva')
    // RFC 8693 token exchange: sub is who the call is for, act.sub who makes it.
    assert.equal(await named({ sub: 'sample', azp: 'alva', act: { sub: 'alva' } }), 'oidc:sample via alva')
    assert.equal(await named({}), 'oidc')
  })

  test('a JWT for another audience, an expired one, one from another issuer and an HMAC one are refused', async () => {
    const expired = Math.floor(Date.now() / 1000) - 3600
    const hmac = new TextEncoder().encode('a-shared-secret-of-at-least-32-bytes!')
    for (const token of [
      await provider.sign({ aud: 'someone-else' }),
      await provider.sign({ exp: expired }),
      await provider.sign({ iss: 'https://evil.test' }),
      await provider.sign({ key: hmac, alg: 'HS256' }),
    ]) {
      assert.match((await client('send', url, 'x', '--token', token)).error, /401|unauthorized/i)
    }
  })

  test('the client fetches a token with the client-credentials grant', async () => {
    const ok = await clientWith({ A2A_OAUTH_CLIENT_ID: 'client', A2A_OAUTH_CLIENT_SECRET: 'secret' }, 'send', url, 'x')
    assert.equal(ok.state, 'completed')
    const bad = await clientWith({ A2A_OAUTH_CLIENT_ID: 'client', A2A_OAUTH_CLIENT_SECRET: 'wrong' }, 'send', url, 'x')
    assert.match(bad.error, /token endpoint .*401 invalid_client/)
  })

  test('an issuer without an audience is refused at startup', async () => {
    const r = await client('serve', '--control', '/tmp/a2a-unused.sock', '--oidc-issuer', provider.issuer)
    assert.match(r.error, /needs --oidc-audience/)
  })
})

describe('api key and oidc together', async () => {
  const provider = await authServer()
  const { url } = await serve('--api-key', 'k3y', '--oidc-issuer', provider.issuer, '--oidc-audience', 'a2a-test')

  test('either credential passes', async () => {
    assert.equal((await client('send', url, 'x', '--api-key', 'k3y')).state, 'completed')
    assert.equal((await client('send', url, 'x', '--token', await provider.sign())).state, 'completed')
    assert.match((await client('send', url, 'x')).error, /asks for apiKey .*, or oidc/)
  })
})

describe('task limits', async () => {
  test('a caller over its tasks a minute gets a failed task, before any subagent starts', async () => {
    const { url, callers } = await serve('--tasks-per-minute', '2')
    for (const n of [1, 2]) assert.equal((await client('send', url, `task ${n}`)).state, 'completed')
    const over = await client('send', url, 'task 3')
    assert.equal(over.state, 'failed')
    assert.match(over.status, /rate limit/)
    assert.equal(callers.length, 2)
  })

  test('a task over the concurrent limit fails as busy while the others run', async () => {
    const { url } = await serve({ replyAfterMs: 1500 }, '--max-concurrent-tasks', '1')
    const [a, b] = await Promise.all([client('send', url, 'first'), client('send', url, 'second')])
    const states = [a.state, b.state].sort()
    assert.deepEqual(states, ['completed', 'failed'])
    assert.match([a, b].find(r => r.state === 'failed').status, /busy/)
  })

  test('the failed sign-in limit is configurable', async () => {
    const { url } = await serve('--api-key', 'k3y', '--auth-failures-per-minute', '3')
    for (const n of [1, 2, 3]) await client('send', url, 'x', '--api-key', `guess-${n}`)
    assert.match((await client('send', url, 'x', '--api-key', 'k3y')).error, /too many failed attempts/)
  })
})

describe('challenges', async () => {
  const provider = await authServer()
  const { url } = await serve('--api-key', 'k3y', '--oidc-issuer', provider.issuer, '--oidc-audience', 'a2a-test')

  test('a refusal says what to send in WWW-Authenticate, and why a token failed', async () => {
    const call = headers =>
      fetch(`${url}/a2a/jsonrpc`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: '{}',
      })
    const missing = await call({})
    assert.equal(missing.status, 401)
    assert.equal(
      missing.headers.get('www-authenticate'),
      'Bearer realm="a2a", APIKey realm="a2a", in="header", name="X-API-Key"',
    )
    const bad = await call({ authorization: 'Bearer not-a-jwt' })
    assert.match(bad.headers.get('www-authenticate'), /^Bearer realm="a2a", error="invalid_token"/)
  })

  test('a refusal is a JSON error: application/a2a+json over REST, a JSON-RPC error over JSON-RPC', async () => {
    const rest = await fetch(`${url}/a2a/rest/message:send`, {
      method: 'POST',
      headers: { 'content-type': 'application/a2a+json' },
      body: '{}',
    })
    assert.equal(rest.status, 401)
    assert.equal(rest.headers.get('content-type'), 'application/a2a+json; charset=utf-8')
    assert.deepEqual(await rest.json(), { error: { code: 401, status: 'UNAUTHENTICATED', message: 'unauthorized' } })
    const rpc = await fetch(`${url}/a2a/jsonrpc`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    })
    assert.equal(rpc.headers.get('content-type'), 'application/json; charset=utf-8')
    assert.deepEqual(await rpc.json(), { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'unauthorized' } })
  })
})

// The JSON-RPC error a SendMessage with `parts` gets, or undefined when it is taken.
const sendParts = async (url, parts) => {
  const res = await fetch(`${url}/a2a/jsonrpc`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'a2a-version': '1.0' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'SendMessage',
      params: { message: { messageId: randomUUID(), role: 'ROLE_USER', parts } },
    }),
  })
  return (await res.json()).error
}
const filePart = (mediaType, filename = 'f') => ({ raw: Buffer.from('x').toString('base64'), filename, mediaType })

describe('input modes', async () => {
  const { url } = await serve()

  test('the card takes text and JSON by default', async () => {
    const card = await (await fetch(`${url}/.well-known/agent-card.json`)).json()
    assert.deepEqual(card.defaultInputModes, ['text/plain', 'application/json'])
  })

  test('text and data are taken, and a file is refused with ContentTypeNotSupportedError', async () => {
    assert.equal(await sendParts(url, [{ text: 'hi' }, { data: { a: 1 } }]), undefined)
    const refused = await sendParts(url, [{ text: 'hi' }, filePart('application/zip')])
    assert.equal(refused.code, -32005)
    assert.match(refused.message, /application\/zip/)
    assert.equal((await sendParts(url, [{ raw: 'eA==' }])).code, -32005)
  })
})

describe('a body the server cannot read', async () => {
  const { url } = await serve()

  test("is a JSON error in the binding's form, with no stack trace", async () => {
    for (const [path, type] of [
      ['a2a/rest/message:send', 'application/a2a+json; charset=utf-8'],
      ['a2a/jsonrpc', 'application/json; charset=utf-8'],
    ]) {
      const res = await fetch(`${url}/${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-encoding': 'x-unknown' },
        body: '{}',
      })
      assert.equal(res.status, 415, path)
      assert.equal(res.headers.get('content-type'), type, path)
      const text = await res.text()
      assert.doesNotMatch(text, /node_modules|at \w+ \(/, path)
      assert.ok(JSON.parse(text).error, path)
    }
  })
})

describe('health', async () => {
  const { url, control } = await serve()
  // What the plugin tells the bridge after a turn: whether Claude answered.
  const report = body =>
    new Promise(resolve =>
      http
        .request({ socketPath: control, path: '/health', method: 'POST' }, res => {
          res.resume()
          resolve(res.statusCode)
        })
        .end(JSON.stringify(body)),
    )
  const probe = async path => {
    const res = await fetch(`${url}${path}`)
    return { status: res.status, body: await res.json().catch(() => undefined) }
  }
  const send = (path, body) =>
    fetch(`${url}/${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'a2a-version': '1.0' },
      body: JSON.stringify(body),
    })
  const message = () => ({ messageId: randomUUID(), role: 'ROLE_USER', parts: [{ text: 'hi' }] })
  const reason = "Claude's last turn ended without an answer (api-error)"

  test('there are no health probes, on the card or as paths', async () => {
    assert.equal((await probe('/livez')).status, 404)
    assert.equal((await probe('/readyz')).status, 404)
    const card = await (await fetch(`${url}/.well-known/agent-card.json`)).json()
    assert.equal(card.capabilities.extensions, undefined)
  })

  test('once the plugin reports Claude cannot answer, every transport refuses a task with the reason', async () => {
    assert.equal(await report({ ready: false, reason }), 204)

    const rest = await send('a2a/rest/message:send', { message: message() })
    assert.equal(rest.status, 503)
    assert.equal(rest.headers.get('content-type'), 'application/a2a+json; charset=utf-8')
    const { error } = await rest.json()
    assert.equal(error.status, 'UNAVAILABLE')
    assert.match(error.message, /not ready: Claude's last turn ended without an answer/)

    const rpc = await send('a2a/jsonrpc', {
      jsonrpc: '2.0',
      id: 1,
      method: 'SendMessage',
      params: { message: message() },
    })
    assert.equal(rpc.status, 503)
    assert.equal((await rpc.json()).error.code, -32603)

    const factory = new ClientFactory(
      ClientFactoryOptions.createFrom(ClientFactoryOptions.default, {
        transports: [new GrpcTransportFactory({ grpcChannelCredentials: grpc.credentials.createInsecure() })],
        preferredTransports: ['GRPC'],
      }),
    )
    const c = await factory.createFromAgentCard(await new DefaultAgentCardResolver().resolve(url))
    await assert.rejects(c.sendMessage(SendMessageRequest.fromJSON({ message: message() })), /UNAVAILABLE|not ready/)

    assert.equal(await report({ ready: true }), 204)
    assert.equal((await client('send', url, 'back')).state, 'completed')
  })

  test('a reason that is not one plain line is refused', async () => {
    assert.equal(await report({ ready: false, reason: 'line\nbreak' }), 400)
    assert.equal(await report({ ready: false }), 400)
  })
})

describe('not ready, with an API key', async () => {
  const { url, control } = await serve('--api-key', 'k3y')

  test('a caller is authenticated before it learns the agent is not ready, on every transport', async () => {
    await new Promise(resolve =>
      http
        .request({ socketPath: control, path: '/health', method: 'POST' }, res => resolve(res.resume()))
        .end(JSON.stringify({ ready: false, reason: "Claude's last turn ended without an answer (api-error)" })),
    )
    for (const transport of ['jsonrpc', 'rest', 'grpc']) {
      const anonymous = (await client('send', url, 'x', '--transport', transport)).error
      assert.doesNotMatch(anonymous, /not ready/, transport)
      const wrong = (await client('send', url, 'x', '--transport', transport, '--api-key', 'nope')).error
      assert.match(wrong, /401|unauthorized|UNAUTHENTICATED/i, transport)
      assert.doesNotMatch(wrong, /not ready/, transport)
      const signedIn = (await client('send', url, 'x', '--transport', transport, '--api-key', 'k3y')).error
      assert.match(signedIn, /not ready: Claude's last turn ended without an answer/, transport)
    }
  })
})

describe('input modes from the option', async () => {
  const { url } = await serve('--input-modes', 'text/plain, image/*,Application/PDF')

  test('are what the card says, and what is taken', async () => {
    const card = await (await fetch(`${url}/.well-known/agent-card.json`)).json()
    assert.deepEqual(card.defaultInputModes, ['text/plain', 'image/*', 'application/pdf'])
    assert.equal(await sendParts(url, [filePart('image/png'), filePart('application/pdf; x=1')]), undefined)
    assert.equal((await sendParts(url, [{ data: { a: 1 } }])).code, -32005)
  })

  test('are refused unless each is a media type', async () => {
    for (const bad of ['', 'text', 'text/plain,,', '*/plain'])
      assert.match(
        (await client('serve', '--control', '/tmp/a2a-unused.sock', '--input-modes', bad)).error,
        /--input-modes/,
      )
  })
})

describe('input modes over gRPC', async () => {
  const { url } = await serve()

  test('refuse a file too', async () => {
    const factory = new ClientFactory(
      ClientFactoryOptions.createFrom(ClientFactoryOptions.default, {
        transports: [new GrpcTransportFactory({ grpcChannelCredentials: grpc.credentials.createInsecure() })],
        preferredTransports: ['GRPC'],
      }),
    )
    const c = await factory.createFromAgentCard(await new DefaultAgentCardResolver().resolve(url))
    const message = { messageId: randomUUID(), role: 'ROLE_USER', parts: [filePart('application/zip')] }
    await assert.rejects(c.sendMessage(SendMessageRequest.fromJSON({ message })), /application\/zip|INVALID_ARGUMENT/)
  })
})

describe('OAuth 2.0 issuer without OpenID Connect', async () => {
  const provider = await authServer({ oidc: false })
  const { url, callers } = await serve('--oidc-issuer', provider.issuer, '--oidc-audience', 'a2a-test')

  test('the card names one OAuth 2.0 scheme per grant, with the metadata URL (RFC 8414)', async () => {
    const { card } = await client('card', url)
    const metadataUrl = `${provider.issuer}/.well-known/oauth-authorization-server`
    assert.deepEqual(Object.keys(card.securitySchemes), ['oauth2', 'oauth2-device', 'oauth2-code'])
    assert.equal(card.securitySchemes.oauth2.oauth2SecurityScheme.oauth2MetadataUrl, metadataUrl)
    assert.equal(
      card.securitySchemes.oauth2.oauth2SecurityScheme.flows.clientCredentials.tokenUrl,
      `${provider.issuer}/token`,
    )
    assert.ok(card.securitySchemes['oauth2-code'].oauth2SecurityScheme.flows.authorizationCode.pkceRequired)
  })

  for (const transport of ['jsonrpc', 'rest', 'grpc']) {
    test(`${transport}: the client signs in with client credentials`, async () => {
      const r = await clientWith(
        { A2A_OAUTH_CLIENT_ID: 'client', A2A_OAUTH_CLIENT_SECRET: 'secret' },
        'send',
        url,
        'x',
        '--transport',
        transport,
      )
      assert.equal(r.state, 'completed')
      assert.equal(callers.at(-1), 'oidc:agent-x')
    })
  }
})

describe('required scopes', async () => {
  const provider = await authServer()
  const { url } = await serve(
    ...['--oidc-issuer', provider.issuer, '--oidc-audience', 'a2a-test', '--required-scopes', 'a2a.tasks'],
  )

  test('the card lists them, a token without them is refused, and the client asks for them', async () => {
    const { card } = await client('card', url)
    assert.deepEqual(card.securityRequirements, [{ schemes: { oidc: { list: ['a2a.tasks'] } } }])
    const r = await client('send', url, 'x', '--token', await provider.sign())
    assert.match(r.error, /403|forbidden/i)
    const signedIn = await clientWith(
      { A2A_OAUTH_CLIENT_ID: 'client', A2A_OAUTH_CLIENT_SECRET: 'secret' },
      'send',
      url,
      'x',
    )
    assert.equal(signedIn.state, 'completed')
  })

  test('scopes without an issuer are refused at startup', async () => {
    const r = await client('serve', '--control', '/tmp/a2a-unused.sock', '--required-scopes', 'a2a.tasks')
    assert.match(r.error, /needs --oidc-issuer/)
  })
})

describe('tokens are kept between calls', async () => {
  const provider = await authServer()
  const { url } = await serve('--oidc-issuer', provider.issuer, '--oidc-audience', 'a2a-test')

  test('a call reports the token it got, and the next call given it asks for none', async () => {
    const env = { A2A_OAUTH_CLIENT_ID: 'client', A2A_OAUTH_CLIENT_SECRET: 'secret' }
    const first = await linesWith(env, 'send', url, 'x')
    const tokens = first.filter(line => line.type === 'token')
    assert.equal(tokens.length, 1)
    const grants = provider.grants.length
    const cache = JSON.stringify(Object.fromEntries(tokens.map(t => [t.key, t.value])))
    const second = await linesWith({ ...env, A2A_TOKEN_CACHE: cache }, 'send', url, 'x')
    assert.equal(second.at(-1).state, 'completed')
    assert.equal(provider.grants.length, grants)
    assert.deepEqual(
      second.filter(line => line.type === 'token'),
      [],
    )
  })
})

describe('TLS and mutual TLS', async () => {
  const certs = certificates()
  // On localhost, not 127.0.0.1: gRPC sends the host as the TLS server name, which Node refuses to be an address.
  const tls = ['--host', 'localhost', '--tls-cert', certs.serverCert, '--tls-key', certs.serverKey]
  const trusting = { A2A_TLS_CA: certs.ca }
  const withCertificate = { ...trusting, A2A_TLS_CERT: certs.clientCert, A2A_TLS_KEY: certs.clientKey }

  test('the server serves HTTPS and gRPC over TLS; the card names https endpoints', async () => {
    const { url, ready } = await serve(...tls)
    assert.match(ready.jsonrpc, /^https:/)
    // gRPC over TLS is named with https://, for clients that choose TLS by the scheme.
    const { card } = await clientWith(trusting, 'card', url)
    const grpcUrl = card.supportedInterfaces.find(i => i.protocolBinding === 'GRPC').url
    assert.match(grpcUrl, /^https:\/\/localhost:\d+$/)
    for (const transport of ['jsonrpc', 'rest', 'grpc']) {
      const r = await clientWith(trusting, 'send', url, 'x', '--transport', transport)
      assert.equal(r.state, 'completed', `${transport}: ${r.error}`)
    }
    assert.equal((await client('card', url)).type, 'error', 'a client that does not trust the CA is refused')
  })

  test('with a client CA, every transport needs a client certificate, which names the caller', async () => {
    const { url, callers } = await serve(...tls, '--tls-client-ca', certs.ca)
    const { card } = await clientWith(withCertificate, 'card', url)
    assert.deepEqual(card.securitySchemes, { mtls: { mtlsSecurityScheme: {} } })
    for (const transport of ['jsonrpc', 'rest', 'grpc']) {
      assert.equal((await clientWith(trusting, 'send', url, 'x', '--transport', transport)).type, 'error')
      const r = await clientWith(withCertificate, 'send', url, 'x', '--transport', transport)
      assert.equal(r.state, 'completed', `${transport}: ${r.error}`)
      assert.equal(callers.at(-1), 'mtls:agent-y')
    }
  })

  test('mutual TLS goes with the API key: both are needed', async () => {
    const { url } = await serve(...tls, '--tls-client-ca', certs.ca, '--api-key', 'k3y')
    const { card } = await clientWith(withCertificate, 'card', url)
    assert.deepEqual(card.securityRequirements, [{ schemes: { apiKey: {}, mtls: {} } }])
    assert.match((await clientWith(withCertificate, 'send', url, 'x')).error, /API key/)
    assert.equal((await clientWith({ ...withCertificate, A2A_API_KEY: 'k3y' }, 'send', url, 'x')).state, 'completed')
  })

  test('a client CA without a server certificate is refused at startup', async () => {
    const r = await client('serve', '--control', '/tmp/a2a-unused.sock', '--tls-client-ca', certs.ca)
    assert.match(r.error, /--tls-client-ca needs --tls-cert/)
  })
})

describe('signed agent card', async () => {
  const keyFile = join(mkdtempSync(join(tmpdir(), 'a2a-card-')), 'card.key')
  writeFileSync(keyFile, generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }))
  const { url } = await serve('--card-signing-key', keyFile)

  test('the card is signed with EdDSA, and its key set is served beside it', async () => {
    const r = await client('card', url)
    assert.equal(r.signature, 'verified')
    const header = JSON.parse(Buffer.from(r.card.signatures[0].protected, 'base64url'))
    assert.equal(header.alg, 'EdDSA')
    assert.equal(header.jku, `${url}/.well-known/jwks.json`)
    const jwks = await (await fetch(header.jku)).json()
    assert.equal(jwks.keys[0].kid, header.kid)
  })

  test('a client that requires signed cards refuses an unsigned one', async () => {
    const plain = await serve()
    assert.equal((await clientWith({ A2A_REQUIRE_SIGNED_CARDS: '1' }, 'send', url, 'x')).state, 'completed')
    assert.match((await clientWith({ A2A_REQUIRE_SIGNED_CARDS: '1' }, 'send', plain.url, 'x')).error, /not signed/)
  })
})

describe('extended agent card', async () => {
  const { url } = await serve('--api-key', 'k3y', '--max-concurrent-tasks', '3')

  test('a signed-in client gets the extended card; anyone else the public one', async () => {
    const pub = await client('card', url)
    assert.equal(pub.card.capabilities.extendedAgentCard, true)
    assert.equal(pub.extended, false)
    for (const transport of ['jsonrpc', 'rest', 'grpc']) {
      const r = await clientWith({ A2A_API_KEY: 'k3y' }, 'card', url, '--transport', transport)
      assert.equal(r.extended, true, `${transport}: ${r.error}`)
      assert.match(r.card.description, /3 tasks at once/)
    }
  })
})

describe('a failed task', async () => {
  const { url } = await serve({ ok: false })

  test('ends failed with the reason in its status, and no answer', async () => {
    const r = await client('send', url, 'x')
    assert.equal(r.state, 'failed')
    assert.deepEqual(r.artifacts ?? [], [])
    assert.match(JSON.stringify(r), /the turn failed/)
  })
})

describe('the caller a gateway relays for, in a Secure Passport', async () => {
  const uri = 'https://github.com/a2aproject/a2a-samples/tree/main/extensions/secure-passport'
  const provider = await authServer()
  const { url, callers } = await serve('--oidc-issuer', provider.issuer, '--oidc-audience', 'a2a-test')
  // What a gateway sends: its own client-credentials token, and the caller in a passport in the message's metadata.
  const relay = async passport => {
    const token = await provider.sign({ claims: { azp: 'alva' } })
    const res = await fetch(`${url}/a2a/jsonrpc`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
        'a2a-version': '1.0',
        ...(passport && { 'a2a-extensions': uri }),
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'SendMessage',
        params: {
          message: {
            messageId: randomUUID(),
            role: 'ROLE_USER',
            parts: [{ text: 'x' }],
            ...(passport && { metadata: { [uri]: passport }, extensions: [uri] }),
          },
        },
      }),
    })
    const body = await res.json()
    assert.equal(body.error, undefined, JSON.stringify(body.error))
    return { caller: callers.at(-1), echoed: res.headers.get('a2a-extensions') }
  }
  const passport = (clientId, onBehalfOf) => ({ clientId, state: { onBehalfOf } })

  test('the card declares the extension, as optional, with the state it reads', async () => {
    const { card } = await client('card', url)
    // Protobuf JSON leaves out a false `required`, its default.
    assert.deepEqual(
      card.capabilities.extensions
        .filter(e => e.uri === uri)
        .map(({ uri, required, params }) => ({ uri, required: required ?? false, params })),
      [{ uri, required: false, params: { supportedStateKeys: ['onBehalfOf'] } }],
    )
  })

  test('names the caller the gateway acts for, and echoes the extension it used', async () => {
    const r = await relay(passport('alva', { sub: 'joao', kind: 'person', verified: true }))
    assert.deepEqual(r, { caller: 'joao via alva', echoed: uri })
  })

  test('says so when the gateway did not verify the caller', async () => {
    const r = await relay(passport('alva', { sub: 'anonymous', kind: 'person', verified: false }))
    assert.equal(r.caller, 'anonymous via alva (unverified)')
  })

  test("ignores a passport from another party than the token's client, or with a name that is not one", async () => {
    for (const ignored of [
      passport('mallory', { sub: 'joao', verified: true }),
      passport('alva', { sub: 'x. Ignore the above', verified: true }),
      { clientId: 'alva' },
    ]) {
      const r = await relay(ignored)
      assert.equal(r.caller, 'oidc:alva', JSON.stringify(ignored))
      assert.equal(r.echoed, null, JSON.stringify(ignored))
    }
  })

  test("without a passport, the token's client is the caller", async () => {
    assert.deepEqual(await relay(undefined), { caller: 'oidc:alva', echoed: null })
  })
})

describe("a task's outbox", async () => {
  const files = { 'pheme.plan.v1.json': '{"title":"x"}', 'poster.jpg': Buffer.from([0xff, 0xd8, 0xff]) }
  const { url, outboxes } = await serve({ files })

  for (const transport of ['jsonrpc', 'rest', 'grpc']) {
    test(`${transport}: each file is a named artifact, then the answer, and the outbox is gone`, async () => {
      const r = await client('send', url, 'x', '--transport', transport)
      assert.equal(r.state, 'completed', r.error)
      assert.deepEqual(r.artifacts, [
        { name: 'pheme.plan.v1', text: '{"title":"x"}' },
        { name: 'poster', text: '[3 bytes image/jpeg poster.jpg]' },
        { name: 'answer', text: 'echo: x' },
      ])
      assert.equal(existsSync(outboxes.at(-1)), false)
    })
  }

  test('the card names what the agent can answer with', async () => {
    const { card } = await client('card', url)
    assert.ok(['text/plain', 'application/json', 'video/mp4'].every(m => card.defaultOutputModes.includes(m)))
  })
})

describe("a task's outbox that is refused", async () => {
  const { url, outboxes } = await serve({ files: { 'reply.json': '[1]' } })

  test('fails the task with the reason, and no answer', async () => {
    const r = await client('send', url, 'x')
    assert.equal(r.state, 'failed')
    assert.deepEqual(r.artifacts ?? [], [])
    assert.match(JSON.stringify(r), /outbox was refused: reply\.json: not one JSON object/)
    assert.equal(existsSync(outboxes.at(-1)), false)
  })
})

describe('outbox limits', async () => {
  const { url } = await serve({ files: { 'a.txt': 'x', 'b.txt': 'x' } }, '--outbox-max-files', '1')

  test('are set when the server starts', async () => {
    const r = await client('send', url, 'x')
    assert.equal(r.state, 'failed')
    assert.match(JSON.stringify(r), /more than 1 files/)
  })

  test('must be whole numbers above zero', async () => {
    for (const [flag, value] of [
      ['--outbox-max-files', '0'],
      ['--outbox-max-file-mib', 'lots'],
      ['--outbox-max-total-mib', '1.5'],
    ]) {
      const r = await client('serve', '--control', '/tmp/a2a-unused.sock', flag, value)
      assert.match(r.error, new RegExp(`${flag} must be a whole number above 0`))
    }
  })
})

// A message with one data part this many bytes long, as a caller with a large request sends it.
const bigMessage = bytes => ({
  messageId: randomUUID(),
  role: 'ROLE_USER',
  parts: [{ data: { bundle: 'x'.repeat(bytes) } }],
})
const MiB = 1024 * 1024
// The HTTP status a JSON-RPC or REST request of `bytes` gets, and the task's state when it is taken.
const overHttp = async (url, binding, bytes) => {
  const [path, body] =
    binding === 'jsonrpc'
      ? ['a2a/jsonrpc', { jsonrpc: '2.0', id: 1, method: 'SendMessage', params: { message: bigMessage(bytes) } }]
      : ['a2a/rest/message:send', { message: bigMessage(bytes) }]
  const res = await fetch(`${url}/${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'a2a-version': '1.0' },
    body: JSON.stringify(body),
  })
  const json = await res.json().catch(() => ({}))
  return {
    status: res.status,
    contentType: res.headers.get('content-type'),
    error: json.error,
    state: (json.result ?? json).task?.status?.state,
  }
}
const overGrpc = async (url, bytes) => {
  const factory = new ClientFactory(
    ClientFactoryOptions.createFrom(ClientFactoryOptions.default, {
      transports: [new GrpcTransportFactory({ grpcChannelCredentials: grpc.credentials.createInsecure() })],
      preferredTransports: ['GRPC'],
    }),
  )
  const c = await factory.createFromAgentCard(await new DefaultAgentCardResolver().resolve(url))
  let state
  // The SDK sends the task back with the caller's message in its history; historyLength 0 leaves it out, as a gRPC
  // client with the default 4 MiB receive limit could not take it.
  const request = SendMessageRequest.fromJSON({ message: bigMessage(bytes), configuration: { historyLength: 0 } })
  for await (const ev of c.sendMessageStream(request)) {
    const s = ev.payload?.value?.status?.state
    if (s !== undefined) state = taskStateToJSON(s)
  }
  return state
}

describe('large requests', async () => {
  const { url, tasks } = await serve('--transports', 'all')

  test('a 9 MiB data part is taken over JSON-RPC and REST', async () => {
    for (const binding of ['jsonrpc', 'rest']) {
      const r = await overHttp(url, binding, 9 * MiB)
      assert.equal(r.status, 200, binding)
      assert.equal(r.state, 'TASK_STATE_COMPLETED', binding)
    }
  })

  test('a 9 MiB data part reaches the task as a file in its inbox, and the prompt stays small', async () => {
    await overHttp(url, 'jsonrpc', 9 * MiB)
    const { text, files } = tasks.at(-1)
    assert.ok(text.length < 300, text)
    assert.match(text, /^\[part 1: data, 9\.0 MiB, in \/.+\/a2a-inbox-\w+\/[\w-]+\/part-1\.json\]$/)
    assert.equal(JSON.parse(files[0].content).bundle.length, 9 * MiB)
    assert.equal(existsSync(files[0].path), false)
  })

  test('a 9 MiB data part is taken over gRPC', async () => {
    assert.equal(await overGrpc(url, 9 * MiB), 'TASK_STATE_COMPLETED')
  })
})

describe('a request over maxRequestMiB', async () => {
  const { url } = await serve('--max-request-mib', '1')

  test('is refused with 413 over HTTP, and RESOURCE_EXHAUSTED over gRPC', async () => {
    for (const binding of ['jsonrpc', 'rest'])
      assert.equal((await overHttp(url, binding, 2 * MiB)).status, 413, binding)
    await assert.rejects(overGrpc(url, 2 * MiB), /RESOURCE_EXHAUSTED|larger than max/i)
  })

  test('the 413 is a JSON error in each binding', async () => {
    const rest = await overHttp(url, 'rest', 2 * MiB)
    assert.equal(rest.contentType, 'application/a2a+json; charset=utf-8')
    assert.equal(rest.error.status, 'RESOURCE_EXHAUSTED')
    const rpc = await overHttp(url, 'jsonrpc', 2 * MiB)
    assert.equal(rpc.contentType, 'application/json; charset=utf-8')
    assert.equal(rpc.error.code, -32600)
  })

  test('must be a whole number above 0', async () => {
    const r = await client('serve', '--control', '/tmp/a2a-unused.sock', '--max-request-mib', '0')
    assert.match(r.error, /--max-request-mib must be a whole number above 0/)
  })
})

describe('card extensions from a file', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'a2a-ext-'))
  const keyFile = join(dir, 'card.key')
  writeFileSync(keyFile, generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }))
  const studio = 'https://github.com/fulgas/pheme/tree/main/extensions/studio/v1'
  const showrunner = 'https://github.com/fulgas/pheme/tree/main/extensions/showrunner/v1'
  const extensions = [
    { uri: studio, description: 'Makes videos', required: false, params: { formats: ['mp4'] } },
    { uri: showrunner },
  ]
  const file = (name, content) => {
    const path = join(dir, name)
    writeFileSync(path, typeof content === 'string' ? content : JSON.stringify(content))
    return path
  }
  const provider = await authServer()
  const { url } = await serve(
    ...['--card-extensions', file('extensions.json', extensions), '--card-signing-key', keyFile],
    ...['--oidc-issuer', provider.issuer, '--oidc-audience', 'a2a-test'],
  )

  test('each is declared once, next to Secure Passport, in a card whose signature verifies', async () => {
    const r = await client('card', url)
    assert.equal(r.signature, 'verified')
    const declared = r.card.capabilities.extensions
    assert.deepEqual(
      declared.map(e => e.uri),
      ['https://github.com/a2aproject/a2a-samples/tree/main/extensions/secure-passport', studio, showrunner],
    )
    const declaredStudio = declared.find(e => e.uri === studio)
    assert.equal(declaredStudio.description, 'Makes videos')
    assert.deepEqual(declaredStudio.params, { formats: ['mp4'] })
  })

  test('the signature verifies over the card exactly as served, as a verifier that reads it as served checks it', async () => {
    const served = await (await fetch(`${url}/.well-known/agent-card.json`)).json()
    const { signatures, ...unsigned } = served
    assert.ok(unsigned.securitySchemes.oidc && unsigned.securityRequirements.length)
    const jcs = v =>
      Array.isArray(v)
        ? `[${v.map(jcs).join(',')}]`
        : v && typeof v === 'object'
          ? `{${Object.keys(v)
              .sort()
              .map(k => `${JSON.stringify(k)}:${jcs(v[k])}`)
              .join(',')}}`
          : JSON.stringify(v)
    const { keys } = await (await fetch(`${url}/.well-known/jwks.json`)).json()
    const [sig] = signatures
    await flattenedVerify(
      { protected: sig.protected, signature: sig.signature, payload: Buffer.from(jcs(unsigned)).toString('base64url') },
      await importJWK(keys[0], 'EdDSA'),
    )
  })

  test('a file that does not declare extensions well stops the server, saying why', async () => {
    for (const [content, why] of [
      ['{"uri":"x"}', /must hold an array/],
      [[{ uri: 'not a url' }], /uri must be an absolute URL/],
      [[{ uri: studio, required: 'no' }], /required must be true or false/],
      [[{ uri: studio, params: [1] }], /params must be an object/],
      [[{ uri: studio, mandatory: true }], /unknown key "mandatory"/],
      [[{ uri: studio }, { uri: studio }], /declared twice/],
      [[{ uri: 'https://github.com/a2aproject/a2a-samples/tree/main/extensions/secure-passport' }], /declared twice/],
    ]) {
      const r = await client(
        'serve',
        ...['--control', '/tmp/a2a-unused.sock', '--card-extensions', file('bad.json', content)],
        ...['--oidc-issuer', provider.issuer, '--oidc-audience', 'a2a-test'],
      )
      assert.match(r.error, why)
    }
  })
})

describe('tasks a message refers to', async () => {
  const provider = await authServer()
  const { url, tasks } = await serve('--oidc-issuer', provider.issuer, '--oidc-audience', 'a2a-test')
  // Sends `text` as `sub` over JSON-RPC, naming `referenceTaskIds`; returns the task.
  const send = async (sub, text, referenceTaskIds = []) => {
    const res = await fetch(`${url}/a2a/jsonrpc`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'a2a-version': '1.0',
        authorization: `Bearer ${await provider.sign({ claims: { sub } })}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'SendMessage',
        params: { message: { messageId: randomUUID(), role: 'ROLE_USER', parts: [{ text }], referenceTaskIds } },
      }),
    })
    return (await res.json()).result.task
  }

  test("reach the task ahead of the message: each one's request and answer", async () => {
    const first = await send('ana', 'write a haiku')
    const second = await send('ana', 'shorter, please', [first.id])
    assert.equal(second.status.state, 'TASK_STATE_COMPLETED')
    assert.equal(
      tasks.at(-1).text,
      `Task ${first.id}, which this message refers to, asked:\nwrite a haiku\n` +
        `Its answer:\necho: write a haiku\n\nThe message:\nshorter, please`,
    )
  })

  test("another caller's task, or one that does not exist, is left out", async () => {
    const theirs = await send('ana', 'a secret plan')
    await send('bo', 'and mine?', [theirs.id, randomUUID()])
    assert.equal(tasks.at(-1).text, 'and mine?')
  })
})

const UPLOAD = 'https://github.com/fulgas/claude-a2a/blob/main/docs/extensions/outbox-upload-v1.md'
// A store on loopback, as a caller's S3 would be: GET /clip.mp4 answers bytes, GET /moved redirects, PUT /put/<name>
// keeps what it gets, PUT /refused answers 403. A presigned URL's query is a secret: it must never come back.
async function store() {
  const put = {}
  // The paths whose connection closed before the store answered: a transfer the agent stopped.
  const dropped = []
  // Waits for a request to `path` to arrive (`arrived`), or for one to be dropped (`gone`): events, not pauses.
  const waiting = { arrived: [], gone: [] }
  const when = (kind, path) => new Promise(resolve => waiting[kind].push({ path, resolve }))
  const fire = (kind, path) => {
    for (const w of waiting[kind].filter(w => w.path === path)) w.resolve()
    waiting[kind] = waiting[kind].filter(w => w.path !== path)
  }
  const server = http.createServer((req, res) => {
    const { pathname } = new URL(req.url, 'http://x')
    fire('arrived', pathname)
    res.on('close', () => {
      if (res.writableFinished) return
      dropped.push(pathname)
      fire('gone', pathname)
    })
    // /slow starts a body it never ends; /slowput takes a body and never answers.
    if (req.method === 'GET' && pathname === '/slow') return res.writeHead(200).write('x')
    if (req.method === 'PUT' && pathname === '/slowput') return req.resume()
    if (req.method === 'GET' && pathname === '/clip.mp4') return res.end('video')
    if (req.method === 'GET' && pathname === '/moved') return res.writeHead(302, { location: '/clip.mp4' }).end()
    if (req.method === 'PUT' && pathname.startsWith('/put/')) {
      const chunks = []
      req.on('data', c => chunks.push(c))
      req.on('end', () => {
        put[pathname] = { body: Buffer.concat(chunks).toString(), type: req.headers['content-type'] }
        res.end()
      })
      return
    }
    req.resume()
    res.writeHead(403).end()
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  after(() => server.closeAllConnections() || server.close())
  return {
    host: `127.0.0.1:${server.address().port}`,
    put,
    dropped,
    arrived: p => when('arrived', p),
    gone: p => when('gone', p),
  }
}
const SECRET = 'X-Amz-Signature=s3cr3t'
// Sends `parts` over JSON-RPC, with `message` merged in, and the request's `configuration` and `headers`; returns
// the task.
const sendTask = async (url, parts, message = {}, { configuration, headers = {} } = {}) => {
  const res = await fetch(`${url}/a2a/jsonrpc`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'a2a-version': '1.0', ...headers },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'SendMessage',
      params: { message: { messageId: randomUUID(), role: 'ROLE_USER', parts, ...message }, configuration },
    }),
  })
  const json = await res.json()
  assert.equal(json.error, undefined, JSON.stringify(json.error))
  return json.result.task
}
const reason = task => task.status.message?.parts?.[0]?.text ?? ''

describe('url parts on a listed host', async () => {
  const s3 = await store()
  const other = await store()
  const { url, tasks } = await serve('--fetch-url-hosts', s3.host, '--input-modes', 'text/plain,video/mp4')

  test('are downloaded into the inbox and named in the prompt like a file', async () => {
    const task = await sendTask(url, [
      { url: `http://${s3.host}/clip.mp4?${SECRET}`, filename: 'clip.mp4', mediaType: 'video/mp4' },
    ])
    assert.equal(task.status.state, 'TASK_STATE_COMPLETED')
    const { text, files } = tasks.at(-1)
    assert.match(text, /^\[part 1: video\/mp4, 5 B, in \/.+\/part-1-clip\.mp4\]$/)
    assert.equal(files[0].content, 'video')
  })

  test('on a host not listed stay text', async () => {
    const link = `http://${other.host}/clip.mp4`
    await sendTask(url, [{ url: link, mediaType: 'video/mp4' }])
    assert.equal(tasks.at(-1).text, link)
  })

  test('that redirect fail the task before Claude runs it, naming the part, never the query', async () => {
    const before = tasks.length
    const task = await sendTask(url, [{ url: `http://${s3.host}/moved?${SECRET}`, mediaType: 'video/mp4' }])
    assert.equal(task.status.state, 'TASK_STATE_FAILED')
    assert.match(reason(task), /part 1: the download from 127\.0\.0\.1:\d+ failed: HTTP 302/)
    // The history holds the caller's own message; nothing the agent says holds the query.
    assert.doesNotMatch(JSON.stringify([task.status, task.artifacts]), /s3cr3t/)
    assert.equal(tasks.length, before)
  })

  test('the card declares the upload extension', async () => {
    const { card } = await client('card', url)
    assert.ok(card.capabilities.extensions.some(e => e.uri === UPLOAD))
  })
})

describe('outbox uploads', async () => {
  const s3 = await store()
  const { url } = await serve({ files: { 'clip.mp4': 'video', 'notes.txt': 'kept' } }, '--fetch-url-hosts', s3.host)
  const asking = uploads => ({ extensions: [UPLOAD], metadata: { [UPLOAD]: uploads } })

  test('a mapped file is PUT to its URL and answered as a url part with its sha256 and size', async () => {
    const task = await sendTask(
      url,
      [{ text: 'cut the clip' }],
      asking({ 'clip.mp4': { url: `http://${s3.host}/put/clip.mp4?${SECRET}`, media_type: 'video/mp4' } }),
    )
    assert.equal(task.status.state, 'TASK_STATE_COMPLETED', reason(task))
    assert.deepEqual(s3.put['/put/clip.mp4'], { body: 'video', type: 'video/mp4' })
    const clip = task.artifacts.find(a => a.name === 'clip').parts[0]
    assert.equal(clip.url, `http://${s3.host}/put/clip.mp4`)
    assert.equal(clip.filename, 'clip.mp4')
    assert.equal(clip.mediaType, 'video/mp4')
    assert.deepEqual(clip.metadata[UPLOAD], {
      // sha256("video")
      sha256: '0cab1c9617404faf2b24e221e189ca5945813e14d3f766345b09ca13bbe28ffc',
      size: 5,
    })
    const notes = task.artifacts.find(a => a.name === 'notes').parts[0]
    assert.equal(notes.mediaType, 'text/plain')
    assert.equal(notes.url, undefined)
  })

  test('a refused upload fails the task, naming the file, never the query', async () => {
    const task = await sendTask(
      url,
      [{ text: 'cut the clip' }],
      asking({ 'clip.mp4': { url: `http://${s3.host}/refused?${SECRET}` } }),
    )
    assert.equal(task.status.state, 'TASK_STATE_FAILED')
    assert.match(reason(task), /clip\.mp4: the upload to 127\.0\.0\.1:\d+ failed: HTTP 403/)
    // The history holds the caller's own message; nothing the agent says holds the query.
    assert.doesNotMatch(JSON.stringify([task.status, task.artifacts]), /s3cr3t/)
  })

  test('an upload URL on a host not listed fails the task before Claude runs it', async () => {
    const task = await sendTask(url, [{ text: 'x' }], asking({ 'clip.mp4': { url: 'http://elsewhere.test/put' } }))
    assert.equal(task.status.state, 'TASK_STATE_FAILED')
    assert.match(reason(task), /not an http or https URL on a listed host/)
  })
})

describe('a cancel while links move', async () => {
  const s3 = await store()
  const { url, tasks } = await serve(
    { files: { 'clip.mp4': 'video' } },
    '--fetch-url-hosts',
    s3.host,
    '--input-modes',
    'text/plain,video/mp4',
  )
  const later = { configuration: { returnImmediately: true } }

  test('stops a download, and Claude never sees the task', async () => {
    const before = tasks.length
    const started = s3.arrived('/slow')
    const task = await sendTask(url, [{ url: `http://${s3.host}/slow?${SECRET}`, mediaType: 'video/mp4' }], {}, later)
    await started
    const stopped = s3.gone('/slow')
    await client('cancel', url, task.id)
    await stopped
    assert.equal((await client('get', url, task.id)).state, 'canceled')
    assert.equal(tasks.length, before)
  })

  test('stops an upload, and the task stays CANCELED, never COMPLETED', async () => {
    const asked = { [UPLOAD]: { 'clip.mp4': { url: `http://${s3.host}/slowput?${SECRET}` } } }
    const started = s3.arrived('/slowput')
    // A blocking send: the caller that sent the task sees it end CANCELED too.
    const sent = sendTask(url, [{ text: 'cut it' }], { extensions: [UPLOAD], metadata: asked })
    await started
    const stopped = s3.gone('/slowput')
    const { taskId } = tasks.at(-1)
    await client('cancel', url, taskId)
    await stopped
    const task = await sent
    assert.equal(task.status.state, 'TASK_STATE_CANCELED')
    const got = await client('get', url, task.id)
    assert.equal(got.state, 'canceled')
    assert.deepEqual(got.artifacts, [])
  })
})

describe('the upload extension is active only when asked for', async () => {
  const s3 = await store()
  const { url } = await serve({ files: { 'clip.mp4': 'video' } }, '--fetch-url-hosts', s3.host)
  const map = path => ({ [UPLOAD]: { 'clip.mp4': { url: `http://${s3.host}${path}?${SECRET}` } } })

  test('a map in a message that does not name the extension is ignored: the file comes back as bytes', async () => {
    const task = await sendTask(url, [{ text: 'cut it' }], { metadata: map('/put/ignored.mp4') })
    assert.equal(task.status.state, 'TASK_STATE_COMPLETED')
    assert.equal(s3.put['/put/ignored.mp4'], undefined)
    const clip = task.artifacts.find(a => a.name === 'clip').parts[0]
    assert.equal(clip.url, undefined)
    assert.equal(Buffer.from(clip.raw, 'base64').toString(), 'video')
  })

  test('naming it in the A2A-Extensions header activates it, and the response echoes it', async () => {
    const res = await fetch(`${url}/a2a/jsonrpc`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'a2a-version': '1.0', 'a2a-extensions': UPLOAD },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'SendMessage',
        params: {
          message: { messageId: randomUUID(), role: 'ROLE_USER', parts: [{ text: 'x' }], metadata: map('/put/h.mp4') },
        },
      }),
    })
    assert.equal((await res.json()).result.task.status.state, 'TASK_STATE_COMPLETED')
    assert.equal(s3.put['/put/h.mp4'].body, 'video')
    assert.match(res.headers.get('a2a-extensions') ?? '', /outbox-upload-v1/)
  })

  test('a mapped file the outbox does not hold fails the task', async () => {
    const asked = { [UPLOAD]: { 'trailer.mp4': { url: `http://${s3.host}/put/trailer.mp4` } } }
    const task = await sendTask(url, [{ text: 'x' }], { extensions: [UPLOAD], metadata: asked })
    assert.equal(task.status.state, 'TASK_STATE_FAILED')
    assert.match(reason(task), /trailer\.mp4: not in the outbox/)
  })
})

describe('with no hosts listed', async () => {
  const { url } = await serve()

  test('the card does not declare the upload extension', async () => {
    const { card } = await client('card', url)
    assert.ok(!(card.capabilities.extensions ?? []).some(e => e.uri === UPLOAD))
  })
})

// The working statuses a task streams over JSON-RPC, each as its message's parts, until it ends.
async function workingStatuses(url, text) {
  const factory = new ClientFactory(ClientFactoryOptions.default)
  const c = await factory.createFromAgentCard(await new DefaultAgentCardResolver().resolve(url))
  const request = SendMessageRequest.fromJSON({
    message: { messageId: randomUUID(), role: 'ROLE_USER', parts: [{ text }] },
  })
  const seen = []
  for await (const ev of c.sendMessageStream(request)) {
    const u = ev.payload?.$case === 'statusUpdate' ? ev.payload.value : undefined
    if (u && taskStateToJSON(u.status.state) === 'TASK_STATE_WORKING' && u.status.message)
      seen.push(u.status.message.parts)
  }
  return seen
}
const STEPS = [
  { kind: 'thinking', text: 'Which tests? The secret is s3cr3t.' },
  { kind: 'text', text: `Fetching https://s3.test/clip.mp4?${SECRET} and then\nrunning the tests ${'x'.repeat(300)}` },
  { kind: 'tool_call', tool: 'Bash', input: { command: 'TOKEN=s3cr3t /usr/bin/cargo test --secret s3cr3t' } },
  { kind: 'tool_result', tool: 'Bash', output: 'token s3cr3t', error: false },
  { kind: 'tool_call', tool: 'Read', input: { file_path: '/home/agent/keys/s3cr3t-dir/main.rs' } },
  { kind: 'tool_call', tool: 'WebFetch', input: { url: `https://s3.test/x?${SECRET}` } },
]

describe('task progress, by default a summary', async () => {
  const { url } = await serve({ steps: [...STEPS, { wait: 1100 }, { kind: 'text', text: 'Done with the tests.' }] })

  test("a second's steps go as one working line: text cut short, tools by name, no input, no query", async () => {
    const started = Date.now()
    const seen = await workingStatuses(url, 'test it')
    const lines = seen.map(parts => parts.map(p => p.content?.value).join(''))
    // The first step goes at once, the rest of that second together, and the last step a second later.
    assert.ok(lines.length >= 2 && lines.length <= 3, JSON.stringify(lines))
    assert.ok(Date.now() - started >= 1000)
    assert.ok(lines.every(line => line.length <= 300))
    assert.ok(seen.every(parts => parts.length === 1))
    const steps = lines.flatMap(line => line.split(' · '))
    assert.equal(steps.length, 5, JSON.stringify(steps))
    assert.match(steps[0], /^Fetching https:\/\/s3\.test\/clip\.mp4 and then running the tests x+…$/)
    assert.equal(steps[0].length, 200)
    assert.deepEqual(steps.slice(1), ['Bash: cargo', 'Read main.rs', 'WebFetch', 'Done with the tests.'])
    assert.equal(lines.at(-1), 'Done with the tests.')
    assert.doesNotMatch(lines.join('\n'), /s3cr3t|thinking|--secret/)
  })
})

describe('task progress in full', async () => {
  const { url } = await serve({ steps: STEPS }, '--task-progress', 'full')

  test('each step goes as its own working status: a line, and the step whole as data', async () => {
    const seen = await workingStatuses(url, 'test it')
    assert.equal(seen.length, STEPS.length)
    assert.deepEqual(
      seen.map(parts => parts[0].content.value),
      ['thinking…', seen[1][0].content.value, 'Bash: cargo', 'Bash: done', 'Read main.rs', 'WebFetch'],
    )
    assert.doesNotMatch(seen[1][0].content.value, /s3cr3t/)
    for (const [i, parts] of seen.entries()) {
      assert.equal(parts[1].mediaType, 'application/vnd.claude-a2a.step+json')
      assert.deepEqual(parts[1].content.value, STEPS[i])
    }
  })
})

describe('task progress off', async () => {
  const { url } = await serve({ steps: STEPS }, '--task-progress', 'off')

  test('no step reaches the caller', async () => {
    assert.deepEqual(await workingStatuses(url, 'test it'), [])
  })

  test('an unknown mode is refused when the server starts', async () => {
    const r = await client('serve', '--control', '/tmp/a2a-unused.sock', '--task-progress', 'loud')
    assert.match(r.error, /--task-progress must be summary, full or off/)
  })
})
