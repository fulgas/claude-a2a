// A task's inbox: the parts of an incoming message, inline in the prompt when small, and in files when large.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, test } from 'node:test'

import { INLINE_BYTES, listedUrl, urlHostList, writeInbox } from './inbox.mjs'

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
  let refusalClosed
  const refusal = new Promise(resolve => (refusalClosed = resolve))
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
    if (path === '/half') return res.writeHead(200).end(Buffer.alloc(600 * 1024))
    // A refusal whose body never ends: the downloader must not read it.
    if (path === '/refused-stream') {
      res.writeHead(403)
      const tick = setInterval(() => res.write(Buffer.alloc(64 * 1024)), 5)
      res.on('close', () => {
        clearInterval(tick)
        refusalClosed()
      })
      return
    }
    res.writeHead(403).end('no')
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  after(() => server.closeAllConnections() || server.close())
  return { host: `127.0.0.1:${server.address().port}`, seen, refusal }
}

describe('a url part on a listed host', async () => {
  const { host, seen, refusal } = await store()
  const fetching = { hosts: urlHostList(host), maxMiB: 1, timeoutMs: 2000 }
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
    for (const { durationMs } of logged) assert.ok(durationMs >= 0)
    assert.deepEqual(
      logged.map(({ durationMs, ...rest }) => rest),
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
        err => {
          assert.match(err.message, why, path)
          assert.doesNotMatch(err.message, /deadbeef/)
          return true
        },
      )
    }
    assert.ok(!seen.includes('/followed'), 'a redirect is never followed')
  })

  test("all of a task's downloads are capped together", async () => {
    // Two parts of 600 KiB: each is under the 1 MiB a download may be, both over the 1 MiB the task may have.
    const halves = [url(`http://${host}/half`), url(`http://${host}/half`)]
    assert.match(await writeInbox(inbox(), halves.slice(0, 1), { ...fetching, totalMiB: 1 }), /^\[part 1: /)
    await assert.rejects(
      writeInbox(inbox(), halves, { ...fetching, totalMiB: 1 }),
      /^Error: part 2: the download from 127\.0\.0\.1:\d+ failed: over 1 MiB for the task's downloads in all$/,
    )
  })

  test("a refusal's body is not read: the connection goes at once", async () => {
    await assert.rejects(
      writeInbox(inbox(), [url(`http://${host}/refused-stream`)], { ...fetching, timeoutMs: 10_000 }),
      /failed: HTTP 403$/,
    )
    const within = new Promise((_, reject) => setTimeout(() => reject(new Error('the refusal was read on')), 1000))
    await Promise.race([refusal, within])
  })

  test('with a user or password, fails the part: it would go out as Basic credentials', async () => {
    await assert.rejects(writeInbox(inbox(), [url(`http://me:deadbeef@${host}/ok`)], fetching), err => {
      assert.equal(err.message, 'part 1: a link to a listed host may not carry a user or password')
      return true
    })
  })

  test('never overwrites a file already in the inbox', async () => {
    const dir = inbox()
    writeFileSync(join(dir, 'part-1-face.png'), 'there first')
    await assert.rejects(writeInbox(dir, [url(`http://${host}/ok`, 'face.png')], fetching), /EEXIST/)
    assert.equal(readFileSync(join(dir, 'part-1-face.png'), 'utf8'), 'there first')
  })
})

// The SSRF boundary: which URLs a listed host admits. The URL parser decides the host the request goes to, and the
// match is made on that same parsed URL.
describe('the hosts a server lists', () => {
  const hosts = urlHostList('s3.internal:9000,store.test,[::1]:9000,xn--bcher-kva.de')

  test('admit a URL only on the same host name and port', () => {
    for (const [value, admitted] of [
      ['http://s3.internal:9000/k', true],
      ['https://s3.internal:9000/k', true],
      ['http://S3.INTERNAL:9000/k', true],
      ['http://s3.internal:9001/k', false],
      ['http://s3.internal/k', false],
      ['http://s3.internal.:9000/k', false],
      ['http://s3.internal:9000.evil.test/k', false],
      ['http://s3.internal:9000@evil.test/k', false],
      ['http://s3.internal:9000\\@evil.test/k', true],
      ['http://evil.test\\@s3.internal:9000/k', false],
      ['http://store.test/k', true],
      ['https://store.test/k', true],
      ['http://store.test:80/k', true],
      ['https://store.test:443/k', true],
      ['http://store.test:443/k', false],
      ['https://store.test:80/k', false],
      ['http://[0:0::1]:9000/k', true],
      ['http://[::2]:9000/k', false],
      ['http://bücher.de/k', true],
      ['http://xn--bcher-kva.de/k', true],
      ['ftp://store.test/k', false],
      ['file:///etc/passwd', false],
      ['not a url', false],
    ]) {
      assert.equal(listedUrl(value, hosts) !== undefined, admitted, value)
    }
  })

  test('refuse a listed URL with a user or password', () => {
    for (const value of ['http://evil@S3.INTERNAL:9000/k', 'http://:pw@store.test/k']) {
      assert.throws(() => listedUrl(value, hosts), /may not carry a user or password/, value)
    }
  })

  test('are exact host[:port] values, refused when the server starts if not', () => {
    assert.deepEqual(urlHostList(' S3.internal:9000 , store.test:80,,[::1]'), [
      { hostname: 's3.internal', port: 9000 },
      { hostname: 'store.test', port: 80 },
      { hostname: '[::1]', port: undefined },
    ])
    for (const entry of ['user@host', 'host/path', 'bücher.de', 'host:0', 'host:65536', ':9000', '[0:0::1]', 'a b']) {
      assert.throws(() => urlHostList(entry), new RegExp(`"${entry.replace(/[[\]]/g, '\\$&')}" is not a host`), entry)
    }
  })
})
