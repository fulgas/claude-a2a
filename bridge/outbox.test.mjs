// A task's outbox: the files a task leaves in its folder, read into named artifacts, and everything refused.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, test } from 'node:test'

import { urlHostList } from './inbox.mjs'
import { OUTBOX_LIMITS, readOutbox, UPLOAD_EXTENSION, upload, uploadsFrom } from './outbox.mjs'

const outbox = files => {
  const dir = mkdtempSync(join(tmpdir(), 'a2a-outbox-test-'))
  for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, name), content)
  return dir
}

describe('a task outbox', () => {
  test('is empty when the task leaves nothing', () => {
    assert.deepEqual(readOutbox(outbox({})), [])
  })

  test('a .json file is one data artifact, named without its extension', () => {
    const [artifact] = readOutbox(outbox({ 'pheme.plan.v1.json': '{"title":"x","beats":[1,2]}' }))
    assert.deepEqual(artifact, { name: 'pheme.plan.v1', parts: [{ data: { title: 'x', beats: [1, 2] } }] })
  })

  test('any other file is one file artifact, as bytes, with its name and media type', () => {
    const artifacts = readOutbox(outbox({ 'poster.jpg': Buffer.from([0xff, 0xd8, 0xff]), 'notes.bin': 'x' }))
    assert.deepEqual(
      artifacts.sort((a, b) => a.name.localeCompare(b.name)),
      [
        { name: 'notes', parts: [{ raw: 'eA==', filename: 'notes.bin', mediaType: 'application/octet-stream' }] },
        { name: 'poster', parts: [{ raw: '/9j/', filename: 'poster.jpg', mediaType: 'image/jpeg' }] },
      ],
    )
  })

  test('a .json file that is not one object fails the task', () => {
    for (const content of ['[1]', '"text"', 'null', '{"open":', '']) {
      assert.throws(() => readOutbox(outbox({ 'reply.json': content })), /reply\.json: not one JSON object/)
    }
  })

  test('a link, a folder or anything but a regular file fails the task', () => {
    const linked = outbox({ 'real.txt': 'x' })
    symlinkSync(join(linked, 'real.txt'), join(linked, 'link.txt'))
    assert.throws(() => readOutbox(linked), /link\.txt: not a regular file/)
    const nested = outbox({})
    mkdirSync(join(nested, 'sub'))
    assert.throws(() => readOutbox(nested), /sub: not a regular file/)
  })

  test('a name that is not one, or two files with one name, fails the task', () => {
    assert.throws(() => readOutbox(outbox({ '.hidden': 'x' })), /\.hidden: not a valid artifact name/)
    assert.throws(() => readOutbox(outbox({ 'reply.json': '{}', 'reply.txt': 'x' })), /two files are named reply/)
  })

  test('the limits default to 15 files, 32 MiB in one and 90 MiB in all', () => {
    assert.deepEqual(OUTBOX_LIMITS, { files: 15, fileMiB: 32, totalMiB: 90 })
  })

  test('more files, a bigger file or more bytes than the limits fail the task', () => {
    const limits = { files: 2, fileMiB: 1, totalMiB: 2 }
    const MiB = 1024 * 1024
    assert.throws(() => readOutbox(outbox({ 'a.txt': 'x', 'b.txt': 'x', 'c.txt': 'x' }), limits), /more than 2 files/)
    assert.throws(() => readOutbox(outbox({ 'big.bin': Buffer.alloc(MiB + 1) }), limits), /big\.bin: over 1 MiB/)
    const heavy = { 'a.bin': Buffer.alloc(MiB), 'b.bin': Buffer.alloc(MiB), 'c.json': '{}' }
    assert.throws(() => readOutbox(outbox(heavy), { ...limits, files: 3 }), /over 2 MiB in all/)
    assert.equal(readOutbox(outbox({ 'a.bin': Buffer.alloc(MiB), 'b.bin': Buffer.alloc(MiB) }), limits).length, 2)
  })
})

// A stand-in object store: a PUT to /ok is kept with its headers, /redirect sends elsewhere, /slow never answers,
// /refuse-early answers 403 at once and keeps reading, any other path is a 403.
async function store() {
  const puts = []
  // Resolves, with the bytes it got, when the connection of a PUT to /refuse-early closes: the uploader gave it up.
  let closed
  const refusedClosed = new Promise(resolve => (closed = resolve))
  const server = http.createServer((req, res) => {
    const path = new URL(req.url, 'http://x').pathname
    if (path === '/slow') return
    if (path === '/refuse-early') {
      let got = 0
      req.on('data', c => (got += c.length))
      req.on('close', () => closed(got))
      return res.writeHead(403).flushHeaders()
    }
    if (path === '/redirect') return res.writeHead(307, { location: '/ok' }).end()
    const chunks = []
    req.on('data', c => chunks.push(c))
    req.on('end', () => {
      if (path !== '/ok') return res.writeHead(403).end()
      puts.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks) })
      res.writeHead(200).end()
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  after(() => server.closeAllConnections() || server.close())
  return { host: `127.0.0.1:${server.address().port}`, puts, refusedClosed }
}

describe('outbox uploads', async () => {
  const { host, puts, refusedClosed } = await store()
  const secret = 'X-Amz-Signature=deadbeef'
  const at = path => `http://${host}${path}?${secret}`

  test('a file the uploads name is not read into the reply, and does not count against the size limits', () => {
    const dir = outbox({ 'video.mp4': Buffer.alloc(2 * 1024 * 1024), 'plan.json': '{}' })
    const limits = { files: 2, fileMiB: 1, totalMiB: 1 }
    const artifacts = readOutbox(dir, limits, { 'video.mp4': { url: new URL(at('/ok')), mediaType: 'video/mp4' } })
    const video = artifacts.find(a => a.name === 'video')
    assert.deepEqual(video.upload, {
      file: 'video.mp4',
      path: join(dir, 'video.mp4'),
      url: new URL(at('/ok')),
      mediaType: 'video/mp4',
    })
    assert.equal(video.parts, undefined)
  })

  test('a file the uploads name that the outbox does not hold refuses the outbox: the caller asked for it', () => {
    const dir = outbox({ 'notes.txt': 'x' })
    assert.throws(
      () => readOutbox(dir, OUTBOX_LIMITS, { 'video.mp4': { url: new URL(at('/ok')) } }),
      /^Error: video\.mp4: not in the outbox$/,
    )
  })

  test('streams the file with PUT and its media type, and answers with a url part, its sha256 and size', async () => {
    const body = Buffer.from('the video, as bytes')
    const dir = outbox({ 'video.mp4': body })
    const logged = []
    const [{ upload: entry }] = readOutbox(dir, OUTBOX_LIMITS, { 'video.mp4': { url: new URL(at('/ok')) } })
    const part = await upload(entry, { timeoutMs: 2000, log: e => logged.push(e) })
    const sha256 = createHash('sha256').update(body).digest('hex')
    assert.deepEqual(part, {
      url: `http://${host}/ok`,
      filename: 'video.mp4',
      mediaType: 'video/mp4',
      metadata: { [UPLOAD_EXTENSION]: { sha256, size: body.length } },
    })
    const put = puts.at(-1)
    assert.equal(put.method, 'PUT')
    assert.equal(put.url, `/ok?${secret}`)
    assert.equal(put.headers['content-type'], 'video/mp4')
    assert.equal(put.headers['content-length'], String(body.length))
    assert.deepEqual(put.body, body)
    const [{ durationMs, ...rest }] = logged
    assert.ok(durationMs >= 0)
    assert.deepEqual(rest, { event: 'upload', file: 'video.mp4', size: body.length, sha256 })
  })

  test('a refused, redirected or slow upload fails, naming the file and why, never the query', async () => {
    const dir = outbox({ 'video.mp4': 'x' })
    for (const [path, why] of [
      ['/missing', /^video\.mp4: the upload to 127\.0\.0\.1:\d+ failed: HTTP 403$/],
      ['/redirect', /^video\.mp4: the upload to 127\.0\.0\.1:\d+ failed: HTTP 307$/],
      ['/slow', /^video\.mp4: the upload to 127\.0\.0\.1:\d+ failed: timed out$/],
    ]) {
      const [{ upload: entry }] = readOutbox(dir, OUTBOX_LIMITS, { 'video.mp4': { url: new URL(at(path)) } })
      await assert.rejects(upload(entry, { timeoutMs: 300 }), err => {
        assert.match(err.message, why, path)
        assert.doesNotMatch(err.message, /deadbeef/)
        return true
      })
    }
  })

  test('a refusal before the body is sent stops the upload at once: the rest of the file is not sent', async () => {
    const dir = outbox({ 'video.mp4': Buffer.alloc(64 * 1024 * 1024) })
    const [{ upload: entry }] = readOutbox(dir, OUTBOX_LIMITS, { 'video.mp4': { url: new URL(at('/refuse-early')) } })
    await assert.rejects(upload(entry, { timeoutMs: 10_000 }), /failed: HTTP 403$/)
    const within = new Promise((_, reject) =>
      setTimeout(() => reject(new Error('the upload kept its connection')), 1000),
    )
    const got = await Promise.race([refusedClosed, within])
    assert.ok(got < 64 * 1024 * 1024, `the store got ${got} bytes`)
  })

  test("a message's uploads are a map from file name to a PUT url on a listed host, and a media type", () => {
    const hosts = urlHostList(host)
    assert.deepEqual(uploadsFrom({ 'video.mp4': { url: at('/ok'), media_type: 'video/mp4' } }, hosts), {
      'video.mp4': { url: new URL(at('/ok')), mediaType: 'video/mp4' },
    })
    assert.deepEqual(uploadsFrom({ 'poster.jpg': { url: at('/ok') } }, hosts), {
      'poster.jpg': { url: new URL(at('/ok')), mediaType: undefined },
    })
    for (const [value, why] of [
      [[1], /must be an object/],
      [{ '../x': { url: at('/ok') } }, /"\.\.\/x" is not an outbox file name/],
      [{ 'v.mp4': 'x' }, /v\.mp4: must be an object/],
      [{ 'v.mp4': { url: 'nope' } }, /v\.mp4: the url is not an http or https URL on a listed host/],
      [{ 'v.mp4': { url: `ftp://${host}/ok` } }, /not an http or https URL on a listed host/],
      [
        { 'v.mp4': { url: 'http://127.0.0.1:1/ok?X-Amz-Signature=deadbeef' } },
        /not an http or https URL on a listed host/,
      ],
      [{ 'v.mp4': { url: at('/ok'), media_type: 'not a type' } }, /v\.mp4: media_type is not a media type/],
    ]) {
      assert.throws(
        () => uploadsFrom(value, hosts),
        err => {
          assert.match(err.message, why)
          assert.doesNotMatch(err.message, /deadbeef/)
          return true
        },
      )
    }
  })
})
