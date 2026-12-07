// A task's outbox: the folder a task leaves files in, read into named artifacts when it is answered. Each regular file
// directly in it is one artifact named after the file without its extension: a .json file holds one JSON object and
// becomes a data part, any other file a file part of its bytes. Anything else in the folder fails the task. A file
// the caller gave a PUT URL for, through the outbox upload extension, is uploaded there instead, and answered with a
// url part.
import { createHash } from 'node:crypto'
import {
  closeSync,
  constants,
  createReadStream,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
} from 'node:fs'
import { extname, join, parse } from 'node:path'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'

import { exchange, listedUrl } from './inbox.mjs'

// The outbox upload extension (v1), by the URI of its specification in this repository.
export const UPLOAD_EXTENSION = 'https://github.com/fulgas/claude-a2a/blob/main/docs/extensions/outbox-upload-v1.md'

// The defaults fit a strict caller: 15 files and the text answer are 16 artifacts; 32 MiB in base64 stays under 44 MiB
// for one event; 90 MiB in all under 128 MiB for one stream. The server's options raise or lower them.
export const OUTBOX_LIMITS = { files: 15, fileMiB: 32, totalMiB: 90 }
const MiB = 1024 * 1024

const MEDIA_TYPES = {
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.srt': 'application/x-subrip',
  '.vtt': 'text/vtt',
  '.tar': 'application/x-tar',
  '.gz': 'application/gzip',
  '.zip': 'application/zip',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
}
// What the agent card says the agent can answer with.
export const OUTPUT_MODES = [
  ...new Set(['text/plain', 'application/json', ...Object.values(MEDIA_TYPES), 'application/octet-stream']),
]

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

/**
 * The artifacts in `dir`, as JSON for TaskArtifactUpdateEvent; throws why the outbox is refused. A file `uploads`
 * names is not read: its artifact holds `upload`, for `upload()`, and it counts against the number of files only.
 * A file `uploads` names that the outbox does not hold refuses it: the caller asked for it.
 */
export function readOutbox(dir, limits = OUTBOX_LIMITS, uploads = {}) {
  const files = readdirSync(dir)
  if (files.length > limits.files) throw new Error(`the outbox holds more than ${limits.files} files`)
  for (const file of Object.keys(uploads)) if (!files.includes(file)) throw new Error(`${file}: not in the outbox`)
  const names = new Set()
  let total = 0
  return files.map(file => {
    const path = join(dir, file)
    // lstat refuses a link before it is opened; O_NOFOLLOW and fstat refuse one swapped in after.
    if (!lstatSync(path).isFile()) throw new Error(`${file}: not a regular file`)
    const name = parse(file).name
    if (!NAME.test(name)) throw new Error(`${file}: not a valid artifact name`)
    if (names.has(name)) throw new Error(`two files are named ${name}`)
    names.add(name)
    if (Object.hasOwn(uploads, file)) return { name, upload: { file, path, ...uploads[file] } }
    const bytes = readRegular(path, file, limits.fileMiB)
    total += bytes.length
    if (total > limits.totalMiB * MiB) throw new Error(`the outbox holds over ${limits.totalMiB} MiB in all`)
    const ext = extname(file).toLowerCase()
    if (ext === '.json') return { name, parts: [{ data: jsonObject(bytes, file) }] }
    return {
      name,
      parts: [
        { raw: bytes.toString('base64'), filename: file, mediaType: MEDIA_TYPES[ext] ?? 'application/octet-stream' },
      ],
    }
  })
}

function readRegular(path, file, maxMiB) {
  const { fd, size } = openRegular(path, file)
  try {
    if (size > maxMiB * MiB) throw new Error(`${file}: over ${maxMiB} MiB`)
    return readFileSync(fd)
  } finally {
    closeSync(fd)
  }
}

// The file at `path` opened for reading, refused unless it is a regular file, and its size.
function openRegular(path, file) {
  let fd
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  } catch (err) {
    if (err.code === 'ELOOP') throw new Error(`${file}: not a regular file`)
    throw err
  }
  const stat = fstatSync(fd)
  if (!stat.isFile()) {
    closeSync(fd)
    throw new Error(`${file}: not a regular file`)
  }
  return { fd, size: stat.size }
}

const MEDIA_TYPE = /^[\w.+-]+\/[\w.+-]+$/
const OUTBOX_FILE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,254}$/

/**
 * The uploads a message asks for, under the extension's key in its metadata: a map from outbox file name to
 * {url, media_type?}, each url an http or https URL on a listed host. Throws why it is refused, never with a URL.
 */
export function uploadsFrom(value, hosts) {
  const wrong = why => new Error(`the outbox uploads are refused: ${why}`)
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw wrong('they must be an object')
  return Object.fromEntries(
    Object.entries(value).map(([file, entry]) => {
      if (!OUTBOX_FILE.test(file)) throw wrong(`${JSON.stringify(file.slice(0, 100))} is not an outbox file name`)
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw wrong(`${file}: must be an object`)
      let url
      try {
        url = typeof entry.url === 'string' ? listedUrl(entry.url, hosts) : undefined
      } catch (err) {
        throw wrong(`${file}: ${err.message}`)
      }
      if (!url) throw wrong(`${file}: the url is not an http or https URL on a listed host`)
      const mediaType = entry.media_type
      if (mediaType !== undefined && !(typeof mediaType === 'string' && MEDIA_TYPE.test(mediaType)))
        throw wrong(`${file}: media_type is not a media type`)
      return [file, { url, mediaType }]
    }),
  )
}

/**
 * Streams an outbox file to its PUT URL, with its media type and length, following no redirect, within `timeoutMs`;
 * returns its url part: the URL without its query, the file name, the media type, and its sha256 and size in the
 * part's metadata under the extension's key. Throws why, naming the file and the host, never the URL.
 */
export async function upload({ file, path, url, mediaType }, { timeoutMs, signal, log = () => {} }) {
  const type = mediaType ?? MEDIA_TYPES[extname(file).toLowerCase()] ?? 'application/octet-stream'
  const started = Date.now()
  const { fd, size } = openRegular(path, file)
  const hash = createHash('sha256')
  // What was sent, counted as it goes: the sha256 and size the reply names are those of these bytes.
  let sent = 0
  const digest = new Transform({
    transform(chunk, _, next) {
      sent += chunk.length
      hash.update(chunk)
      next(null, chunk)
    },
  })
  try {
    await exchange(
      url,
      timeoutMs,
      async request => {
        const put = request({ method: 'PUT', headers: { 'content-type': type, 'content-length': size } })
        const answered = new Promise((resolve, reject) => put.on('response', resolve).on('error', reject))
        // A store may answer, and refuse, before the body is sent: then its status is the reason.
        const piped = pipeline(createReadStream(null, { fd }), digest, put).then(
          () => undefined,
          err => err,
        )
        const res = await answered
        // A refusal ends the upload at once: the rest of the file is not sent, nor the answer's body read.
        if (res.statusCode < 200 || res.statusCode > 299) {
          res.destroy()
          put.destroy()
          throw Object.assign(new Error(`HTTP ${res.statusCode}`), { why: `HTTP ${res.statusCode}` })
        }
        res.resume()
        const failed = await piped
        if (failed) throw failed
      },
      signal,
    )
  } catch (err) {
    throw new Error(`${file}: the upload to ${url.host} failed: ${err.message}`)
  }
  const sha256 = hash.digest('hex')
  log({ event: 'upload', file, size: sent, sha256, durationMs: Date.now() - started })
  return {
    url: `${url.origin}${url.pathname}`,
    filename: file,
    mediaType: type,
    metadata: { [UPLOAD_EXTENSION]: { sha256, size: sent } },
  }
}

function jsonObject(bytes, file) {
  let value
  try {
    value = JSON.parse(bytes.toString('utf8'))
  } catch {
    value = undefined
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    throw new Error(`${file}: not one JSON object`)
  return value
}
