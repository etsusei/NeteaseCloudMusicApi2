const assert = require('assert').strict
const { useApp } = require('./helpers')
const { checkedJson } = require('./request')

describe('歌词接口', () => {
  const { call } = useApp({
    request: async (method, url, data) => {
      assert.equal(method, 'POST')
      assert.equal(data.id, '347230')
      return { status: 200, body: { code: 200, ...{ lrc: { lyric: 'test' } } } }
    }
  })

  it('正确传参并返回业务数据', async () => {
    const body = await checkedJson(await call('GET', '/lyric?id=347230'))
    assert.equal(typeof body.lrc.lyric, 'string')
  })
})
