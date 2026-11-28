// 本地账号会话 + 安全回归测试（不连数据库、不访问网易云）：
// 在加载 app 之前用 require.cache 换掉 util/db.js（内存假库）和 util/request.js（记录上游 Cookie）。
// 单独运行：npx mocha test/auth_session.test.js --exit
const assert = require('assert')
const path = require('path')
const jwt = require('jsonwebtoken')

const users = new Map()
const upstreamCalls = []

const fakePool = {
  query: async (sql, params = []) => {
    const q = sql.replace(/\s+/g, ' ').trim()
    if (q.startsWith('SELECT id, username, password, is_admin FROM users WHERE id = $1')) {
      const row = users.get(params[0])
      return { rows: row ? [{ ...row }] : [] }
    }
    if (q.startsWith('SELECT id, username, password, is_admin FROM users WHERE username = $1')) {
      const row = [...users.values()].find(u => u.username === params[0])
      return { rows: row ? [{ ...row }] : [] }
    }
    if (q.startsWith('SELECT password FROM users WHERE id = $1')) {
      const row = users.get(params[0])
      return { rows: row ? [{ password: row.password }] : [] }
    }
    if (q.startsWith('UPDATE users SET password = $1 WHERE id = $2')) {
      const row = users.get(params[1])
      row.password = params[0]
      return { rows: [{ ...row }] }
    }
    // 其余查询（管理后台统计等）返回空结果即可
    return { rows: [{ c: 0, count: 0 }] }
  }
}

const fakeRequest = (method, url, data, options = {}) => {
  upstreamCalls.push({ url, cookie: { ...(options.cookie || {}) } })
  return Promise.resolve({ status: 200, body: { code: 200, owner: (options.cookie || {}).MUSIC_U || null }, cookie: [] })
}

const stub = (rel, exports) => {
  const file = require.resolve(path.join(__dirname, '..', rel))
  require.cache[file] = { id: file, filename: file, loaded: true, exports }
}

let app
let host

const call = (method, urlPath, { token, headers = {}, body } = {}) => fetch(`${host}${urlPath}`, {
  method,
  headers: {
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    ...headers
  },
  body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body))
})

describe('本地账号会话与安全回归', function () {
  this.timeout(20000)

  before(done => {
    process.env.JWT_SECRET = 'test-secret-with-at-least-32-characters'
    process.env.VIP_COOKIE = 'MUSIC_U=dummyvip'
    process.env.HOST = '127.0.0.1'
    process.env.PORT = '0'
    delete process.env.NODE_ENV
    stub('util/db.js', fakePool)
    stub('util/request.js', fakeRequest)
    app = require('../app')
    const setHost = () => {
      host = `http://127.0.0.1:${app.server.address().port}`
      done()
    }
    if (app.server.listening) setHost()
    else app.server.once('listening', setHost)
  })

  after(done => {
    if (!app || !app.server.listening) return done()
    app.server.close(done)
  })

  beforeEach(async () => {
    const bcrypt = require('bcrypt')
    users.clear()
    users.set(1, { id: 1, username: 'listener', password: await bcrypt.hash('oldpass1', 4), is_admin: false })
    users.set(2, { id: 2, username: 'admin', password: await bcrypt.hash('adminpw1', 4), is_admin: true })
    upstreamCalls.length = 0
  })

  const tokenFor = id => require('../util/auth').generateToken(users.get(id))

  describe('续期与失效', () => {
    it('普通账号可换取新的 7 天 token', async () => {
      const { JWT_SECRET } = require('../util/auth')
      const response = await call('POST', '/api/auth/refresh', { token: tokenFor(1) })
      const body = await response.json()
      assert.strictEqual(response.status, 200)
      const decoded = jwt.verify(body.data.token, JWT_SECRET)
      assert.strictEqual(decoded.id, 1)
      assert.strictEqual(decoded.is_admin, false)
      assert(decoded.exp - decoded.iat >= (7 * 24 * 60 * 60) - 1)
    })

    it('改密码后旧 token 立即失效，且不能再续期', async () => {
      const old = tokenFor(1)
      const change = await call('PUT', '/api/auth/profile', { token: old, body: { password: 'oldpass1', newPassword: 'newpass1' } })
      const changeBody = await change.json()
      assert.strictEqual(change.status, 200)
      assert(changeBody.data && changeBody.data.token, '改密码应返回新 token')

      const refresh = await call('POST', '/api/auth/refresh', { token: old })
      assert.strictEqual(refresh.status, 401)
      assert.strictEqual((await refresh.json()).auth_code, 'TOKEN_INVALID')

      const me = await call('GET', '/api/auth/me', { token: changeBody.data.token })
      assert.strictEqual(me.status, 200)
    })

    it('账号被删除后 token 失效', async () => {
      const token = tokenFor(1)
      users.delete(1)
      const response = await call('POST', '/api/auth/refresh', { token })
      assert.strictEqual(response.status, 401)
      assert.strictEqual((await response.json()).auth_code, 'TOKEN_INVALID')
    })

    it('没有密码版本的旧格式 token 被拒绝', async () => {
      const { JWT_SECRET } = require('../util/auth')
      const legacy = jwt.sign({ id: 1, username: 'listener', is_admin: false }, JWT_SECRET, { expiresIn: '7d' })
      const response = await call('POST', '/api/auth/refresh', { token: legacy })
      assert.strictEqual(response.status, 401)
      assert.strictEqual((await response.json()).auth_code, 'TOKEN_INVALID')
    })

    it('过期 token 返回 TOKEN_EXPIRED', async () => {
      const { JWT_SECRET, passwordVersion } = require('../util/auth')
      const token = jwt.sign({ id: 1, username: 'listener', is_admin: false, pwv: passwordVersion(users.get(1).password) }, JWT_SECRET, { expiresIn: -1 })
      const response = await call('POST', '/api/auth/refresh', { token })
      assert.strictEqual(response.status, 401)
      assert.strictEqual((await response.json()).auth_code, 'TOKEN_EXPIRED')
    })

    it('伪造 token 返回 TOKEN_INVALID', async () => {
      const token = jwt.sign({ id: 1, username: 'listener', is_admin: false, pwv: 'x' }, 'another-secret-with-at-least-32-characters', { expiresIn: '7d' })
      const response = await call('POST', '/api/auth/refresh', { token })
      assert.strictEqual(response.status, 401)
      assert.strictEqual((await response.json()).auth_code, 'TOKEN_INVALID')
    })

    it('缺少 token 返回 AUTH_REQUIRED', async () => {
      const response = await call('POST', '/api/auth/refresh')
      assert.strictEqual(response.status, 401)
      assert.strictEqual((await response.json()).auth_code, 'AUTH_REQUIRED')
    })

    it('管理员 token 不允许滑动续期', async () => {
      const response = await call('POST', '/api/auth/refresh', { token: tokenFor(2) })
      assert.strictEqual(response.status, 403)
      assert.strictEqual((await response.json()).auth_code, 'ADMIN_REFRESH_DISABLED')
    })
  })

  describe('管理员权限以数据库为准', () => {
    it('被降级的管理员拿旧 token 访问后台得到 403', async () => {
      const token = tokenFor(2)
      users.get(2).is_admin = false
      const response = await call('GET', '/api/admin/stats', { token })
      assert.strictEqual(response.status, 403)
    })

    it('在任管理员可以通过权限检查', async () => {
      const response = await call('GET', '/api/admin/stats', { token: tokenFor(2) })
      assert.notStrictEqual(response.status, 403)
      assert.notStrictEqual(response.status, 401)
    })
  })

  describe('VIP Cookie 只用于公开内容接口', () => {
    const lastCookie = () => upstreamCalls[upstreamCalls.length - 1].cookie

    it('匿名调用账号类接口时不注入 VIP', async () => {
      for (const p of ['/user/update?nickname=x', '/logout', '/msg/private', '/Login/status', '/LOGOUT']) {
        upstreamCalls.length = 0
        await call('GET', p)
        assert.strictEqual(upstreamCalls.length, 1, p)
        assert.notStrictEqual(lastCookie().MUSIC_U, 'dummyvip', p)
      }
    })

    it('公开内容接口仍然使用 VIP（大小写变体也一样）', async () => {
      await call('GET', '/song/detail?ids=1&t=vip1')
      assert.strictEqual(lastCookie().MUSIC_U, 'dummyvip')
      await call('GET', '/Song/Detail?ids=1&t=vip2')
      assert.strictEqual(lastCookie().MUSIC_U, 'dummyvip')
    })

    it('标准 Cookie 头自带 MUSIC_U 的响应不进共享缓存', async () => {
      const first = await call('GET', '/song/detail?ids=7&t=raw', { headers: { Cookie: 'MUSIC_U=dummyuserA' } })
      assert.strictEqual((await first.json()).owner, 'dummyuserA')
      const second = await call('GET', '/song/detail?ids=7&t=raw')
      assert.strictEqual((await second.json()).owner, 'dummyvip', '匿名请求不应拿到别人的缓存响应')
    })
  })

  describe('限流与错误处理', () => {
    it('登录限流不受伪造的 X-Forwarded-For 影响', async () => {
      // 模拟线上拓扑：客户端伪造的值在前，反代(Caddy)追加真实地址在最后；trust proxy 1 只信最后一跳
      let last
      for (let i = 0; i < 12; i++) {
        last = await call('POST', '/api/auth/login', {
          headers: { 'X-Forwarded-For': `10.0.0.${i}, 203.0.113.9` },
          body: { username: 'nobody', password: 'wrong' }
        })
      }
      assert.strictEqual(last.status, 429)
    })

    it('畸形 JSON 返回 400 且不带堆栈', async () => {
      const response = await call('POST', '/api/playlists', { body: '{bad' })
      const text = await response.text()
      assert.strictEqual(response.status, 400)
      assert(!/SyntaxError|node_modules|at /.test(text), text)
    })

    it('模块同步抛错返回 500 且不带堆栈', async () => {
      const response = await call('GET', '/song/detail?t=noids')
      const text = await response.text()
      assert.strictEqual(response.status, 500)
      assert(!/TypeError|node_modules|\.js:\d+/.test(text), text)
    })

    it('/proxy 拒绝非数字 id', async () => {
      const response = await call('GET', '/proxy?id=1%26server=evil')
      assert.strictEqual(response.status, 400)
    })
  })
})
