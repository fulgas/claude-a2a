// A task's inbox: the parts of an incoming message, inline in the prompt when small, and in files when large.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, readdirSync, readFileSync, statSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, test } from 'node:test'

import { INLINE_BYTES, writeInbox } from './inbox.mjs'

const inbox = () => mkdtempSync(join(tmpdir(), 'a2a-inbox-test-'))
const text = value => ({ content: { $case: 'text', value } })
const data = value => ({ content: { $case: 'data', value } })
const raw = (value, filename, mediaType) => ({ content: { $case: 'raw', value }, filename, mediaType })
const url = (value, filename, mediaType) => ({ content: { $case: 'url', value }, filename, mediaType })

describe('a task inbox', () => {
  test('small parts stay in the prompt: text as is, data as JSON, a url as the url', async () => {
    const dir = inbox()
    const prompt = await writeInbox(dir, [text('hello'), data({ kind: 'plan' }), url('https://x.test/a')])
    assert.equal(prompt, 'hello\n{"kind":"plan"}\nhttps://x.test/a')
  })

  test('a large data part is a file holding the JSON, named in the prompt by one line', async () => {
    const dir = inbox()
    const value = { bundle: 'x'.repeat(INLINE_BYTES) }
    const prompt = await writeInbox(dir, [text('make the video'), data(value)])
    const path = join(dir, 'part-2.json')
    assert.equal(prompt, `make the video\n[part 2: data, 64.0 KiB, in ${path}]`)
    assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), value)
    assert.equal(statSync(path).mode & 0o777, 0o400)
  })

  test('a large text part is a file too', async () => {
    const dir = inbox()
    const prompt = await writeInbox(dir, [text('y'.repeat(INLINE_BYTES + 1))])
    assert.equal(prompt, `[part 1: text, 64.0 KiB, in ${join(dir, 'part-1.txt')}]`)
  })

  test('bytes are always a file, under a name that cannot leave the inbox', async () => {
    const dir = inbox()
    const prompt = await writeInbox(dir, [
      raw(Buffer.from('PK'), '../../etc/source bundle.zip', 'application/zip'),
      raw(Buffer.from([1])),
    ])
    assert.equal(
      prompt,
      [
        `[part 1: application/zip, 2 B, in ${join(dir, 'part-1-source_bundle.zip')}]`,
        `[part 2: application/octet-stream, 1 B, in ${join(dir, 'part-2.bin')}]`,
      ].join('\n'),
    )
    assert.equal(readFileSync(join(dir, 'part-1-source_bundle.zip'), 'utf8'), 'PK')
  })
})

// A stand-in object store on a free port: GET /ok serves BODY, /redirect sends elsewhere, /big lies about nothing and
// sends more than the cap, /slow never answers, and /missing is a 403. Every request is recorded.
const BODY = Buffer.from('a picture, as bytes')
async function store() {
  const seen = []
  const server = http.createServer((req, res) => {
    seen.push(req.url)
    const path = new URL(req.url, 'http://x').pathname
    if (path === '/ok') return res.writeHead(200, { 'content-type': 'image/png' }).end(BODY)
    if (path === '/redirect') return res.writeHead(302, { location: '/followed' }).end()
    if (path === '/big') return res.writeHead(200).end(Buffer.alloc(2 * 1024 * 1024))
    if (path === '/chunked') {
      res.writeHead(200)
      for (let i = 0; i < 3; i++) res.write(Buffer.alloc(1024 * 1024))
      return res.end()
    }
    if (path === '/slow') return
    res.writeHead(403).end('no')
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  after(() => server.closeAllConnections() || server.close())
  return { host: `127.0.0.1:${server.address().port}`, seen }
}

describe('a url part on a listed host', async () => {
  const { host, seen } = await store()
  const fetching = { hosts: [host], maxMiB: 1, timeoutMs: 2000 }
  const secret = 'X-Amz-Signature=deadbeef'

  test('is downloaded into the inbox, read-only, and named in the prompt like a file part', async () => {
    const dir = inbox()
    const logged = []
    const prompt = await writeInbox(
      dir,
      [text('use it'), url(`http://${host}/ok?${secret}`, 'face.png', 'image/png'), url(`http://${host}/ok`)],
      { ...fetching, log: entry => logged.push(entry) },
    )
    const [named, bare] = [join(dir, 'part-2-face.png'), join(dir, 'part-3.bin')]
    assert.equal(
      prompt,
      `use it\n[part 2: image/png, ${BODY.length} B, in ${named}]\n[part 3: application/octet-stream, ${BODY.length} B, in ${bare}]`,
    )
    assert.deepEqual(readFileSync(named), BODY)
    assert.equal(statSync(named).mode & 0o777, 0o400)
    const sha256 = createHash('sha256').update(BODY).digest('hex')
    assert.deepEqual(
      logged.map(({ durationMs, ...rest }) => (assert.ok(durationMs >= 0), rest)),
      [
        { event: 'download', part: 2, size: BODY.length, sha256 },
        { event: 'download', part: 3, size: BODY.length, sha256 },
      ],
    )
    assert.doesNotMatch(JSON.stringify(logged), /deadbeef/)
  })

  test('on a host not listed, or not over http or https, stays text', async () => {
    const dir = inbox()
    const parts = [url('http://127.0.0.1:1/ok'), url(`ftp://${host}/ok`), url('not a url')]
    const prompt = await writeInbox(dir, parts, fetching)
    assert.equal(prompt, `http://127.0.0.1:1/ok\nftp://${host}/ok\nnot a url`)
    assert.deepEqual(readdirSync(dir), [])
  })

  test('with no hosts listed, every url stays text', async () => {
    const prompt = await writeInbox(inbox(), [url(`http://${host}/ok`)])
    assert.equal(prompt, `http://${host}/ok`)
  })

  test('that redirects, errs, is over the cap or too slow fails, naming the part and why, never the query', async () => {
    for (const [path, why] of [
      ['redirect', /^part 1: the download from 127\.0\.0\.1:\d+ failed: HTTP 302$/],
      ['missing', /^part 1: the download from 127\.0\.0\.1:\d+ failed: HTTP 403$/],
      ['big', /^part 1: the download from 127\.0\.0\.1:\d+ failed: over 1 MiB$/],
      ['chunked', /^part 1: the download from 127\.0\.0\.1:\d+ failed: over 1 MiB$/],
      ['slow', /^part 1: the download from 127\.0\.0\.1:\d+ failed: timed out$/],
    ]) {
      await assert.rejects(
        writeInbox(inbox(), [url(`http://${host}/${path}?${secret}`)], { ...fetching, timeoutMs: 300 }),
        err => (assert.match(err.message, why, path), assert.doesNotMatch(err.message, /deadbeef/), true),
      )
    }
    assert.ok(!seen.includes('/followed'), 'a redirect is never followed')
  })
})
