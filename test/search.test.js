const assert = require('assert').strict
const { useApp } = require('./helpers')
const { checkedJson } = require('./request')

describe('搜索接口', () => {
  const { call } = useApp({
    request: async (method, url, data) => {
      assert.equal(method, 'POST')
      assert.equal(data.s, '海阔天空')
      assert.equal(data.type, '1')
      return { status: 200, body: { code: 200, ...{ result: { songs: [{ name: '海阔天空' }] } } } }
    }
  })

  it('正确传参并返回业务数据', async () => {
    const body = await checkedJson(await call('GET', '/search?keywords=海阔天空&type=1'))
    assert.equal(body.result.songs[0].name, '海阔天空')
  })
})
