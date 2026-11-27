// 歌词

module.exports = (query, request) => {
  // 网易已停用 linuxapi(/api/linux/forward 返回 502)，改走 weapi；lv/kv/tv 需放在请求体里
  const data = {
    id: query.id,
    lv: -1,
    kv: -1,
    tv: -1
  }
  return request(
    'POST', `https://music.163.com/weapi/song/lyric`, data,
    {crypto: 'weapi', cookie: query.cookie, proxy: query.proxy}
  )
}