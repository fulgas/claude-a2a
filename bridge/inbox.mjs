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
// What a url part may download: the hosts listed (host[:port], as a URL's host names them), at most maxMiB each,
// within timeoutMs. No hosts: nothing is downloaded.
export const FETCH_DEFAULTS = { hosts: [], maxMiB: 1024, timeoutMs: 10 * 60_000, log: () => {} }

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

/** `value` as a URL to download, when it is http or https on a listed host. */
export function listedUrl(value, hosts) {
  if (!URL.canParse(value)) return undefined
  const url = new URL(value)
  return ['http:', 'https:'].includes(url.protocol) && hosts.includes(url.host) ? url : undefined
}

/** Calls `request` with an http(s) request for `url`, no redirects followed, and `timeoutMs` for all of it. */
export async function exchange(url, timeoutMs, request) {
  const signal = AbortSignal.timeout(timeoutMs)
  try {
    return await request((options, onResponse) =>
      (url.protocol === 'https:' ? https : http).request(url, { ...options, signal }, onResponse),
    )
  } catch (err) {
    // Only the reason: a node error's message can carry the address, and a presigned URL's query is a secret.
    throw new Error(signal.aborted ? 'timed out' : (err.why ?? err.code ?? 'the connection failed'))
  }
}

const failure = why => Object.assign(new Error(why), { why })

// Streams `url` into a new read-only file at `path`, up to maxMiB; returns its size and sha256.
async function download(url, path, { maxMiB, timeoutMs }) {
  const max = maxMiB * 1024 * 1024
  return exchange(url, timeoutMs, async request => {
    const res = await new Promise((resolve, reject) => request({ method: 'GET' }, resolve).on('error', reject).end())
    if (res.statusCode !== 200) {
      res.resume()
      throw failure(`HTTP ${res.statusCode}`)
    }
    if (Number(res.headers['content-length']) > max) {
      res.destroy()
      throw failure(`over ${maxMiB} MiB`)
    }
    const hash = createHash('sha256')
    let bytes = 0
    const count = new Transform({
      transform(chunk, _, next) {
        bytes += chunk.length
        if (bytes > max) return next(failure(`over ${maxMiB} MiB`))
        hash.update(chunk)
        next(null, chunk)
      },
    })
    await pipeline(res, count, createWriteStream(path, { mode: 0o400, flags: 'wx' }))
    return { size: bytes, sha256: hash.digest('hex') }
  })
}

/**
 * Writes `parts`' large ones into `dir`, downloading each url on a listed host, and returns the prompt text: small
 * parts inline, a line for each file. Throws why a download failed, naming the part and the host, never the URL.
 */
export async function writeInbox(dir, parts = [], fetching = {}) {
  const fetchOptions = { ...FETCH_DEFAULTS, ...fetching }
  const lines = []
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
      const url = listedUrl(c.value, fetchOptions.hosts)
      if (!url) {
        lines.push(c.value)
        continue
      }
      const path = join(dir, fileName())
      const started = Date.now()
      const got = await download(url, path, fetchOptions).catch(err => {
        throw new Error(`part ${n}: the download from ${url.host} failed: ${err.message}`)
      })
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
