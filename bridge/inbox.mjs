// A task's inbox: the folder an incoming message's large parts are written to, so they reach the task as files and
// stay out of the prompt. Text and data up to INLINE_BYTES stay inline; larger ones, and all bytes, become files the
// prompt names, one line each. Files are written once and read-only (0400). A url part on a host the server lists
// is downloaded into the inbox like a part of bytes; any other url stays text.
import { createHash } from 'node:crypto'
import { createWriteStream, writeFileSync } from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import { basename, join } from 'node:path'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'

export const INLINE_BYTES = 64 * 1024
const MiB = 1024 * 1024
// What url parts may download: from the hosts listed (urlHostList's), at most maxMiB each and totalMiB for one
// task, each within timeoutMs. No hosts: nothing is downloaded.
export const FETCH_DEFAULTS = { hosts: [], maxMiB: 1024, totalMiB: 4096, timeoutMs: 10 * 60_000, log: () => {} }

const size = bytes =>
  bytes < 1024
    ? `${bytes} B`
    : bytes < 1024 * 1024
      ? `${(bytes / 1024).toFixed(1)} KiB`
      : `${(bytes / 1024 / 1024).toFixed(1)} MiB`

// A caller's file name, kept to one plain name inside the inbox.
const safe = filename =>
  basename(filename ?? '')
    .replace(/[^A-Za-z0-9._-]/g, '_')
    .replace(/^\.+/, '')
    .slice(0, 100)

/**
 * The hosts `--fetch-url-hosts` lists, separated by commas: each an exact host[:port] as a URL spells it (lower case,
 * punycode, IPv6 in brackets and compressed), as { hostname, port }. A host without a port stands for the scheme's
 * own (80 for http, 443 for https). Throws on anything else: a user, a path, a Unicode name, a port out of range.
 */
export function urlHostList(value = '') {
  return value
    .split(',')
    .map(entry => entry.trim())
    .filter(Boolean)
    .map(entry => {
      const wrong = () => new Error(`--fetch-url-hosts: "${entry}" is not a host[:port]`)
      const [, host, port] = /^(\[[^\]]*\]|[^:[\]]+)(?::(\d{1,5}))?$/.exec(entry) ?? []
      if (!host || !URL.canParse(`http://${host}`)) throw wrong()
      const { hostname } = new URL(`http://${host}`)
      if (hostname !== host.toLowerCase() || (port && !(Number(port) >= 1 && Number(port) <= 65535))) throw wrong()
      return { hostname, port: port ? Number(port) : undefined }
    })
}

const ownPort = url => Number(url.port || (url.protocol === 'https:' ? 443 : 80))

/**
 * `value` as a URL to download or upload to, when it is http or https on a listed host: the same host name, and the
 * port the host lists or, listed without one, the scheme's own. Throws when such a URL carries a user or password,
 * which would go out as Basic credentials.
 */
export function listedUrl(value, hosts) {
  if (!URL.canParse(value)) return undefined
  const url = new URL(value)
  if (!['http:', 'https:'].includes(url.protocol)) return undefined
  const port = ownPort(url)
  const listed = hosts.some(
    h => h.hostname === url.hostname && (h.port ?? (url.protocol === 'https:' ? 443 : 80)) === port,
  )
  if (!listed) return undefined
  if (url.username || url.password) throw new Error('a link to a listed host may not carry a user or password')
  return url
}

/**
 * Calls `request` with an http(s) request for `url`, no redirects followed, and `timeoutMs` for all of it; `signal`
 * (a cancel) stops it too.
 */
export async function exchange(url, timeoutMs, request, signal) {
  const timeout = AbortSignal.timeout(timeoutMs)
  const stop = signal ? AbortSignal.any([timeout, signal]) : timeout
  try {
    return await request((options, onResponse) =>
      (url.protocol === 'https:' ? https : http).request(url, { ...options, signal: stop }, onResponse),
    )
  } catch (err) {
    // Only the reason: a node error's message can carry the address, and a presigned URL's query is a secret.
    if (signal?.aborted) throw new Error('canceled')
    throw new Error(timeout.aborted ? 'timed out' : (err.why ?? err.code ?? 'the connection failed'))
  }
}

const failure = why => Object.assign(new Error(why), { why })

// Streams `url` into a new read-only file at `path`, up to `max` bytes, which `over` names; returns its size and
// sha256.
async function download(url, path, max, over, { timeoutMs, signal }) {
  return exchange(
    url,
    timeoutMs,
    async request => {
      const res = await new Promise((resolve, reject) => request({ method: 'GET' }, resolve).on('error', reject).end())
      // A refusal's body is not read: the connection goes at once.
      if (res.statusCode !== 200) {
        res.destroy()
        throw failure(`HTTP ${res.statusCode}`)
      }
      if (Number(res.headers['content-length']) > max) {
        res.destroy()
        throw failure(over)
      }
      const hash = createHash('sha256')
      let bytes = 0
      const count = new Transform({
        transform(chunk, _, next) {
          bytes += chunk.length
          if (bytes > max) return next(failure(over))
          hash.update(chunk)
          next(null, chunk)
        },
      })
      await pipeline(res, count, createWriteStream(path, { mode: 0o400, flags: 'wx' }))
      return { size: bytes, sha256: hash.digest('hex') }
    },
    signal,
  )
}

/**
 * Writes `parts`' large ones into `dir`, downloading each url on a listed host, and returns the prompt text: small
 * parts inline, a line for each file. Throws why a download failed, naming the part and the host, never the URL.
 */
export async function writeInbox(dir, parts = [], fetching = {}) {
  const fetchOptions = { ...FETCH_DEFAULTS, ...fetching }
  const lines = []
  let downloaded = 0
  for (const [i, part] of parts.entries()) {
    const n = i + 1
    const c = part.content
    if (!c) continue
    const fileName = () => {
      const name = safe(part.filename)
      return name ? `part-${n}-${name}` : `part-${n}.bin`
    }
    const line = (path, bytes, kind) => `[part ${n}: ${kind}, ${size(bytes)}, in ${path}]`
    const file = (name, bytes, kind) => {
      const path = join(dir, name)
      writeFileSync(path, bytes, { mode: 0o400, flag: 'wx' })
      return line(path, bytes.length, kind)
    }
    if (c.$case === 'url') {
      let url
      try {
        url = listedUrl(c.value, fetchOptions.hosts)
      } catch (err) {
        throw new Error(`part ${n}: ${err.message}`)
      }
      if (!url) {
        lines.push(c.value)
        continue
      }
      const path = join(dir, fileName())
      const started = Date.now()
      // Each download is capped at maxMiB, and all of a task's at totalMiB: the smaller of the two is what is left.
      const left = fetchOptions.totalMiB * MiB - downloaded
      const [max, over] =
        left < fetchOptions.maxMiB * MiB
          ? [left, `over ${fetchOptions.totalMiB} MiB for the task's downloads in all`]
          : [fetchOptions.maxMiB * MiB, `over ${fetchOptions.maxMiB} MiB`]
      const got = await download(url, path, max, over, fetchOptions).catch(err => {
        throw new Error(`part ${n}: the download from ${url.host} failed: ${err.message}`)
      })
      downloaded += got.size
      fetchOptions.log({ event: 'download', part: n, ...got, durationMs: Date.now() - started })
      lines.push(line(path, got.size, part.mediaType || 'application/octet-stream'))
      continue
    }
    if (c.$case === 'raw') {
      lines.push(file(fileName(), c.value, part.mediaType || 'application/octet-stream'))
      continue
    }
    const value = c.$case === 'data' ? JSON.stringify(c.value) : c.value
    const bytes = Buffer.from(value, 'utf8')
    if (bytes.length <= INLINE_BYTES) lines.push(value)
    else lines.push(c.$case === 'data' ? file(`part-${n}.json`, bytes, 'data') : file(`part-${n}.txt`, bytes, 'text'))
  }
  return lines.filter(Boolean).join('\n')
}
