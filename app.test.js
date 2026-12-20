const assert = require('assert').strict
const { useApp } = require('./test/helpers')
const { checkedJson } = require('./test/request')
const withTransaction = require('./util/transaction')

describe('接口测试助手与应用装配', () => {
  const { call } = useApp({ request: async () => {
    throw { status: 503, body: { code: 503 } }
  } })

  it('HTTP 错误、非成功业务码和无效响应都必须使测试失败', async () => {
    await assert.rejects(checkedJson(await call('GET', '/album?id=1')), /HTTP 503/)
    await assert.rejects(checkedJson(new Response('{"code":502}')), /502/)
    await assert.rejects(checkedJson(new Response('invalid')), SyntaxError)
  })

  it('日志不包含查询参数，登录信息解码失败返回 400', async () => {
    const log = console.log
    const lines = []
    console.log = (...args) => lines.push(args.join(' '))
    try {
      await call('GET', '/album?id=1&keywords=test-private-value')
      const bad = await call('GET', '/album', { headers: { 'X-Netease-Cookie': 'MUSIC_U=%E0%A4%A' } })
      assert.equal(bad.status, 400)
    } finally {
      console.log = log
    }
    assert(!lines.join('').includes('test-private-value'))
  })

  it('事务回滚失败时丢弃连接并报告原错误', async () => {
    const error = new Error('write failed')
    let discarded
    const pool = { connect: async () => ({
      query: async sql => { if (sql === 'ROLLBACK') throw new Error('rollback failed') },
      release: err => { discarded = err }
    }) }
    await assert.rejects(withTransaction(pool, async () => { throw error }), e => e === error)
    assert.equal(discarded.message, 'rollback failed')
  })
})

describe('导入故障处理', () => {
  const { generateToken } = require('./util/auth')
  const user = { id: 1, username: 'sample', password: 'stored-hash', is_admin: false }
  const token = generateToken(user)
  let fail, released, commands
  const { json } = useApp({
    pool: {
      query: async () => ({ rows: [user] }),
      connect: async () => {
        if (fail === 'connect') throw new Error('connection failed')
        return {
          query: async sql => {
            commands.push(sql)
            if (fail === sql) throw new Error('transaction failed')
            return { rows: [] }
          },
          release: () => { released++ }
        }
      }
    }
  })

  beforeEach(() => {
    fail = ''
    released = 0
    commands = []
  })

  it('连接失败正常返回，提交失败执行回滚并释放连接', async () => {
    const body = { playlists: [] }
    fail = 'connect'
    await json('POST', '/api/export', { token, body }, 500)
    assert.equal(released, 0)
    fail = 'COMMIT'
    await json('POST', '/api/export', { token, body }, 500)
    assert.equal(released, 1)
    assert.equal(commands.pop(), 'ROLLBACK')
  })

  it('普通路由仍受默认大小限制，大导入先鉴权并限制为 16 MiB', async () => {
    const normal = { name: 'a'.repeat(103000) }
    await json('POST', '/api/playlists', { token, body: normal }, 413)
    await json('POST', '/api/export', { body: normal }, 401)
    await json('POST', '/api/export', { token, body: { playlists: [], field: 'x'.repeat(16 * 1024 * 1024) } }, 413)
    assert.equal(commands.length, 0)
  })
})
