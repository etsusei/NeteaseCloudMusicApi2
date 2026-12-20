const assert = require('assert').strict
const { useApp } = require('./helpers')
const { checkedJson } = require('./request')

describe('专辑评论接口', () => {
  const { call } = useApp({
    request: async (method, url, data) => {
      assert.equal(method, 'POST')
      assert(url.endsWith('R_AL_3_32311'))
      assert.equal(data.limit, 20)
      return { status: 200, body: { code: 200, ...{ comments: [] } } }
    }
  })

  it('正确传参并返回业务数据', async () => {
    const body = await checkedJson(await call('GET', '/comment/album?id=32311'))
    assert(Array.isArray(body.comments))
  })
})
