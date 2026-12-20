const assert = require('assert').strict

async function checkedJson(response) {
  assert.equal(response.status, 200, `HTTP ${response.status}`)
  const body = await response.json()
  assert.equal(body.code, 200, `业务状态 ${body.code}`)
  return body
}

module.exports = { checkedJson }
