const assert = require('assert').strict
const { useApp } = require('./helpers')
const { checkedJson } = require('./request')

describe('歌曲地址接口', () => {
  const { call } = useApp({
    request: async (method, url, data) => {
      assert.equal(method, 'POST')
      assert.equal(data.ids, '[462791935]')
      assert.equal(data.br, 999000)
      return { status: 200, body: { code: 200, ...{ data: [{ url: 'https://example.invalid/track.mp3' }] } } }
    }
  })

  it('正确传参并返回业务数据', async () => {
    const body = await checkedJson(await call('GET', '/song/url?id=462791935&br=999000'))
    assert(body.data[0].url)
  })
})
