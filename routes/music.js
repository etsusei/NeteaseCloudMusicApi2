const express = require('express')
const { createHash } = require('crypto')
const { Readable } = require('stream')
const { pipeline } = require('stream/promises')
const songUrl = require('../module/song_url')
const songUrlV1 = require('../module/song_url_v1')

// 下载音质挡位：level 用于网易 eapi v1 接口和第三方接口，br 用于老版接口兜底
// rank 表示音质高低顺序，用于判断实际拿到的资源是否满足所选挡位
const QUALITY_LEVELS = {
  standard: { br: 128000, format: 'mp3', rank: 1 },
  higher: { br: 192000, format: 'mp3', rank: 2 },
  exhigh: { br: 320000, format: 'mp3', rank: 3 },
  lossless: { br: 999000, format: 'flac', rank: 4 },
  hires: { br: 999000, format: 'flac', rank: 5 }
}
const AUDIO_TYPES = new Map([
  ['audio/flac', 'flac'], ['audio/x-flac', 'flac'], ['audio/mpeg', 'mp3'], ['audio/mp3', 'mp3']
])

const normalizeLevel = (level) => Object.prototype.hasOwnProperty.call(QUALITY_LEVELS, level) ? level : 'exhigh'

const normalizeSongId = (id) => String(id || '').trim()
const isValidSongId = (id) => /^\d{1,20}$/.test(id)
const sanitizeDownloadName = (name, fallback) => {
  const value = String(name || fallback || 'song')
    .replace(/[\x00-\x1f\x7f<>:"/\\|?*]+/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^\.+|\.+$/g, '')
    .trim()
    .slice(0, 120)
  return value || String(fallback || 'song')
}

// 网易 CDN(*.126.net / *.163.com)支持 https；升级协议,避免 https 页面直连 http 音频被 mixed-content 拦截
const upgradeToHttps = (rawUrl) => {
  try {
    const u = new URL(rawUrl)
    if (u.protocol === 'http:' && /(\.126\.net|\.163\.com)$/.test(u.hostname)) {
      u.protocol = 'https:'
      return u.toString()
    }
  } catch (e) { /* 解析失败保持原样 */ }
  return rawUrl
}

// 从音频 URL 的路径后缀推断格式（第三方接口不一定返回格式字段）
const inferFormatFromUrl = (url) => {
  try {
    const pathname = new URL(url).pathname.toLowerCase()
    if (pathname.endsWith('.flac')) return 'flac'
    if (pathname.endsWith('.mp3')) return 'mp3'
  } catch (e) { /* URL 解析失败就返回未知 */ }
  return null
}

// 只有明确的元数据才能确认音质。普通 FLAC 不能证明是 Hi-Res。
function describeSource(song, source) {
  const url = upgradeToHttps(song.url)
  const type = String(song.type || song.format || '').toLowerCase()
  const format = ['flac', 'mp3'].includes(type) ? type : inferFormatFromUrl(url)
  let br = parseInt(song.br, 10) || null
  if (br && br < 10000) br *= 1000
  const level = Object.prototype.hasOwnProperty.call(QUALITY_LEVELS, song.level) ? song.level : null
  let inferred = level
  if (!inferred && format === 'flac') inferred = 'lossless'
  if (!inferred && format === 'mp3' && br) {
    inferred = ['exhigh', 'higher', 'standard'].find(key => br >= QUALITY_LEVELS[key].br * 0.9) || null
  }
  return {
    url, source, format: format || (level && QUALITY_LEVELS[level].format),
    level, inferred, br, trial: song.freeTrialInfo || null
  }
}

function compareQuality(requested, actual) {
  if (actual.format === 'mp3' && QUALITY_LEVELS[requested].format === 'flac') return false
  if (!actual.inferred) return null
  if (requested === 'hires' && !actual.level && actual.format === 'flac') return null
  return QUALITY_LEVELS[actual.inferred].rank >= QUALITY_LEVELS[requested].rank
}

async function resolveSource(req, id, level, signal) {
  const own = req.userAccount
  const request = (method, url, data, options) =>
    req.app.locals.request(method, url, data, { ...options, signal, timeoutMs: level ? 5000 : 8000 })
  const sources = level ? [songUrlV1, songUrl] : [songUrl]
  let reason = 'unavailable'
  for (const getUrl of sources) {
    signal.throwIfAborted()
    try {
      // 两个适配器都会改写 cookie，禁止污染下一次调用。
      const result = await getUrl({
        id, level, br: level ? QUALITY_LEVELS[level].br : 320000, cookie: { ...req.cookies }
      }, request)
      const song = result.body && result.body.data && result.body.data[0]
      if (song && song.fee === 1) reason = 'vip_required'
      if (level && song && song.freeTrialInfo) return { reason: 'trial' }
      if (song && song.url) {
        const source = own ? 'netease-user' : (getUrl === songUrlV1 ? 'netease-vip-v1' : 'netease-vip')
        return describeSource(song, source)
      }
    } catch (err) {
      signal.throwIfAborted()
      if (err.status === 504) reason = 'timeout'
    }
  }

  // 登录用户的播放和下载都限定在本人账号，不把试听降级为完整下载。
  if (own) return { reason }
  const fallbackUrl = `https://api.kxzjoker.cn/api/163_music?url=https://y.music.163.com/m/song?id=${id}&level=${level || 'standard'}&type=json`
  try {
    const response = await req.app.locals.fetch(fallbackUrl, { signal })
    if (!response.ok) {
      if (response.body) await response.body.cancel()
      return { reason }
    }
    const json = await response.json()
    if (level && json && json.freeTrialInfo) return { reason: 'trial' }
    return json && json.url ? describeSource(json, 'fallback-api') : { reason }
  } catch (err) {
    signal.throwIfAborted()
    return { reason }
  }
}

// 取链共用一个总时限，开始传输音频后改为无数据超时，允许慢速下载。
async function streamAudio(req, res, source, id, controller, idleMs) {
  let timer
  const touch = () => {
    clearTimeout(timer)
    timer = setTimeout(() => controller.abort(), idleMs)
  }
  touch()
  try {
    const upstream = await req.app.locals.fetch(source.url, {
      headers: { Referer: 'https://music.163.com/', 'Accept-Encoding': 'identity' },
      signal: controller.signal
    })
    const mime = (upstream.headers.get('content-type') || '').split(';')[0].trim().toLowerCase()
    const length = upstream.headers.get('content-length')
    const typed = AUDIO_TYPES.get(mime)
    const format = typed || (mime === 'application/octet-stream' && source.format)
    if (upstream.status !== 200 || !format || !upstream.body || length === '0' ||
        (typed && source.format && typed !== source.format)) {
      if (upstream.body) await upstream.body.cancel()
      return res.status(502).json({ code: 502, msg: '音频资源无效' })
    }
    const filename = `${sanitizeDownloadName(req.query.name, id)}.${format}`
    const stream = Readable.fromWeb(upstream.body)
    // 首个数据块到达以后才发送附件响应，避免把空响应保存为歌曲。
    const iterator = stream[Symbol.asyncIterator]()
    const first = await iterator.next()
    if (first.done) return res.status(502).json({ code: 502, msg: '音频资源为空' })
    res.set('Content-Type', format === 'flac' ? 'audio/flac' : 'audio/mpeg')
    res.set('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`)
    if (length && !upstream.headers.get('content-encoding')) res.set('Content-Length', length)
    await pipeline(async function * () {
      touch()
      yield first.value
      for await (const chunk of iterator) {
        touch()
        yield chunk
      }
    }, res, { signal: controller.signal })
  } finally {
    clearTimeout(timer)
  }
}

module.exports = function createMusicRouter({ timeoutMs = 13000, idleMs = 30000 } = {}) {
  const router = express.Router()
  const urls = new Map()

  async function resolve(req, id, level, signal) {
    // 播放只缓存公共结果。下载预检 / 直链 / 回退在同一账号内短时复用，键不保留原始 Cookie。
    const personal = req.userAccount
    const scope = personal ? createHash('sha256').update(req.cookies.MUSIC_U).digest('hex') : 'public'
    const key = `${scope}|${id}|${level || 'play'}`
    const cached = urls.get(key)
    if (cached && cached.until > Date.now()) return cached.source
    if (cached) urls.delete(key)
    const source = await resolveSource(req, id, level, signal)
    signal.throwIfAborted()
    if (source.url && (!personal || level)) {
      if (urls.size >= 500) urls.delete(urls.keys().next().value)
      urls.set(key, { source, until: Date.now() + (personal ? 90000 : 600000) })
    }
    return source
  }

  const handle = action => async (req, res) => {
    const id = normalizeSongId(req.query.id)
    if (!isValidSongId(id)) return res.status(400).json({ code: 400, msg: 'Invalid id parameter', data: null })
    const level = action === 'play' ? null : normalizeLevel(req.query.level)
    const controller = new AbortController()
    const abort = () => controller.abort()
    const timer = setTimeout(abort, timeoutMs)
    res.once('close', abort)
    try {
      const source = await resolve(req, id, level, controller.signal)
      clearTimeout(timer)
      if (source.reason === 'timeout') return res.status(504).json({ code: 504, msg: '获取资源超时' })
      if (!source.url) {
        const { reason } = source
        const msg = reason === 'trial' ? '仅可试听，无法下载完整歌曲'
          : reason === 'vip_required' ? '该歌曲需要 VIP，当前账号无法播放' : '该歌曲在当前账号/地区不可用'
        const data = level ? { available: false, reason } : { url: null, id, playInfo: { trial: false, reason } }
        return res.status(action === 'download' ? 404 : 200).json({ code: 404, msg, data })
      }

      const { url, trial, format, br, inferred } = source
      const actual = { format, br, level: source.level, inferred, source: source.source }
      if (action === 'play') {
        const playInfo = {
          trial: !!trial, reason: trial ? 'vip_required' : null,
          trialStart: trial ? trial.start : null, trialEnd: trial ? trial.end : null
        }
        return res.json({ code: 200, msg: 'success', data: { url, id, source: source.source, playInfo } })
      }
      if (action === 'check') {
        return res.json({
          code: 200, msg: 'success',
          data: {
            available: true, matched: compareQuality(level, source), url,
            requested: { level, format: QUALITY_LEVELS[level].format }, actual
          }
        })
      }
      if (action === 'url') return res.json({ code: 200, msg: 'success', data: { url, ...actual } })
      await streamAudio(req, res, source, id, controller, idleMs)
    } catch (err) {
      if (res.destroyed) return
      if (res.headersSent) return res.destroy()
      const code = controller.signal.aborted ? 504 : 502
      res.status(code).json({ code, msg: code === 504 ? '上游请求超时' : '获取音频失败' })
    } finally {
      clearTimeout(timer)
      res.removeListener('close', abort)
    }
  }

  router.get('/url', handle('play'))
  router.get('/download/check', handle('check'))
  router.get('/download/url', handle('url'))
  router.get('/download', handle('download'))
  return router
}
