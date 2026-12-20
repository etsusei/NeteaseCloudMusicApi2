const assert = require('assert').strict
const http = require('http')
const { once } = require('events')
const { useApp } = require('./helpers')
const { getAnonymousToken } = require('../util/anonymous')
const request = require('../util/request')

describe('播放与下载', () => {
  const song = { url: 'http://example.music.126.net/normal.mp3', level: 'exhigh', type: 'mp3', br: 320000 }
  const user = { headers: { 'X-Netease-Cookie': 'MUSIC_U=sample' } }
  let fetchAudio, upstream, calls
  const { call, json } = useApp({
    request: async (method, url, data, options) => {
      calls.push(options.cookie.MUSIC_U)
      return { body: { data: [upstream] } }
    },
    fetchImpl: (...args) => fetchAudio(...args),
    musicOptions: { timeoutMs: 150, idleMs: 150 }
  })
  beforeEach(() => {
    upstream = { ...song }
    calls = []
    fetchAudio = async () => new Response('ID3-test-audio', { headers: { 'Content-Type': 'audio/mpeg' } })
  })

  it('仅允许播放试听资源，预检、直链和代理都不能把试听当成完整下载', async () => {
    upstream.freeTrialInfo = { start: 1, end: 31 }
    const data = await json('GET', '/api/music/url?id=1', user)
    assert.equal(data.playInfo.trial, true)
    assert.equal(data.playInfo.trialStart, 1)
    assert.equal(data.url, 'https://example.music.126.net/normal.mp3')
    for (const path of ['/download/check', '/download/url', '/download']) {
      const response = await call('GET', '/api/music' + path + '?id=1', user)
      const body = await response.json()
      assert.equal(body.code, 404)
      assert.deepEqual(body.data, { available: false, reason: 'trial' })
    }
  })

  it('相同账号复用解析结果，其他账号和公共请求不复用私人链接', async () => {
    const data = await json('GET', '/api/music/download/check?id=2', user)
    assert.equal(data.matched, true)
    assert.equal(data.url, 'https://example.music.126.net/normal.mp3')
    assert.equal((await json('GET', '/api/music/download/url?id=2', user)).url, data.url)
    const response = await call('GET', '/api/music/download?id=2', user)
    assert.equal(await response.text(), 'ID3-test-audio')
    assert.match(response.headers.get('content-disposition'), /2\.mp3/)
    upstream.url = 'https://example.invalid/other.mp3'
    const other = await json('GET', '/api/music/download/url?id=2', { headers: { Cookie: 'MUSIC_U=other' } })
    assert.equal(other.url, upstream.url)
    await json('GET', '/api/music/download/url?id=2')
    assert.deepEqual(calls, ['sample', 'other', undefined])
  })

  it('FLAC、缺失元数据、明确降级与 Hi-Res 分开处理', async () => {
    const check = async (id, data) => {
      upstream = data
      return json('GET', '/api/music/download/check?id=' + id + '&level=hires')
    }
    const flac = { type: 'flac', url: 'https://example.invalid/music.flac' }
    assert.equal((await check(3, flac)).matched, null)
    assert.equal((await check(4, { ...flac, level: 'hires' })).matched, true)
    assert.equal((await check(5, song)).matched, false)
    const unknown = await check(6, { url: 'https://example.invalid/no-extension' })
    assert.equal(unknown.matched, null)
    assert.equal(unknown.actual.format, null)
    assert.equal((await check(7, { type: 'mp3', url: song.url })).matched, false)
    upstream = { type: 'mp3', url: song.url }
    assert.equal((await json('GET', '/api/music/download/check?id=77&level=exhigh')).matched, null)
  })

  it('上游拒绝、HTML、空流和部分响应不产生音频附件', async () => {
    for (const [status, mime, bytes] of [
      [403, 'text/html', 'Forbidden'], [200, 'text/html', 'Error'], [200, 'audio/mpeg', ''],
      [206, 'audio/mpeg', 'partial']
    ]) {
      fetchAudio = async () => new Response(bytes, { status, headers: { 'Content-Type': mime } })
      const response = await call('GET', '/api/music/download?id=8', user)
      assert.equal(response.status, 502)
      assert.equal(response.headers.get('content-disposition'), null)
      assert.equal((await response.json()).code, 502)
    }
  })

  it('代理等待响应头超时，备用取链超时也必须结束', async () => {
    fetchAudio = (url, { signal }) => new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true })
    })
    await json('GET', '/api/music/download?id=91', user, 504)
    upstream = {}
    await json('GET', '/api/music/url?id=92', {}, 504)
  })

  it('响应头之后卡住的上游同样会被中断', async () => {
    const server = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.write('{')
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    try {
      await assert.rejects(request('GET', `http://127.0.0.1:${server.address().port}/`, {}, { timeoutMs: 100 }),
        error => error.status === 504)
    } finally {
      server.close()
      server.closeAllConnections()
    }
  })

  it('客户端取消下载同时中止上游请求', async () => {
    const client = new AbortController()
    const interrupted = new Promise(resolve => {
      fetchAudio = (url, { signal }) => new Promise((ok, reject) => {
        signal.addEventListener('abort', () => {
          resolve(true)
          reject(signal.reason)
        }, { once: true })
        client.abort()
      })
    })
    await assert.rejects(call('GET', '/api/music/download?id=97', { signal: client.signal }), { name: 'AbortError' })
    assert(await interrupted)
  })

  it('匿名身份注册并发去重，失败也有短期缓存', async () => {
    for (const ok of [true, false]) {
      let count = 0
      const register = async () => {
        count++
        if (!ok) throw new Error()
        return { cookie: ['MUSIC_A=sample; Path=/'] }
      }
      const results = await Promise.all(Array.from({ length: 3 }, () => getAnonymousToken(register)))
      assert.deepEqual(results, Array(3).fill(ok ? 'sample' : ''))
      await getAnonymousToken(register)
      assert.equal(count, 1)
    }
  })

  it('带引号和换行的歌单编辑字段可还原', async () => {
    const sample = { id: '123', name: '"live" \\ A', desc: 'A\nB', tags: '古典', cookie: {} }
    await require('../module/playlist_update')(sample, async (method, url, data) => {
      assert.equal(JSON.parse(data['/api/playlist/update/name']).name, sample.name)
      assert.equal(JSON.parse(data['/api/playlist/desc/update']).desc, sample.desc)
    })
  })
})
