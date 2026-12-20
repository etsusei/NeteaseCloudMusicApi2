// 编辑歌单

module.exports = (query, request) => {
  query.cookie.os = 'pc'
  const id = query.id
  const data = {
    '/api/playlist/desc/update': JSON.stringify({ id, desc: query.desc || '' }),
    '/api/playlist/tags/update': JSON.stringify({ id, tags: query.tags || '' }),
    '/api/playlist/update/name': JSON.stringify({ id, name: query.name || '' })
  }
  return request(
    'POST', `https://music.163.com/weapi/batch`, data,
    {crypto: 'weapi', cookie: query.cookie, proxy: query.proxy}
  )
}
