# Architecture

This document follows [arc42](https://arc42.org). Diagrams follow the [C4 model](https://c4model.com): each box names the element, its kind in brackets and what it does. They are written in Mermaid, so GitHub renders them in place.

## 1. Introduction and goals

`a2a` is a Claude Code plugin that speaks the [Agent2Agent (A2A) protocol](https://a2a-protocol.org) in both directions:

- **Client:** Claude calls remote A2A agents through four tools.
- **Server:** a running Claude Code session becomes an A2A agent. Each incoming task runs in that session: by default as a prompt in the conversation, or in a subagent with a fresh context or a copy of the conversation.

| Goal | What it means here |
| --- | --- |
| Every A2A transport | JSON-RPC over HTTP with SSE streaming, HTTP+JSON (REST), and gRPC, on both sides |
| Installs with one command | `/plugin install`, with no build step and no package install on the user's machine |
| Safe by default | The server listens on loopback only unless an API key, an OIDC / OAuth 2.0 issuer or a client CA is set |
| The specification's security | Every security scheme of the A2A specification, on both sides where it applies: API key, HTTP auth, OAuth 2.0, OpenID Connect and mutual TLS; TLS; signed agent cards; the extended agent card |

## 2. Constraints

| Constraint | Consequence |
| --- | --- |
| A Claude Code hooks module has no Node, no sockets and no DOM. It reaches the outside only through `$`. | The wire protocols live in a separate Node process: the bridge. |
| `$.http.fetch` resolves only after the whole body is read. | It cannot read an SSE stream or speak gRPC, which is one more reason for the bridge. |
| `$.process.spawn` closes the child's stdin after the first write. | The plugin answers the bridge over a Unix socket (`$.http.fetch` with `socketPath`), not over stdin. |
| Plugins install by copying the repository, with no `npm install`. | The bridge is bundled into one file, `dist/a2a.mjs`, committed only by a release, and the marketplace installs the release's tag. |
| A2A clients find an agent by fetching its card over HTTP. | The HTTP port always serves the agent card, even in `grpc`-only mode. |

## 3. Context and scope

```mermaid
flowchart TB
  user(["<b>Developer</b><br/><small>[Person]</small><br/>Works in a Claude Code session"])
  claude["<b>Claude Code</b><br/><small>[Software system]</small><br/>The host: model, tools, permissions, subagents"]
  plugin["<b>a2a plugin</b><br/><small>[Software system]</small><br/>A2A client tools and an A2A server"]
  remote["<b>Remote A2A agent</b><br/><small>[Software system]</small><br/>Any agent that speaks A2A"]
  caller["<b>Calling A2A agent</b><br/><small>[Software system]</small><br/>Any A2A client that sends tasks here"]
  idp["<b>Identity provider</b><br/><small>[Software system, optional]</small><br/>Your OIDC / OAuth2 provider: Keycloak, Auth0, Entra, Okta"]
  objects["<b>Object store</b><br/><small>[Software system, optional]</small><br/>A caller's store on a listed host: S3, MinIO, RustFS"]
  user -- "Prompts, /a2a-serve, /a2a-stop" --> claude
  claude -- "Loads it, calls its tools, runs its hooks" --> plugin
  plugin -- "Runs each incoming task in the conversation or a subagent" --> claude
  plugin -- "Sends messages, reads tasks<br/>JSON-RPC+SSE · HTTP+JSON · gRPC" --> remote
  caller -- "Sends tasks with an API key, a JWT or a client certificate<br/>JSON-RPC+SSE · HTTP+JSON · gRPC" --> plugin
  caller -. "Gets a JWT" .-> idp
  plugin -. "Reads metadata and keys to verify JWTs,<br/>gets tokens by any OAuth 2.0 grant" .-> idp
  plugin -. "Downloads url parts, uploads outbox files<br/>GET and PUT to presigned URLs" .-> objects
  caller -. "Presigns URLs, reads what was uploaded" .-> objects
  classDef person fill:#8E3820,stroke:#6E2A17,color:#fff
  classDef system fill:#B5472A,stroke:#8E3820,color:#fff
  classDef container fill:#F6E4DC,stroke:#B5472A,color:#1F1B17
  classDef external fill:#EDE6DD,stroke:#8A8178,color:#1F1B17
  class user person
  class plugin system
  class claude,remote,caller,idp,objects external
```

| Neighbour | Exchanges |
| --- | --- |
| Developer | Asks Claude to talk to an agent; starts and stops the server; sets the plugin's options |
| Claude Code | Loads the plugin, offers its tools to the model, runs subagents, enforces permissions |
| Remote A2A agent | Agent card, messages, tasks, artifacts |
| Calling A2A agent | The same, in the other direction, with an API key, a JWT or a client certificate when the server asks for one |
| Object store | Optional, on hosts `fetchUrlHosts` lists. The server downloads a task's `url` parts from it before Claude runs, and uploads the outbox files a message maps to presigned PUT URLs when the task completes. The caller presigns the URLs and reads the objects |
| Identity provider | Optional. Its metadata and key set, which the server verifies JWTs against; tokens for the client, by the client-credentials, device-code or authorization-code grant. The plugin never issues tokens |

## 4. Solution strategy

- **Split by capability.** The hooks module does what only it can do: register tools and commands, spawn subagents, and read their answers. The bridge does what only Node can do: sockets, HTTP/2, SSE and gRPC.
- **Use the official SDK.** The bridge is a thin layer over [`@a2a-js/sdk`](https://github.com/a2aproject/a2a-js). The protocol logic stays upstream.
- **NDJSON between the two.** The bridge writes one JSON object per line on stdout. The plugin reads them as they arrive.
- **The session as the server's brain.** An incoming task becomes a prompt in the conversation (`$.prompt.submit`), or a subagent (`$.agent.spawn`, a fork for `fork`), as `taskMode` says. The `turn.complete` answer of that turn or subagent becomes the task's `answer` artifact; files the task leaves in its outbox become artifacts of their own.

## 5. Building block view

### Level 2: containers

```mermaid
flowchart TB
  claude["<b>Claude Code engine</b><br/><small>[Software system]</small><br/>Model, subagents, permissions"]
  other["<b>Other A2A agents</b><br/><small>[Software system]</small>"]
  idp["<b>Identity provider</b><br/><small>[Software system, optional]</small>"]
  subgraph plugin["a2a plugin"]
    mod["<b>Hooks module</b><br/><small>[Container: TypeScript, hooks/register.ts]</small><br/>Tools, slash commands, task routing"]
    bridge["<b>Bridge</b><br/><small>[Container: Node 20+, dist/a2a.mjs]</small><br/>A2A client and server on @a2a-js/sdk"]
    socket[("<b>Control socket</b><br/><small>[Container: Unix socket in /tmp]</small><br/>The plugin's answers to the bridge")]
  end
  claude -- "session.start, tool.call,<br/>command.run, turn.complete" --> mod
  mod -- "$.tool.register, $.agent.spawn, $.ui" --> claude
  mod -- "Spawns it, reads NDJSON on stdout" --> bridge
  mod -- "POST /reply" --> socket
  socket -- "Resolves the waiting task" --> bridge
  bridge <-- "A2A<br/>JSON-RPC+SSE · HTTP+JSON · gRPC" --> other
  bridge -. "Metadata, key set,<br/>tokens" .-> idp
  classDef person fill:#8E3820,stroke:#6E2A17,color:#fff
  classDef system fill:#B5472A,stroke:#8E3820,color:#fff
  classDef container fill:#F6E4DC,stroke:#B5472A,color:#1F1B17
  classDef external fill:#EDE6DD,stroke:#8A8178,color:#1F1B17
  class mod,bridge,socket container
  class claude,other,idp external
```

### Level 3: components

```mermaid
flowchart LR
  subgraph mod["Hooks module · hooks/register.ts"]
    reg["<b>session.start hook</b><br/><small>[Component]</small><br/>Registers the 4 tools and 2 commands, auto-starts the server"]
    tools["<b>tool.call hook</b><br/><small>[Component]</small><br/>card, send, get_task, cancel_task"]
    cmds["<b>command.run hooks</b><br/><small>[Component]</small><br/>/a2a-serve, /a2a-stop, saved options plus typed flags"]
    router["<b>Task router</b><br/><small>[Component]</small><br/>Task line to $.prompt.submit or $.agent.spawn, turn or agent id to taskId"]
    done["<b>turn.start and turn.complete hooks</b><br/><small>[Component]</small><br/>An inline turn or a subagent's answer to POST /reply"]
  end
  subgraph bridge["Bridge · bridge/a2a.mjs"]
    cli["<b>Client commands</b><br/><small>[Component]</small><br/>ClientFactory with JSON-RPC, REST and gRPC"]
    card["<b>Agent card</b><br/><small>[Component]</small><br/>Lists only the enabled interfaces, signed when a key is set, extended for a signed-in caller"]
    http["<b>HTTP server</b><br/><small>[Component: Express, HTTPS]</small><br/>Card, key set, /a2a/jsonrpc, /a2a/rest, credential check"]
    grpc["<b>gRPC server</b><br/><small>[Component: grpc-js, TLS]</small><br/>A2AService, credential check in metadata"]
    exec["<b>Executor</b><br/><small>[Component]</small><br/>Publishes a task, prints it, waits for /reply"]
    ctl["<b>Control server</b><br/><small>[Component]</small><br/>HTTP on the Unix socket: /reply"]
    auth["<b>Authenticator</b><br/><small>[Component: auth.mjs, jose]</small><br/>API key, a JWT and its scopes against the issuer's key set, client certificate"]
    limits["<b>Limits</b><br/><small>[Component: express-rate-limit, perMinute]</small><br/>Failed sign-ins, tasks at once, tasks a minute per caller"]
    creds["<b>Client credentials</b><br/><small>[Component: auth.mjs, undici]</small><br/>Card signature, the requirement it can meet, OAuth 2.0 grants, TLS"]
  end
  tools -- "argv, NDJSON back" --> cli
  cmds -- "Starts serve" --> router
  http -- "checks" --> auth
  grpc -- "checks" --> auth
  http -- "counts failures" --> limits
  grpc -- "counts failures" --> limits
  exec -- "tasks at once, per caller" --> limits
  cli -- "card, headers, TLS" --> creds
  http --> exec
  grpc --> exec
  http -- "serves" --> card
  exec -- "task line on stdout" --> router
  done -- "POST /reply" --> ctl
  ctl -- "Resolves the task" --> exec
  classDef person fill:#8E3820,stroke:#6E2A17,color:#fff
  classDef system fill:#B5472A,stroke:#8E3820,color:#fff
  classDef container fill:#F6E4DC,stroke:#B5472A,color:#1F1B17
  classDef external fill:#EDE6DD,stroke:#8A8178,color:#1F1B17
  class reg,tools,cmds,router,done,cli,card,http,grpc,exec,ctl,auth,limits,creds container
```

| Building block | Source |
| --- | --- |
| Hooks module | `hooks/register.ts` |
| Bridge | `bridge/a2a.mjs`, bundled to `dist/a2a.mjs` |
| Authentication, card signatures and limits | `bridge/auth.mjs` |
| Plugin manifest and options | `.claude-plugin/plugin.json` |
| Marketplace entry | `.claude-plugin/marketplace.json` |

## 6. Runtime view

### Calling another agent

```mermaid
sequenceDiagram
  autonumber
  participant M as Model
  participant P as Hooks module
  participant B as Bridge (a2a.mjs send)
  participant R as Remote agent
  participant I as Identity provider

  M->>P: tool call mcp__a2a__send {url, message, transport?}
  P->>B: $.process.spawn(node a2a.mjs send ...)
  B->>R: GET /.well-known/agent-card.json (over TLS, with a client certificate if set)
  R-->>B: agent card (interfaces, security schemes and requirements, signatures)
  Note over B: verifies a signed card, picks the first requirement<br/>it can meet without a person, then any
  opt the requirement is OAuth 2.0 or OpenID Connect and no token is cached
    B->>I: client credentials, or a device or authorization-code grant
    opt the grant needs a person
      B-->>P: {"type":"login", url, code}
      P-->>M: notice and toast: sign in at the URL
    end
    I-->>B: access token (JWT)
    B-->>P: {"type":"token"} line, kept in memory for the session
  end
  B->>R: SendStreamingMessage, with the API key, HTTP auth or bearer token the requirement names
  loop while the task runs
    R-->>B: status / artifact update
    B-->>P: {"type":"progress"} line
    P-->>M: notice under the tool call
  end
  B-->>P: {"type":"result", taskId, contextId, state, artifacts}
  P-->>M: tool result (JSON)
```

### Receiving a task

```mermaid
sequenceDiagram
  autonumber
  participant C as Calling agent
  participant B as Bridge (a2a.mjs serve)
  participant O as Object store (listed hosts)
  participant P as Hooks module
  participant E as Claude Code engine
  participant S as Main thread or subagent

  C->>B: SendMessage (JSON-RPC, REST or gRPC, with the credentials the card asks for)
  alt no valid credential
    B-->>C: 401 with WWW-Authenticate (429 after too many failures in a minute)
  else a JWT without a required scope
    B-->>C: 403
  else over maxConcurrentTasks or the caller's tasksPerMinute
    B-->>C: task failed, busy or rate limit, before Claude runs it
  else signed in and within the limits
    B-->>C: task (working)
  end
  opt url parts on listed hosts
    B->>O: GET each, no redirects, into the inbox
    alt a download fails, or the task is cancelled
      B-->>C: task failed (or cancelled), before Claude runs it
    end
  end
  B->>P: {"type":"task", taskId, caller, text, outbox} line
  alt taskMode inline
    P->>E: $.prompt.submit, framed with the task id
    E->>S: a turn of the conversation, once the person's turn ends
    E->>P: turn.start {turnId, text}, tied to the task by its id
  else subagent or fork
    P->>E: $.agent.spawn, fresh or forked from the conversation
    E->>S: a subagent
  end
  S-->>E: final answer
  E->>P: turn.complete {turnId or agentId, answer}
  P->>B: POST /reply {taskId, ok, text} on the control socket
  opt outbox files the message maps, with the upload extension
    B->>O: PUT each to its presigned URL, no redirects
    alt an upload fails
      B-->>C: task failed
    end
  end
  B-->>C: an artifact per outbox file (a url part for each uploaded), artifact "answer", then status completed
```

### Starting the server

`/a2a-serve` merges the saved options with the typed flags (typed flags win) and spawns `a2a.mjs serve`. The API key travels in the environment as `A2A_SERVE_API_KEY`. With an issuer, the bridge first reads its OpenID Connect discovery document, or else its OAuth 2.0 metadata (RFC 8414), checks its `issuer`, and from then on fetches the key set as tokens need it. An issuer that cannot be reached stops the start with an error. With a signing key, it signs the card. It then binds the HTTP port and, unless `transports` is `http`, the gRPC port, then prints `{"type":"ready"}` with the endpoints. The plugin shows them in the status line. `/a2a-stop`, or the end of the session, ends the spawn loop, which kills the bridge.

## 7. Deployment view

```mermaid
flowchart LR
  subgraph machine["Developer machine"]
    subgraph cc["Claude Code process"]
      mod["hooks/register.ts"]
    end
    bridge["node dist/a2a.mjs serve"]
    sock[("/tmp/claude-a2a-*.sock")]
    mod -- spawn, stdout --> bridge
    mod -- POST /reply --> sock --> bridge
  end
  caller["Calling agent"] -- "HTTP or HTTPS :41241 (card, JSON-RPC+SSE, REST)" --> bridge
  caller -- "gRPC, plaintext or TLS :41242" --> bridge
  idp["Identity provider (optional)"]
  bridge -. "HTTPS: discovery, key set, tokens" .-> idp
```

- One bridge process per session that runs `/a2a-serve`. Client calls start a short-lived bridge each.
- Defaults: HTTP on `41241`, gRPC on `41242`, bound to `127.0.0.1`.
- The card names the bind address, or `publicHost` when callers reach the server by another name: a caller in Docker reaches the host as `host.docker.internal` while the server listens on `0.0.0.0`.
- The plugin itself installs from the `fulgas/claude-a2a` marketplace. The release is the git tag, and its files are the repository's contents at that tag.

## 8. Cross-cutting concepts

**Security.**
- An incoming message becomes a prompt that runs with the session's tools and permissions. The server is therefore loopback-only unless an API key, an issuer or a client CA is set; the bridge refuses any other host without one.
- **API key:** `X-API-Key` on HTTP, `x-api-key` metadata on gRPC, compared in constant time.
- **JWT from an OpenID Connect or OAuth 2.0 issuer:** `Authorization: Bearer <jwt>`. The bridge reads the issuer's discovery document, or else its RFC 8414 metadata, at start (its `issuer` must match exactly) and verifies each token against the issuer's key set with `jose`: signature with asymmetric algorithms only (so an HMAC token signed with a public key cannot pass), `iss`, `aud` (required) and `exp`, with 30 seconds of clock tolerance, and every scope in `requiredScopes` (from `scope` or `scp`). The token's `sub` becomes the caller's name, or with none its client (`azp`, or RFC 9068's `client_id`), followed by `via` the party in `act` for a token exchanged on someone's behalf (RFC 8693); the SDK carries it to the task and the plugin shows it. With an issuer, the card declares the Secure Passport v1 extension (optional, state key `onBehalfOf`), through which a gateway that calls with its own token names the caller it relays for; the bridge shows `<onBehalfOf.sub> via <clientId>` only when the passport's `clientId` is the token's client (`azp` or `client_id`) and `sub` is a plain name, since the name goes into the prompt, and then echoes the extension in `A2A-Extensions`. It is the gateway's word, so limits and access stay on the token's caller. An OpenID Connect issuer is advertised as an `openIdConnect` scheme; a plain OAuth 2.0 one as one `oauth2` scheme per grant it offers (client credentials, device code, authorization code with PKCE), each with its `oauth2MetadataUrl`, since a scheme holds one flow.
- **TLS and mutual TLS:** with `tlsCert` and `tlsKey` both ports serve TLS, and the card names `https` endpoints. With `tlsClientCa` the TLS layer refuses any connection without a client certificate that CA signed; the card then lists `mtls` in every requirement, as it holds for all of them, and a certificate alone names the caller (`mtls:<CN>`) when no other scheme is on.
- **Refusals** follow the bindings: 401 with `WWW-Authenticate` challenges (RFC 6750 for the bearer token, with `error="invalid_token"` when one failed) and gRPC `UNAUTHENTICATED`; a token without a required scope gets 403 and `PERMISSION_DENIED`. Over HTTP, every refusal made before the SDK (401, 403, 429, and a body over `maxRequestMiB`, in an encoding it cannot read or not JSON) and any unexpected error (500, with no detail) has a JSON body in the binding's form: `application/a2a+json` with a status name over REST, a JSON-RPC error over JSON-RPC.
- **Signed agent card:** with `cardSigningKey` the card carries a JWS over its JCS canonical form, with the key's thumbprint as `kid` and `jku` pointing at `/.well-known/jwks.json` on the same port. The canonical form is the card's JSON exactly as served, without `signatures` (section 8.4.1: protobuf JSON already leaves out unset fields), so a verifier that reads the card as served agrees, and the security schemes and requirements are covered. The SDK's `generateAgentCardSignature` is not used: given a parsed card it signs the schemes as `{}`, and it drops every empty value, a requirement with no scopes (`{"oidc": {}}`) included. The client checks a card against its served form, then, for agents the SDK signed, against the SDK's.
- **Extended agent card:** with any credential on, the card says it has one, and a signed-in caller gets it with the limits it will meet.
- **Limits.** A client that fails to sign in `authFailuresPerMinute` times (default 20) is refused for the rest of the minute: `express-rate-limit` on HTTP, a counter per peer on gRPC. Signed-in callers are capped too, since each task runs a subagent on the session's tokens: `maxConcurrentTasks` at once (default 4) and `tasksPerMinute` per caller (default 30). A task over a limit fails before any subagent starts.
- With an API key and an issuer both on, either credential passes, and the card lists each as a requirement of its own. The card itself stays public: it is how a client learns what to send.
- **The client** follows the card's security requirements: any one of them, every scheme within it, preferring one met without a person. It sends nothing to an agent whose card asks for nothing, so a token never reaches an agent that did not ask. It meets an API key in a header, cookie or query parameter; HTTP Bearer or Basic; OAuth 2.0 by a given token, client credentials, the device-code flow (RFC 8628) or the authorization-code flow with PKCE (RFC 7636) on a loopback redirect (RFC 8252), finding endpoints in the flow, its `oauth2MetadataUrl` or OpenID Connect discovery, and asking for the requirement's scopes; and mutual TLS with a client certificate. Implicit and password flows are deprecated by the specification and not supported.
- **Tokens** the bridge gets are reported to the hooks module, which keeps them in memory for the session and passes them back in the environment, so a person signs in once. A cached token is refreshed with its refresh token when it expires.
- **Card signatures** are checked before anything else is sent: against `trustedCardKeys`, or against the key set the signature's `jku` names, which must be on the agent's own origin and over HTTPS unless loopback. With `requireSignedCards`, an unsigned card is refused.
- Secrets (`A2A_SERVE_API_KEY`, the client's API key, Basic password and OAuth secret, and cached tokens) reach the bridge through the environment, never argv, so `ps` does not show them.
- gRPC over TLS sends the host as the TLS server name, which Node refuses to be an IP address: serve gRPC over TLS on a DNS name, as a certificate normally names one.
- **Where tasks run** (`taskMode`): `inline` (default) submits the task to the conversation, `fork` starts a subagent with a copy of it, `subagent` one with a fresh context. With `inline` or `fork` a caller's prompt runs with everything the conversation holds and can ask for it back, so those modes hand the conversation to whoever may send tasks; `subagent` keeps it from them. The bridge already refuses a non-loopback host without a credential.
- Claude Code's own permission prompts still apply to what the task does.

**Supply chain.** What runs on a user's machine is the hooks module and `dist/a2a.mjs`, which bundles the bridge's dependencies, so those are guarded hardest.
- Only the release workflow commits `dist/a2a.mjs`: it rebuilds it from the release pull request's source and lockfile, so the bundle cannot carry code the source does not. CI refuses any other pull request that changes `dist/`, and fails the release pull request until it holds that bundle and points the marketplace at its tag.
- `npm audit` gates known vulnerabilities in the bundled dependencies, and dependency review refuses a pull request that adds a vulnerable or GPL-licensed one. `npm audit signatures` checks every package against the registry's signatures and provenance.
- Every GitHub Action is pinned to a commit SHA; zizmor audits the workflows, and every workflow token has only the permissions its job needs. CodeQL analyses the code and the workflows; OpenSSF Scorecard rates the whole repository.
- The Zola binary that builds the docs site is checked against its SHA-256 before it runs.
- Each release rebuilds `dist/a2a.mjs` from its tag, checks it against the committed bundle, and signs SLSA build provenance for `dist/a2a.mjs`, `hooks/register.ts` and `plugin.json`. The immutable release carries GitHub's own release attestation. [SECURITY.md](https://github.com/fulgas/claude-a2a/blob/main/SECURITY.md#verifying-a-release) says how to verify both.
- Commits and tags are signed, `main` changes only through reviewed pull requests, and releases are immutable. Pull requests are merged with a merge commit, so the signed commits reach `main` as they were signed. Secret scanning with push protection refuses a pushed credential.

**Configuration.** The plugin's `userConfig` (the server's `port`, `grpcPort`, `transports`, `host`, `name`, `taskMode`, `apiKey`, `oidcIssuer`, `oidcAudience`, `requiredScopes`, `tlsCert`, `tlsKey`, `tlsClientCa`, `cardSigningKey`, `maxConcurrentTasks`, `tasksPerMinute`, `authFailuresPerMinute` and `autoServe`; the client's `clientApiKey`, `oauthClientId`, `oauthClientSecret`, `oauthScope`, `oauthAudience`, `oauthRedirectPort`, `clientUsername`, `clientPassword`, `clientTlsCa`, `clientTlsCert`, `clientTlsKey`, `trustedCardKeys` and `requireSignedCards`) lives in `pluginConfigs` in settings. The API keys, the Basic password and the OAuth secret are marked sensitive, so `/plugin` keeps them in secure storage. Keys and certificates are named by file path, never stored in settings. Flags typed after `/a2a-serve` override saved values for that run. Unset client options fall back to `A2A_API_KEY`, `A2A_TOKEN`, `A2A_HTTP_*`, `A2A_OAUTH_*`, `A2A_TLS_*` and `A2A_CARD_JWKS` in the environment.

**Options under managed settings.** Claude Code gives a plugin its options merged from every source. When the managed settings hold `pluginConfigs` for this plugin, the hooks module reads them alone (`$.settings.read({ source: 'policy' })`) and takes the plugin's options from them only, for the server and for every client call, so a user or project file, or a stored credential, cannot add one. When they cannot be read, the server does not start and a client call is refused.

**Health.** The hooks module posts to the control socket's `/health` after each turn that was not stopped: `{ready: true}` for an answer, or `{ready: false, reason}`, a fixed sentence holding the turn's end reason cut to a word. Until a turn answers or 60 seconds pass, the bridge refuses a new task after the credential check and before the SDK sees it, with `not ready: <reason>`: 503 over HTTP, and `UNAVAILABLE` over gRPC, through a wrapper on the gRPC service's two send methods.

**Input modes.** The card's `defaultInputModes` are the `inputModes` option, `text/plain` and `application/json` by default. The bridge wraps the request handler's `sendMessage` and `sendMessageStream`, which every transport calls, and refuses a message with a part of any other media type with `ContentTypeNotSupportedError` before a task starts. A part's type is its `mediaType`; without one, text is `text/plain`, data `application/json`, and a file `application/octet-stream`.

**Card extensions.** Beside the Secure Passport the bridge declares itself, `cardExtensions` names a JSON file of A2A extension declarations, each `{uri, description?, required?, params?}`, that the card carries in `capabilities.extensions`. The bridge checks it at start (an array; an absolute URL for each `uri`; a boolean `required`; an object `params`; no other keys; no URI twice, its own included) and refuses to start otherwise, then builds the card with them before signing it, so the signature covers them. They are declarations only: the bridge does nothing with an extension it does not know.

**Request size.** The server takes requests up to `maxRequestMiB` (16 by default) on every transport. On HTTP the bridge parses the body itself, after the credential check, so an unauthenticated client cannot make it read that much; the SDK's own parser, which takes 100 KB, then leaves it be. On gRPC it is the server's `grpc.max_receive_message_length`, otherwise 4 MiB. The SDK sends the task back with the caller's message in its history, so a gRPC caller with the default 4 MiB receive limit sends `historyLength` 0 with a larger request.

**Earlier tasks.** The tasks a message names in `referenceTaskIds` come first in its prompt, each as what it asked and its `answer` artifact; the SDK loads them from the task store, which keeps each caller's tasks apart (A2A §13.1), so another caller's task, or an unknown one, is left out.

**Links.** With `fetchUrlHosts` set, a `url` part on a listed host is downloaded into the inbox before the task starts (`bridge/inbox.mjs`: http or https, no redirects, 1024 MiB each and 4096 MiB a task, 10 minutes, streamed), and the card declares the [outbox upload extension](extensions/outbox-upload-v1.md): a message that names it maps outbox files to presigned PUT URLs on listed hosts, and each is uploaded at completion and answered as a `url` part with its sha256 and size (`bridge/outbox.mjs`). A failed download fails the task before Claude runs it, a failed upload, or a mapped file the outbox does not hold, at its end. A cancel stops a transfer under way, and the task ends CANCELED. Reasons and logs name the part or file and the host, never a URL, as a presigned URL's query is a secret. The host list is the SSRF boundary: a URL matches on its host name and port as the URL parser reads them (no port listed means 80 for http, 443 for https), and a listed URL with a user or password is refused; DNS rebinding of a listed name is out of scope. A referenced task's `url` parts come in as their address, without the query.

**Inbox.** An incoming message's parts become the prompt in order, but a text or data part over 64 KiB, and every part of bytes, is written instead to the task's inbox, `<os.tmpdir()>/a2a-inbox-<6 random characters>/<random UUID>/` (0700, files 0400, names the bridge makes: `part-<n>.json`, `part-<n>.txt`, `part-<n>-<the caller's file name, reduced to one plain name>`), and the prompt holds one line naming the file, its kind and size. A large request thus reaches the task without entering the model's context. The inbox is removed when the task is answered or cancelled, and the folder of inboxes when the server stops.

**Outbox.** Each task gets a folder of its own, mode 0700, named by the bridge (never by a task id a client may choose) under one private folder per server start: `<os.tmpdir()>/a2a-outbox-<6 random characters>/<random UUID>/`, where `os.tmpdir()` is `$TMPDIR`, or `/tmp` when it is unset. The prefix is fixed, so a permission rule can name it. The prompt names it. When the task is answered, each regular file directly in it becomes one artifact named after the file without its extension: a `.json` file holding one JSON object is a data part, any other file a file part of its bytes with its media type. The bridge refuses links (`lstat`, then `O_NOFOLLOW` and `fstat`), folders and special files, and more than `outboxMaxFiles` files, `outboxMaxFileMiB` in one file or `outboxMaxTotalMiB` in all (15, 32 and 90 by default, to fit a caller that takes 16 artifacts, 44 MiB an event and 128 MiB a stream); a refused outbox fails the task with the reason. The outbox is removed after the answer, and the folder of outboxes when the server stops. The card's `defaultOutputModes` lists the media types this can send.

**Progress.** The plugin reports each step of a task's turn to the bridge on the control socket (`POST /progress`), from the rows the task's conversation keeps (`session.append`), as each is written: Claude's thinking, text and tool calls (its own and the ones the API runs itself, the advisor), one block a row, and each tool's result, this plugin's own tools included, by task, in order, the last before the answer. Rows, not `turn.step` or `tool.call`: the engine skips a plugin's own hooks for those events of a subagent that plugin spawned, which every task in `subagent` or `fork` mode is, while `session.append` reaches it for every loop. A subagent a task's loop starts reports for the task too, found by its parents in the session's agent list (`$.agent.list()`, `parentId`). Each text, input or output is cut at 1 MiB, saying how much was left out. The bridge turns them into working statuses as `taskProgress` says: `summary`, the default, one line a second at most, Claude's text cut short and tools by name alone, no input, output or thinking, URLs without their query; `full`, each step as a line and as a JSON data part, known by its `kind` in the shape the README documents; `off`, nothing. What waits at the end goes before the final state, and nothing after a cancel.

**Background work.** A task's subagent that ends a turn while its own background work runs (`$.agent.list()` reports it `waiting`) has not answered: the plugin keeps the task open, and the turn the subagent ends with nothing pending answers it. An inline task cannot be followed into the turn its work wakes, so one whose turn ends with background work in flight (classic `Stop`'s `background_tasks`) fails with that count.

**Errors.** Every bridge failure becomes a `{"type":"error"}` line. The plugin turns it into a tool error the model can read. A turn or subagent that ends without an answer fails its A2A task with the reason: for an API error, the kind Claude Code classified it as (`rate_limit`, `overloaded`, `billing_error`, ...), which `turn.complete` does not carry and the `StopFailure` hook event raised before it does; the error's details never leave the session.

**Versioning.** One version for the plugin, `package.json` and the agent card. release-please keeps them in step from Conventional Commits.

## 9. Architecture decisions

| Decision | Why | Rejected |
| --- | --- | --- |
| A hooks-module plugin, not an MCP server | Native to Claude Code: tools, commands, subagents and the status line from one module | An MCP server: no subagents, no slash commands |
| A Node bridge on `@a2a-js/sdk` | Official SDK with all three transports, client and server; Node is already a Claude Code requirement | Python `a2a-sdk`: another runtime to install |
| Commit the bundled `dist/a2a.mjs`, in the release pull request only, and install from the release's tag | Plugins install with no `npm install`, and every bundle is built from the source it is released with | Install dependencies on first run: slow and fragile offline. Commit the bundle with every bridge change: every pull request then needs a rebuild, Renovate's too, and a lock file and bundle can still drift apart in the release pull request |
| Unix control socket for answers | `$.process.spawn` stdin is one-shot; `$.http.fetch` can use a socket path | A TCP port: reachable by other local users |
| Inline by default, subagents on request | A task in the conversation is seen, answered with the conversation's context and steered by the person; a subagent keeps the conversation private and runs tasks in parallel. Which matters depends on who the callers are, so it is an option | One fixed mode: either hides the work from the person or hands every caller the conversation |
| Tie an inline task to its turn by a header line with the task id | `$.prompt.submit` returns no turn id; `turn.start` carries the turn's text, and the header names the task | Order of submission: breaks when the person's own prompts interleave |
| HTTP card even in gRPC-only mode | A2A discovery is the HTTP card | gRPC-only with no card: clients cannot find it |
| API key and OIDC JWT, either one passing | An API key is enough between two known parties; a JWT from an existing identity provider gives each caller a name and an expiry without the plugin keeping accounts | One shared static token: no caller identity, no expiry |
| Mutual TLS as a gate on every connection, with the other schemes | grpc-js can only require a client certificate or not ask for one, so both ports refuse a connection without one, and the card says so in every requirement | mTLS as one alternative among others: the HTTP port could do it, gRPC could not |
| The client follows the card's requirements, sending nothing an agent did not ask for | The specification puts what to send in the card; a token sent to every agent leaks to any of them | Sending every configured credential: the earlier behaviour, which leaked a bearer token |
| Device code before authorization code for a public client | A device page works from a terminal on any machine; the browser flow needs a redirect to this machine | Authorization code first: fails over SSH |
| Tokens kept in the hooks module's memory | A sign-in lasts the session without writing tokens to disk | A token file: one more secret at rest |
| Card signature keys from a trusted set, or the agent's own origin | A card that names any `jku` could vouch for itself | Trusting any `jku`: a forged card signs itself |
| Verify JWTs, never issue them | The identity provider already manages clients, keys and rotation; the plugin is a resource server and an OAuth client | Issuing tokens in the bridge: a second identity system to secure |
| The API key in `X-API-Key`, not `Authorization` | `Authorization: Bearer` carries the JWT; separate headers keep the two schemes from being confused | One header for both: the server would have to guess which kind a token is |
| Asymmetric JWT algorithms only, audience required | Blocks an HMAC token signed with the issuer's public key, and a token minted for another service | Accepting the JWT's own `alg`: the algorithm-confusion attack |
| Merge pull requests with a merge commit | The commits reach `main` with their own signatures, and GitHub signs the merge | Rebase and merge: GitHub rewrites the commits unsigned; squash: one GitHub-signed commit per pull request, losing the logical commits |
| Limits on failed sign-ins and on tasks | A key must not be guessable, and every task runs Claude on the session's tokens | No limits: a valid caller could exhaust the session |
| Downloading a `url` part is plain A2A; uploading is an extension of this repository's | A `url` part is A2A's own way to send a file by reference, so taking it needs nothing new from the caller. Where an answer's file should go has no place in A2A, so the caller's map rides in message metadata under an extension it activates | Both as one extension: a caller could not send a link without it. Uploads as a plain option: a map with no declared shape |
| One option, `fetchUrlHosts`, for downloads and uploads | One list is one SSRF boundary for both directions, and an upload without a host list cannot be safe | Two lists: two boundaries to keep in step, for one store |
| Hosts compared by name and port as the URL parser reads them; no port means the scheme's own | The request goes to the parsed URL the match was made on, so the two cannot disagree; a user or password is refused rather than sent as Basic credentials | Comparing strings: `user@host`, a backslash or a case change would pass. Resolving names to check addresses: DNS rebinding defeats it anyway, so the list is of hosts you control |
| Fixed transfer limits: 1024 MiB a download, 4096 MiB a task, 10 minutes a transfer | Nobody has asked to change them, and each option is one more thing to document and test | Options for each: no caller needs them yet |
| A cancel stops a transfer under way | A cancelled task must not reach Claude, nor upload, nor end COMPLETED after CANCELED | Checking for a cancel only between steps: a 10-minute transfer would hold the cancel that long |
| The reply's `url` is the PUT URL without its query | The caller presigned it and knows where the object is; no second URL to accept, check and keep from leaking | A GET URL the caller supplies in the map: more shape for the same object |
| Task progress from the rows a conversation keeps (`session.append`) | The engine hides a plugin's own `turn.step` and `tool.call` hooks from a subagent that plugin spawned, so a task in `subagent` or `fork` mode reported nothing; every row reaches the plugin, in every loop, as it is written | `turn.step` and `tool.call`: blind to the plugin's own subagents. Reading the subagent's transcript on a timer: a copy of it every second |
| Task progress as a summary by default, in full only when the operator says | A caller of a long task wants to see it move; a tool's input or output, or Claude's thinking, can hold a secret or the conversation, so only names and cut text go by default, and the step whole only to callers an operator trusts | Full steps always: every caller gets every secret Claude reads. No progress: a long task looks hung |
| A mapped file the outbox does not hold fails the task | The caller asked for that output by name, and a task that drops it silently looks complete | Skipping it: the caller would find out only when it reads the store |

## 10. Quality requirements

| Quality | Scenario | Measured by |
| --- | --- | --- |
| Interoperability | A JSON-RPC, REST or gRPC client completes a task | `bridge/a2a.test.mjs`, per transport |
| Security | A call without a valid API key or JWT is refused on every transport | `bridge/a2a.test.mjs`, api key and oidc suites |
| Security | A connection without a client certificate is refused when mutual TLS is on, on every transport | `bridge/a2a.test.mjs`, TLS suite |
| Security | A token without a required scope is refused | `bridge/a2a.test.mjs`, required scopes suite |
| Security | A changed card, or one signed with a key off its own origin, does not verify | `bridge/auth.test.mjs`, signatures suite |
| Security | A client sends no credential to an agent whose card asks for none | `bridge/auth.test.mjs` |
| Interoperability | Every client-side scheme and grant the specification names, but the deprecated implicit and password flows | `bridge/auth.test.mjs` |
| Security | A JWT for another audience, expired, from another issuer or HMAC-signed is refused | `bridge/a2a.test.mjs`, oidc suite |
| Security | Secrets never appear in argv | `tests/register.test.ts` |
| Security | A client that keeps failing to sign in is refused, on HTTP and gRPC | `bridge/a2a.test.mjs`, api key and task limits suites |
| Cost | Tasks over the concurrent or per-caller limit fail before Claude runs them | `bridge/a2a.test.mjs`, task limits suite |
| Correctness | A named transport the agent lacks is an error, not a silent fallback | `bridge/a2a.test.mjs` |
| Correctness | An inline task's answer is its own turn's, never the person's turn's | `tests/register.test.ts` |
| Installability | The released `dist/` is what its tag builds | The release workflow's bundle and provenance jobs |

## 11. Risks and technical debt

- **Memory across tasks only inline.** With `subagent`, each task is a fresh subagent, so a follow-up in the same A2A context does not see the earlier turns unless it names them in `referenceTaskIds`; `fork` sees the conversation as it was, not other forks.
- **Links trust DNS.** `fetchUrlHosts` compares names, not addresses: whoever controls a listed name's DNS can point downloads and uploads anywhere. Downloads and uploads have fixed limits (1024 MiB a download, 4096 MiB a task's downloads, 10 minutes a transfer), not options; a task's downloads run one after another, so one with many links holds a task slot for that long.
- **Earlier tasks as text.** A message's `referenceTaskIds` bring in only the named tasks, one level deep, each as what it asked and its `answer`, not its files or how it got there; each agent (one per session) keeps its own task store, so a task another agent ran is left out; callers sharing one API key are one caller to the task store, and see each other's tasks; tasks live in memory until the server stops; the client's `send` does not name earlier tasks.
- **A waiting task has no deadline.** A subagent task waiting on background work that never wakes it stays open until its caller cancels it.
- **Inline tasks wait.** An inline task waits while the person works, and runs one at a time; its caller sees it as working. A cancelled inline task that has not started yet still runs, unheard.
- **Progress is what Claude says, not what it did.** A summary line is cut from Claude's own text and tool names; a caller cannot tell from it how far a task is. `full` sends whatever Claude read or ran, secrets included: it is for trusted callers only.
- **Outbox limits.** One part per artifact, and every file travels as bytes in one event: raising `outboxMaxFileMiB` past what callers take per event needs a URL the agent serves instead.
- **Session-bound server.** The server lives as long as the session. There is no daemon mode.
- **TLS is off by default.** Without `tlsCert` or a TLS proxy, an API key or a JWT can be read on the wire. There are no push notifications on the server side.
- **Sign-ins block the call.** A device or browser sign-in holds the tool call until the person finishes or five minutes (or the device code's lifetime) pass.
- **The extended card adds little.** It carries the limits; there are no skills kept from anonymous callers.
- **No JWT revocation.** A JWT is accepted until its `exp`; the server does not call the provider's introspection endpoint. Keep token lifetimes short.
- **The identity provider at start.** With an issuer, the server does not start while the issuer's discovery document cannot be read.
- **Limits per process.** The limit counters live in the bridge's memory: they start over with the server, and two servers do not share them.
- **Early-access plugin API.** Claude Code's hooks-module API may change between releases. CI pins the Claude Code version it validates against.

## 12. Glossary

| Term | Meaning |
| --- | --- |
| A2A | Agent2Agent, an open protocol for agents to call each other |
| Agent card | JSON at `/.well-known/agent-card.json` naming an agent, its skills and its endpoints |
| Task | A unit of work on an A2A agent, with a state (`working`, `completed`, ...) and artifacts |
| Artifact | An output of a task, made of parts (text, data, files) |
| Context | A conversation that groups tasks; `contextId` |
| Bridge | `dist/a2a.mjs`, the Node process that speaks A2A for the plugin |
| Hooks module | `hooks/register.ts`, the plugin code Claude Code runs |
| Control socket | The Unix socket the plugin uses to answer the bridge |
| API key | A shared secret a caller sends in `X-API-Key` |
| Identity provider | The service that issues tokens and publishes the keys to verify them: Keycloak, Auth0, Entra, Okta |
| OIDC | OpenID Connect: how a provider publishes its discovery document (`/.well-known/openid-configuration`) and key set |
| JWT | A signed token from the identity provider. The server checks its signature, `iss`, `aud` and `exp`; its `sub` names the caller |
| Client-credentials grant | The OAuth2 flow in which a service trades its client id and secret for an access token, with no person involved |
| Device-code grant | RFC 8628: the client shows a person a URL and a code, then polls the token endpoint until they approve |
| Authorization-code grant with PKCE | The browser flow: the person signs in, the provider redirects to a loopback port with a code, which the client trades for a token with the secret it made (RFC 7636) |
| Security requirement | A list in the agent card; a caller meets any one of them, with every scheme within it |
| Mutual TLS | TLS in which the client presents a certificate too |
| Signed agent card | A card carrying JWS signatures over its canonical JSON, so a client can tell it was not changed |
| Extended agent card | A fuller card the agent gives only to a signed-in caller |
| Resource server | A service that accepts tokens an identity provider issued, without issuing any itself: the role the server plays |
