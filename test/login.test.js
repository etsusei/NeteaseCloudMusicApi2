const assert = require('assert').strict
const { useApp } = require('./helpers')
const { checkedJson } = require('./request')

describe('手机登录接口', () => {
  const { call } = useApp({
    request: async (method, url, data) => {
      assert.equal(method, 'POST')
      assert.equal(data.phone, 'test')
      assert.equal(data.captcha, 'sample')
      return { status: 200, body: { code: 200, ...{ account: { id: 1 } } } }
    }
  })

  it('正确传参并返回业务数据', async () => {
    const body = await checkedJson(await call('POST', '/login/cellphone', { body: { phone: 'test', captcha: 'sample' } }))
    assert.equal(body.account.id, 1)
  })
})
