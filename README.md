# a2a: Agent2Agent for Claude Code

<p align="center"><img src="docs/assets/banner.svg" alt="A2A for Claude Code: call A2A agents, and serve your session as one" width="100%"></p>

<p align="center">
  <a href="https://github.com/fulgas/claude-a2a/actions/workflows/codeql.yml"><img alt="CodeQL" src="https://github.com/fulgas/claude-a2a/actions/workflows/codeql.yml/badge.svg?branch=main"></a>
  <a href="SECURITY.md#verifying-a-release"><img alt="SLSA Build Level 2" src="https://slsa.dev/images/gh-badge-level2.svg" height="20"></a>
  <a href="https://scorecard.dev/viewer/?uri=github.com/fulgas/claude-a2a"><img alt="OpenSSF Scorecard" src="https://api.scorecard.dev/projects/github.com/fulgas/claude-a2a/badge"></a>
</p>

Documentation: **[fulgas.github.io/claude-a2a](https://fulgas.github.io/claude-a2a/)**

A Claude Code plugin that speaks the [A2A protocol](https://a2a-protocol.org) in both directions:

- **Client.** Claude gets tools to call remote A2A agents over JSON-RPC (HTTP + SSE streaming), HTTP+JSON or gRPC.
- **Server.** `/a2a-serve` exposes your running session as an A2A agent on all three transports. By default each incoming task arrives as a prompt in your conversation, and the reply goes back as the task's answer, with any files Claude writes to the task's outbox as artifacts of their own. It can instead run in a subagent, with a fresh context or a copy of your conversation (`taskMode`).

## Install

```
/plugin marketplace add fulgas/claude-a2a
/plugin install a2a@claude-a2a
```

This installs the latest release. To run `main` instead, while developing: `just build`, then `claude --plugin-dir /path/to/claude-a2a`.

Requires Node 20+ on `PATH`. Each release ships the bridge prebuilt in `dist/`, so there is no `npm install` step.

## Client tools

| Tool | Does |
| --- | --- |
| `mcp__a2a__card` | Fetches an agent card from a base URL: the extended card when the saved credentials can sign in, and whether its signature verified |
| `mcp__a2a__send` | Sends a message and streams progress until the task settles. `contextId` continues a conversation, `taskId` answers an `input-required` task |
| `mcp__a2a__get_task` | Returns a task's state and artifacts |
| `mcp__a2a__cancel_task` | Cancels a task |

Every tool takes `transport` (`jsonrpc` \| `rest` \| `grpc`; the default is the agent card's preference). Credentials come from the saved client options or the environment (see [Authentication](#authentication)); `apiKey` and `token` override them for one call, but anything passed that way lands in the transcript.

## Server

```
/a2a-serve [--port 41241] [--grpc-port 41242] [--transports all|http|grpc] [--host 127.0.0.1] [--public-host NAME]
           [--api-key K] [--oidc-issuer URL --oidc-audience AUD [--required-scopes "S1 S2"]]
           [--tls-cert PEM --tls-key PEM [--tls-client-ca PEM]] [--card-signing-key PEM|JWK]
           [--max-concurrent-tasks 4] [--tasks-per-minute 30] [--auth-failures-per-minute 20] [--name N]
           [--task-mode inline|subagent|fork]
/a2a-stop
```

| Transport | Endpoint |
| --- | --- |
| Agent card | `http://HOST:PORT/.well-known/agent-card.json` |
| Card signing keys | `http://HOST:PORT/.well-known/jwks.json`, with `cardSigningKey` |
| JSON-RPC + SSE | `http://HOST:PORT/a2a/jsonrpc` |
| HTTP+JSON | `http://HOST:PORT/a2a/rest` |
| gRPC | `HOST:GRPC_PORT` |

With `tlsCert` and `tlsKey`, every one of them is served over TLS (`https://`); the card then names gRPC as `https://HOST:GRPC_PORT`.

### Saved settings

Set defaults in `/plugin`, under the plugin's options, or in `settings.json`:

```json
{
  "pluginConfigs": {
    "a2a@claude-a2a": {
      "options": { "port": 9300, "grpcPort": 9301, "host": "127.0.0.1", "name": "My Claude", "autoServe": true }
    }
  }
}
```

| Option | Default | |
| --- | --- | --- |
| `port` | `41241` | HTTP port (card, JSON-RPC + SSE, HTTP+JSON) |
| `grpcPort` | `41242` | gRPC port |
| `transports` | `all` | `all`, `http` (JSON-RPC + HTTP+JSON) or `grpc`. In `grpc` mode the HTTP port serves only the agent card, which clients need to find the gRPC endpoint |
| `host` | `127.0.0.1` | Bind address. Anything else requires `apiKey`, `oidcIssuer` or `tlsClientCa` |
| `publicHost` | the bind address | The host name the agent card gives callers, when they reach the server by another: `host.docker.internal` for a caller in Docker, with `host` `0.0.0.0` |
| `name` | `Claude Code` | Agent name in the card |
| `taskMode` | `inline` | Where a task runs: `inline`, a prompt in this conversation, one at a time; `subagent`, a subagent with a fresh context; `fork`, a subagent that starts with a copy of this conversation |
| `apiKey` | empty | API key callers may send in `X-API-Key`. Sensitive |
| `oidcIssuer` | empty | OpenID Connect or OAuth 2.0 issuer whose JWTs callers may send as `Authorization: Bearer` |
| `oidcAudience` | empty | The `aud` those JWTs must carry. Required with `oidcIssuer` |
| `requiredScopes` | empty | Scopes those JWTs must all carry, separated by spaces |
| `tlsCert`, `tlsKey` | empty | PEM files. Both ports serve TLS |
| `tlsClientCa` | empty | PEM file. Every connection must present a client certificate it signed (mutual TLS), as well as any other credential |
| `cardSigningKey` | empty | Private key file (PEM or JWK; EC, Ed25519 or RSA) that signs the agent card |
| `maxConcurrentTasks` | `4` | Incoming tasks that run at once; one more fails as busy. `0`: no limit |
| `tasksPerMinute` | `30` | Tasks one caller may start in a minute. `0`: no limit |
| `authFailuresPerMinute` | `20` | Failed sign-ins a client may make in a minute before it is refused (HTTP 429). `0`: no limit |
| `cardExtensions` | empty | JSON file holding an array of A2A extensions the card declares, each `{uri, description?, required?, params?}`. Checked at start; declared beside Secure Passport, each once, and signed with the card |
| `inputModes` | `text/plain,application/json` | Media types a caller may send, separated by commas: `text/plain` for text, `application/json` for data, and a file's own type, such as `image/png` or `image/*`. The card declares them, and any other part is refused with `ContentTypeNotSupportedError` before Claude sees it. `*/*` takes any file: only for callers you trust. |
| `taskProgress` | `summary` | What a caller sees while a task runs: `summary`, `full` or `off`. See **Progress** below. |
| `fetchUrlHosts` | empty | Hosts for links, as exact `host[:port]` values separated by commas, such as `s3.internal:9000`. A `url` part on one of them is downloaded into the task's inbox, and a caller may have outbox files uploaded to PUT URLs on them. Empty: links stay text. See **Links** below. |
| `maxRequestMiB` | `16` | MiB in one request, on every transport; a larger one is refused (HTTP 413, gRPC `RESOURCE_EXHAUSTED`) |
| `outboxMaxFiles` | `15` | Files a task may answer with from its outbox |
| `outboxMaxFileMiB` | `32` | MiB in one outbox file; sent in base64, about a third more on the wire |
| `outboxMaxTotalMiB` | `90` | MiB in a task's outbox, all files together |
| `autoServe` | `false` | Start the server when a session starts |
| `clientApiKey` | `$A2A_API_KEY` | API key sent to agents whose card asks for one. Sensitive |
| `oauthClientId`, `oauthClientSecret` | `$A2A_OAUTH_CLIENT_ID`, `$A2A_OAUTH_CLIENT_SECRET` | OAuth2 client for the client-credentials grant. The secret is sensitive |
| `oauthScope`, `oauthAudience` | `$A2A_OAUTH_SCOPE`, `$A2A_OAUTH_AUDIENCE` | Scope and audience to ask the token endpoint for, besides the scopes the card names |
| `oauthRedirectPort` | `0` | Loopback port for the browser sign-in, for providers that need the exact redirect URI registered. `0`: any free port |
| `clientUsername`, `clientPassword` | `$A2A_HTTP_USERNAME`, `$A2A_HTTP_PASSWORD` | For agents that ask for HTTP Basic. The password is sensitive |
| `clientTlsCa` | `$A2A_TLS_CA` | PEM file of the CA to trust instead of the system's |
| `clientTlsCert`, `clientTlsKey` | `$A2A_TLS_CERT`, `$A2A_TLS_KEY` | PEM files of the client certificate, for agents that ask for mutual TLS |
| `trustedCardKeys` | `$A2A_CARD_JWKS` | Key set (URL or file) that agent card signatures must verify against |
| `requireSignedCards` | `false` | Refuse agents whose card is not signed |

Sensitive options are kept in secure storage when set through `/plugin`.

Flags typed after `/a2a-serve` override the saved values for that run. Secrets reach the bridge through its environment, never on the command line.

## Authentication

The plugin covers the security of the [A2A specification](https://a2a-protocol.org/latest/specification/): every security scheme, TLS, signed agent cards and the extended agent card. The only parts it leaves out are the implicit and password OAuth flows, which the specification deprecates.

**Server.** Incoming tasks run with this session's tools and permissions, so the server binds to `127.0.0.1` by default and refuses any other host unless at least one of these is set. With an API key and an issuer both set, either one lets a caller in:

- **API key:** callers send `X-API-Key: <key>` (gRPC: `x-api-key` metadata).
- **OpenID Connect / OAuth 2.0 JWT:** callers send `Authorization: Bearer <jwt>` from your identity provider. At start the server reads the issuer's discovery document (or its OAuth 2.0 metadata, RFC 8414) and key set, then checks each token's signature (asymmetric algorithms only), `iss`, `aud`, `exp` and `requiredScopes`. The token's `sub` names the caller in the task's toast; a machine-to-machine token without one is named by its client (`azp` or `client_id`), and an exchanged one as `sub via act.sub`.
- **Relayed callers:** a gateway in front of callers (such as an AG-UI server) calls with its own token, so the token names the gateway. With an issuer set, the card declares the [Secure Passport v1](https://github.com/a2aproject/a2a-samples/blob/main/extensions/secure-passport/v1/spec.md) extension (optional, state key `onBehalfOf`), and the gateway may name the caller it relays for in the message's metadata under the extension's URI: `{"clientId": "alva", "state": {"onBehalfOf": {"sub": "joao", "verified": true}}}`. The task is then shown as `joao via alva`, or `… (unverified)`, and the response's `A2A-Extensions` echoes the extension; but only when `clientId` is the client the token names (`azp` or `client_id`) and `sub` is a plain name, since it goes into the prompt. Otherwise the passport is ignored. It is the gateway's word, not proof: limits and access stay on the token.
- **Mutual TLS:** with `tlsClientCa`, every connection must present a client certificate that CA signed. It goes with any other credential that is on; alone, the certificate's CN names the caller.

The agent card advertises whichever schemes are on, and stays public, so clients can learn what to send. A refusal is a 401 with `WWW-Authenticate` challenges, or a 403 for a token without a required scope, with a JSON error body: `application/a2a+json` over REST, a JSON-RPC error over JSON-RPC. With `cardSigningKey`, the card is signed, and its public key is served at `/.well-known/jwks.json`. A signed-in caller gets the extended agent card, which adds the limits it will meet.

**What it takes.** A caller may send the media types `inputModes` names, `text/plain` and `application/json` by default: text and data, and no files. The card declares them, and a part of any other type is refused with `ContentTypeNotSupportedError` on every transport, before a task starts. To take files, name their types, such as `image/*,application/pdf`; `*/*` takes any file, so keep it for callers you trust.

**Earlier tasks.** A message that names earlier tasks in `referenceTaskIds` gets each one ahead of it in the prompt: what that task asked and its answer. A follow-up thus sees the task it refines in every `taskMode`, while `contextId` alone carries no memory.

| A named task | Comes in? |
| --- | --- |
| This caller's, on this agent | Yes: what it asked and its `answer` |
| Another caller's | No, left out. Callers who share one `apiKey` are one caller: give each an identity of its own (OIDC or a client certificate) to keep them apart |
| Run by another agent | No: a session serves one agent, and each agent keeps its own tasks. Send what it answered in the message instead |
| Run before the server restarted | No: tasks are kept in memory until the server stops |
| Still running | As a task with no answer yet |
| The tasks it named in turn, and the rest of its context | No: only the tasks the message names |
| Its files, and how it got to its answer | No: only what it asked and its `answer` |

Each named task adds its text to the prompt, and so to what the task costs; a large part goes to the inbox as a file, as any part does. The `send` tool does not name earlier tasks yet; only other clients do.

**Large requests.** A text or data part over 64 KiB, and any part of bytes, does not enter the prompt: the bridge writes it to the task's inbox, `$TMPDIR/a2a-inbox-<random>/<random>/` (`/tmp` when `TMPDIR` is unset), as a read-only file, and the prompt names it in one line, such as `[part 2: data, 9.0 MiB, in /tmp/a2a-inbox-…/part-2.json]`. A data part's file holds its JSON as sent. Claude reads it with its tools (a settings.json rule such as `Read(//tmp/a2a-inbox-*/**)` allows that). The inbox is removed once the task is answered.

**Answering with files.** Each task's prompt names an outbox folder of its own, at `$TMPDIR/a2a-outbox-<random>/<random>/` (`/tmp` when `TMPDIR` is unset): a settings.json rule such as `Edit(//tmp/a2a-outbox-*/**)` can allow writing there and nowhere else (Claude Code grants its file-writing tools, `Write` included, by `Edit` rules; a `Write(...)` rule is refused under `dontAsk`). Every file Claude writes directly in it goes back as an artifact named after the file without its extension: a `.json` file must hold one JSON object and is sent as data (`pheme.plan.v1.json` becomes the data artifact `pheme.plan.v1`), any other file as bytes with its media type (`poster.jpg` becomes `poster`, `image/jpeg`). The text answer follows, as the artifact `answer`. Links, folders, and more than `outboxMaxFiles` files (15), a file over `outboxMaxFileMiB` (32) or over `outboxMaxTotalMiB` in all (90) fail the task. The outbox is removed once the task is answered.

**Links.** With hosts in `fetchUrlHosts`, files can travel as links to the caller's own store, such as S3 presigned URLs, instead of as bytes in the message.

- **In:** a `url` part on a listed host is downloaded into the task's inbox before Claude runs it, as a read-only file named after its `filename` (or `part-<n>.bin`), and the prompt names it as it names a part of bytes: `[part 1: video/mp4, 48.0 MiB, in /tmp/a2a-inbox-…/part-1-clip.mp4]`. Only `http` and `https`, no redirects, up to 1024 MiB each, 4096 MiB for one task, and 10 minutes, streamed to disk. A failed download fails the task before Claude runs it, naming the part and the host. A `url` part on any other host stays text, as before. Its media type must still be one `inputModes` takes.
- **Out:** the [outbox upload extension](docs/extensions/outbox-upload-v1.md), declared on the card, lets a message map outbox file names to presigned PUT URLs on listed hosts. Each mapped file is uploaded when the task completes and answered as a `url` part with its `filename`, media type, and sha256 and size in its metadata. A failed upload, or a mapped file the task did not write, fails the task. A cancel stops a download or upload under way.
- **Secrets:** a presigned URL's query is a credential. No failure reason and no log line holds a URL: they name the part or file and the host. Each download and upload is logged to stderr with its size, sha256 and duration.
- **SSRF:** the server fetches and uploads only to the hosts listed, so a caller cannot make it reach anything else by name. A URL matches on its host name and port as the URL parser reads them: `s3.internal:9000` matches only port 9000, and `s3.internal` alone means port 80 for http and 443 for https. A listed URL with a user or password is refused. It does not check what a listed name resolves to: whoever controls a listed host's DNS can point it anywhere (DNS rebinding is out of scope). List only hosts you control.

**Running as a service.** An agent that runs unattended, in a container for one, needs:
- the `Agent` tool allowed, never in `permissions.deny`, when `taskMode` is `subagent` or `fork`: each task starts a subagent, and without the tool every task fails;
- `Read` on the inbox and `Edit` on the outbox, as above, when its tasks send or get files;
- `CLAUDE_CONFIG_DIR` set to a folder that persists (`/home/agent/.claude`, say) when only that folder is kept: Claude Code keeps its first-run state in `~/.claude.json`, outside `~/.claude`, unless `CLAUDE_CONFIG_DIR` puts it inside.

**Running under managed settings.** With `allowManagedHooksOnly` in managed settings, so that nothing the agent writes can add a hook, the plugin starts only when Claude Code counts it as the organization's: loaded with `--plugin-dir`, it is skipped (`hooks module a2a@inline not loaded`), and the server never starts. Install it from a marketplace directory that only root can write, which lists the plugin by a relative path, so Claude Code loads it in place:

```text
/opt/acme/claude-plugins/
├── .claude-plugin/marketplace.json
└── plugins/a2a/          git clone --branch vX.Y.Z https://github.com/fulgas/claude-a2a.git
```

```json
{ "name": "acme-plugins", "owner": { "name": "Acme" }, "plugins": [{ "name": "a2a", "source": "./plugins/a2a" }] }
```

Then, in `managed-settings.json`, declare that marketplace, enable the plugin, and give it its options:

```json
{
  "allowManagedHooksOnly": true,
  "allowManagedPermissionRulesOnly": true,
  "disableSideloadFlags": true,
  "strictPluginOnlyCustomization": true,
  "strictKnownMarketplaces": [{ "source": "directory", "path": "/opt/acme/claude-plugins" }],
  "autoMemoryEnabled": false,
  "claudeMdExcludes": ["/home/agent/.claude/**"],
  "extraKnownMarketplaces": {
    "acme-plugins": { "source": { "source": "directory", "path": "/opt/acme/claude-plugins" } }
  },
  "enabledPlugins": { "a2a@acme-plugins": true },
  "pluginConfigs": { "a2a@acme-plugins": { "options": { "autoServe": true, "publicHost": "agent.example" } } }
}
```

- The managed `pluginConfigs` entry is then the plugin's only source of options, for the server and the client tools alike: an option it leaves out takes its default, whatever a user `settings.json` or a stored credential says, so nothing written to the config folder can add an API key beside OIDC, raise a limit, or turn off `requireSignedCards`. Name every option the plugin needs there; an `apiKey` put there is readable by anyone who can read the managed file, so prefer OIDC.
- With `allowManagedPermissionRulesOnly`, the rules this section lists (`Agent`, `Read` on the inbox, `Edit` on the outbox) go in the managed `permissions` too.
- `disableSideloadFlags` makes Claude Code refuse `--plugin-dir`, so a script cannot load a plugin of its own.
- The hook settings alone leave a writable `~/.claude` able to reach the model. Each of the other keys closes one way:
  - `strictPluginOnlyCustomization` blocks skills, agents and MCP servers from `~/.claude/skills`, `~/.claude/agents` and settings files;
  - `strictKnownMarketplaces` blocks any marketplace but yours, so a plugin enabled in the user's `settings.json` cannot start its MCP server or add skills;
  - `autoMemoryEnabled: false` stops Claude reading auto memory (`MEMORY.md`);
  - `claudeMdExcludes` skips the `CLAUDE.md` and rules files under the agent's config folder.
- The debug log says `hooks module a2a@acme-plugins loaded` once it works.

This was checked with Claude Code 2.1.322: a hook and permissions planted in the user's `settings.json` did not apply, and no planted marketplace, skill, agent, memory or `CLAUDE.md` text reached the model, while the card was still served. From 2.1.324, a GitHub marketplace can count as the organization's too, when managed settings also list the plugin in `prependPlugins` with `sec-default@builtin`. Claude Code's [mods admin guide](https://code.claude.com/docs/en/plugins/mods/admin) has the conditions.

**Where tasks run.** With `taskMode` `inline` (the default), a task is a prompt in your conversation: you see it and its answer in the transcript, it waits until your own turn ends, and Claude answers it with everything the conversation holds. `fork` gives a subagent a copy of the conversation; `subagent` gives it none. **With `inline` or `fork`, anyone allowed to send tasks can ask for what is in your conversation**, pasted secrets included: use `subagent` when callers should not see it.

**Limits.** Each task runs Claude on your tokens, so the server caps them: `maxConcurrentTasks` at once, and `tasksPerMinute` per caller (an API key, a JWT subject, or anonymous). A task over a limit fails at once, before any subagent starts, with a status that says which. A client that keeps failing to sign in is refused for the rest of the minute after `authFailuresPerMinute` attempts, so a key cannot be guessed.

**Progress.** While a task runs, the server tells its caller what Claude is doing, as working status updates, as `taskProgress` says:

| `taskProgress` | A caller sees |
| --- | --- |
| `summary` (default) | At most one line a second, the steps of that second joined with ` · `, up to 300 characters: the text Claude writes between tool calls, cut to 200 characters, and each tool by name: for `Bash` the program it runs (`Bash: cargo`), for `Read`, `Write` and `Edit` the file's name (`Read main.rs`). Never a tool's input or output, nor Claude's thinking. A URL loses its query, which can hold a presigned link's signature. |
| `full` | Every step as it happens, one status each: a line, as above, and the step whole as a data part of type `application/json`: `{"kind": "thinking" \| "text", "text"}`, `{"kind": "tool_call", "tool", "input"}` or `{"kind": "tool_result", "tool", "output", "error"}`, thinking, tool input and output in full up to 1 MiB each, cut beyond that with a note of how much was left out (an input over 1 MiB becomes `{"truncated": "<its JSON, cut>"}`). |
| `off` | Nothing until the task ends. |

A data part on a working status whose `kind` is `thinking`, `text`, `tool_call` or `tool_result` is a step of the task, in the shape above; A2A defines no step of its own, so this shape is claude-a2a's. `full` hands a caller everything Claude reads and runs during the task: file contents, command output, any secret among them, and in `inline` mode what the conversation holds. Use it only for callers you trust with all of that. The steps are those of the task's turn or subagent, of any subagent it starts in turn, and of the tools the API runs itself (such as the advisor), which have no result step. Whatever the mode, the steps come before the answer, and none after a task ends.

**Background work.** A task's turn may end only to wait for work it started in the background, a command run with `run_in_background` or a monitor. In `subagent` and `fork` mode the task stays open then: no answer yet, its outbox kept, its progress still reported, until the subagent wakes, finishes and ends a turn with nothing left running, which answers it. A task that never wakes stays open until its caller cancels it. In `inline` mode the turn the work wakes cannot be told from the person's, so a task whose turn ends with work still running fails with `the agent ended its turn with N background tasks still running`.

**Health.** After every turn the person didn't stop, the plugin tells the server whether Claude answered. A turn without an answer makes the server refuse new tasks, until a turn answers or for 60 seconds, with `not ready: <reason>`: 503 over HTTP, `UNAVAILABLE` over gRPC. When an API error ended the turn, the reason names the kind Claude Code gave it, such as `(rate_limit)`, `(overloaded)` or `(billing_error)`, never the error's text; a failed task's status says the same. The first two may clear on their own; an authentication or billing error will not. A gateway can read that refusal to mark the agent down. A container's health check can fetch the agent card, which is public.

**Client.** The tools read the remote agent's card, check its signature, and meet one of its security requirements, preferring one that needs no person. An agent whose card asks for nothing gets no credential.

- **API key** in the header, cookie or query parameter the card names, from `clientApiKey` or `$A2A_API_KEY`
- **HTTP Bearer** with `$A2A_TOKEN`, or **HTTP Basic** with `clientUsername` and `clientPassword`
- **OAuth 2.0 and OpenID Connect:** `$A2A_TOKEN` as given, or a token from the client-credentials grant (with `oauthClientSecret`), the device-code flow, or the browser authorization-code flow with PKCE (for a public client, with only `oauthClientId`). The endpoints come from the card's flow, its `oauth2MetadataUrl` or its OpenID Connect discovery document, and the scopes from the card's requirement. A sign-in shows its URL and code as a notice and a toast, and the call waits for it. Tokens are kept in memory for the session and refreshed, so you sign in once.
- **Mutual TLS** with `clientTlsCert` and `clientTlsKey`

Without `tlsCert`, the server is plaintext: set it, or put a TLS proxy in front, before exposing the server beyond your machine, or a token can be read on the wire. gRPC over TLS needs a DNS name as the host, as Node refuses an IP address as the TLS server name.

## How it works

The plugin's hooks module can't open sockets, so a Node bridge (`dist/a2a.mjs`, built on [`@a2a-js/sdk`](https://github.com/a2aproject/a2a-js)) speaks the wire protocols. Each incoming task runs where `taskMode` says: in your conversation, or in a subagent. [docs/architecture.md](docs/architecture.md) has the full picture: arc42 sections, C4 diagrams and sequence diagrams.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Report vulnerabilities privately, as [SECURITY.md](SECURITY.md) says.

## License

Licensed under either of [Apache License, Version 2.0](LICENSE-APACHE) or [MIT license](LICENSE-MIT), at your option.
