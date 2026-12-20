const assert = require('assert').strict
const { useApp } = require('./helpers')
const { checkedJson } = require('./request')

describe('专辑接口', () => {
  const { call } = useApp({
    request: async (method, url, data) => {
      assert.equal(method, 'POST')
      assert(url.endsWith('/album/32311'))
      return { status: 200, body: { code: 200, ...{ album: { id: 32311 } } } }
    }
  })

  it('正确传参并返回业务数据', async () => {
    const body = await checkedJson(await call('GET', '/album?id=32311'))
    assert.equal(body.album.id, 32311)
  })
})
