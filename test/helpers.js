const { once } = require('events')
const assert = require('assert').strict
process.env.JWT_SECRET = 'test-secret-with-at-least-32-characters'
const createApp = require('../app')

// 每个套件使用独立的随机端口，默认禁止连接真实数据库或上游。
function useApp(options = {}) {
  const unexpected = async () => { throw new Error('Unexpected external operation') }
  const app = createApp({
    pool: { query: unexpected, connect: unexpected },
    request: unexpected, fetchImpl: unexpected, vipCookie: '', ...options
  })
  let server
  let host
  before(async () => {
    server = app.listen(0, '127.0.0.1')
    await once(server, 'listening')
    host = `http://127.0.0.1:${server.address().port}`
  })
  after(async () => {
    // apicache 的无参数 clear 不会清掉内存模式的 TTL 定时器。
    const cache = app.locals.cache
    cache.getIndex().all.slice().forEach(key => cache.clear(key))
    if (server && server.listening) {
      server.close()
      if (server.closeIdleConnections) server.closeIdleConnections()
      await once(server, 'close')
    }
  })
  const call = (method, path, { token, headers, body, signal } = {}) => fetch(host + path, {
    method, signal,
    headers: {
      ...(token && { Authorization: `Bearer ${token}` }),
      ...(body !== undefined && { 'Content-Type': 'application/json' }),
      ...headers
    },
    body: typeof body === 'string' ? body : JSON.stringify(body)
  })
  const json = async (method, path, options, expectedStatus = 200) => {
    const response = await call(method, path, options)
    const data = await response.json()
    assert.equal(response.status, expectedStatus, `${method} ${path} HTTP ${response.status}`)
    assert.equal(data.code, expectedStatus)
    return data.data
  }
  return { app, call, json }
}

module.exports = { useApp }
