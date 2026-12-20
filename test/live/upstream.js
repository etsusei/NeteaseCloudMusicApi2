// 只在显式执行 npm run test:live 且指定测试服务时访问网络。
const assert = require('assert').strict
const { checkedJson } = require('../request')
const base = process.env.NEON_LIVE_URL

;(base ? describe : describe.skip)('上游集成', () => {
  const read = async (path, config) => checkedJson(await fetch(new URL(path, base), {
    ...config, signal: AbortSignal.timeout(20000)
  }))
  it('专辑', async () => assert((await read('/album?id=32311')).album))
  it('评论', async () => assert(Array.isArray((await read('/comment/album?id=32311')).comments)))
  it('歌词', async () => assert((await read('/lyric?id=347230')).lrc))
  it('播放地址', async () => assert((await read('/song/url?id=462791935&br=999000')).data[0].url))
  it('搜索', async () => assert.equal((await read('/search?keywords=海阔天空&type=1')).result.songs[0].name, '海阔天空'))
  it('手机登录', async function () {
    const { NEON_TEST_PHONE: phone, NEON_TEST_PASSWORD: password } = process.env
    if (!phone || !password) return this.skip()
    const url = new URL(base)
    assert(url.protocol === 'https:' || ['localhost', '127.0.0.1'].includes(url.hostname))
    await read('/login/cellphone', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone, password })
    })
  })
})
