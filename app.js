if (require.main === module) require('dotenv').config()
const fs = require('fs')
const path = require('path')
const express = require('express')
const compression = require('compression')
const { randomUUID } = require('crypto')
const createRateLimiter = require('./util/rateLimit')

function createApp({
  pool = require('./util/db'),
  request = require('./util/request'),
  vipCookie = process.env.VIP_COOKIE || '',
  fetchImpl = fetch,
  musicOptions
} = {}) {
  const apicache = require('apicache').newInstance()
  // ACAO 是按请求 Origin 反射的，绝不能进缓存：否则先来的 origin 会把自己的 ACAO
  // 存进缓存，TTL 内其他合法 origin 拿到不匹配的头被浏览器拦截。
  // 拉黑后缓存命中时保留上游 CORS 中间件刚设置的新鲜值。
  apicache.options({ headerBlacklist: ['access-control-allow-origin'] })
  const cache = apicache.middleware

  const normalizeOrigin = (value) => {
    if (!value) return null
    try {
      return new URL(value.includes('://') ? value : `https://${value}`).origin
    } catch (e) {
      return null
    }
  }

  const ALLOWED_ORIGINS = (process.env.FRONTEND_ORIGINS || 'https://ne0n.me')
    .split(',')
    .map(origin => normalizeOrigin(origin.trim()))
    .filter(Boolean)

  // 本地/局域网开发来源自动放行：dev server 的 IP/端口经常变，逐个加进 FRONTEND_ORIGINS 不现实。
  // 鉴权走 Authorization 头（前端 localStorage 存 JWT），不依赖 Cookie，放行私网来源的 CSRF 风险可控。
  const PRIVATE_DEV_ORIGIN_RE = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\]|10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})(:\d+)?$/
  const isPrivateDevOrigin = (origin) => PRIVATE_DEV_ORIGIN_RE.test(origin || '')

  const app = express()
  app.locals.pool = pool
  app.locals.cache = apicache
  app.locals.request = request
  app.locals.fetch = fetchImpl
  app.set('trust proxy', 1)
  app.use((req, res, next) => {
    res.set({
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'strict-origin-when-cross-origin',
      'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
      'X-Frame-Options': 'DENY'
    })
    next()
  })

  // gzip/brotli 压缩 - 大幅缩小 song/detail 等大响应体积，提升弱网(尤其大陆访问东京)存活率
  // 必须放在所有会产生响应的中间件之前
  app.use(compression())

  // CORS & Preflight request
  app.use((req, res, next) => {
    if (req.path !== '/' && !req.path.includes('.')) {
      const requestOrigin = normalizeOrigin(req.headers.origin)
      const refererOrigin = normalizeOrigin(req.headers.referer)
      const incomingOrigin = requestOrigin || refererOrigin

      if (incomingOrigin && !ALLOWED_ORIGINS.includes(incomingOrigin) && !isPrivateDevOrigin(incomingOrigin)) {
        return res.status(403).json({
          code: 403,
          msg: 'Forbidden origin'
        })
      }

      res.set({
        'Access-Control-Allow-Credentials': true,
        'Access-Control-Allow-Headers': 'X-Requested-With,Content-Type,Authorization,X-Netease-Cookie',
        'Access-Control-Allow-Methods': 'PUT,POST,GET,DELETE,OPTIONS',
        // 让浏览器缓存 preflight 结果 24h：带 Authorization 的请求不用每次都先跑一趟 OPTIONS
        'Access-Control-Max-Age': '86400',
        'Vary': 'Origin',
        'Content-Type': 'application/json; charset=utf-8'
      })

      if (requestOrigin) {
        res.set('Access-Control-Allow-Origin', requestOrigin)
      }
    }
    req.method === 'OPTIONS' ? res.status(204).end() : next()
  })

  // 服务器 VIP Cookie 只给“公开内容 + 播放取链”这类只读接口用。
  // 其余上游接口（改资料、登出、私信、评论、删歌单、云盘……）对匿名调用者一律不注入，
  // 否则任何人都能以运营者的 VIP 账号身份操作。路径统一转小写比较：Express 路由不区分大小写。
  const VIP_CONTENT_PATHS = new Set([
    '/song/url', '/song/url/v1', '/song/detail',
    '/playlist/detail', '/playlist/track/all',
    '/album', '/artists', '/artist/album',
    '/lyric', '/search', '/top/playlist', '/toplist', '/toplist/detail'
  ])
  const normalizePath = (p) => (p || '/').toLowerCase().replace(/\/+$/, '') || '/'
  const isNeteaseAuthPath = (p) => p.startsWith('/login') || p.startsWith('/captcha')
  const usesVipCookie = (p) => VIP_CONTENT_PATHS.has(p) || p.startsWith('/api/music/')

  // cookie parser - 自动注入 VIP Cookie / 识别网易云登录用户
  app.use((req, res, next) => {
    req.cookies = Object.create(null)

    const appendCookies = (cookieString) => {
      ;(cookieString || '').split(/\s*;\s*/).forEach(pair => {
        let crack = pair.indexOf('=')
        if (crack < 1 || crack == pair.length - 1) return
        req.cookies[decodeURIComponent(pair.slice(0, crack)).trim()] = decodeURIComponent(pair.slice(crack + 1)).trim()
      })
    }

    // 网易云登录用户通过 X-Netease-Cookie 头携带自己的登录态（前后端跨域，浏览器不会自动带 Cookie）。
    // 严格模式：识别到用户登录态就完全不注入服务器 VIP Cookie，
    // 播放权益、听歌记录、歌单操作都归属用户自己的账号，绝不与 VIP 账号混用。
    const rawUserCookie = req.headers['x-netease-cookie']
    if (rawUserCookie) {
      try {
        appendCookies(decodeURIComponent(rawUserCookie))
      } catch (err) {
        return res.status(400).json({ code: 400, msg: '网易云登录信息格式无效' })
      }
      req.userAccount = !!req.cookies.MUSIC_U
    }

    if (!req.userAccount) {
      // 标准 Cookie 头里自带 MUSIC_U 的调用方同样是在用自己的账号：
      // 不注入 VIP，也不进共享缓存（与 routes/music.js 的 hasOwnAccount 判断一致）。
      try { appendCookies(req.headers.cookie) } catch (e) { /* 非法编码的 Cookie 头直接忽略 */ }
      if (req.cookies.MUSIC_U) {
        req.userAccount = true
      } else {
        // 登录/验证码必须使用独立会话，不能混入服务器 VIP 账号的 MUSIC_U。
        const p = normalizePath(req.path)
        if (!isNeteaseAuthPath(p) && usesVipCookie(p)) appendCookies(vipCookie)
      }
    }

    next()
  })

  // 只为备份恢复放宽限制。先鉴权，再解析可能很大的 JSON。
  app.use('/api', (req, res, next) => {
    res.set('Cache-Control', 'private, no-store')
    next()
  })
  app.use('/api/export', require('./routes/export'))
  app.use(express.json())
  app.use(express.urlencoded({ extended: false }))

  app.post('/api/auth/login', createRateLimiter({
    windowMs: 15 * 60 * 1000,
    max: 10,
    message: { code: 429, msg: '登录尝试过于频繁，请稍后再试' }
  }))

  // 网易云短信和登录接口单独限流，避免误触及上游 IP 风控。
  app.use('/captcha/sent', createRateLimiter({
    windowMs: 10 * 60 * 1000,
    max: 5,
    message: { code: 429, msg: '验证码发送过于频繁，请稍后再试' }
  }))
  app.use('/login/cellphone', createRateLimiter({
    windowMs: 15 * 60 * 1000,
    max: 10,
    message: { code: 429, msg: '登录尝试过于频繁，请稍后再试' }
  }))

  // ========== 用户认证和歌单 API (不使用缓存) ==========
  const authRouter = require('./routes/auth')
  const playlistsRouter = require('./routes/playlists')
  const musicRouter = require('./routes/music')(musicOptions)
  const adminRouter = require('./routes/admin')

  app.use('/api/auth', authRouter)
  app.use('/api/playlists', playlistsRouter)
  app.use('/api/music', musicRouter)
  app.use('/api/admin', adminRouter)
  // ====================================================

  // cache (只用于网易云音乐 API，不影响上面的用户 API)
  // 分级：song/detail、lyric、album 这类内容基本不变 → 服务端缓存 30 分钟；
  // 其余(搜索、榜单、song/url 等)维持 2 分钟短缓存。
  // apicache 会自动在响应加 cache-control: max-age=<剩余TTL>，浏览器/CDN 同样受益。
  const onlyOk = (req, res) => res.statusCode === 200
  const shortCache = cache('2 minutes', onlyOk)
  const longCache = cache('30 minutes', onlyOk)
  // 注意必须精确匹配：/album 前缀匹配会误伤 /album/sub(收藏操作) 等路由
  const LONG_CACHE_PATHS = ['/song/detail', '/lyric', '/album', '/artist/album']
  app.use((req, res, next) => {
    // 用户登录态的请求绝不能进共享缓存：私人歌单/播放权益会串号；
    // 登录轮询接口(/login/qr/check 等)缓存了会卡在同一个状态
    // 只缓存 GET/HEAD：apicache 只按 URL 作键，POST 带不同 body 也会命中同一条缓存
    if (req.method !== 'GET' && req.method !== 'HEAD') return next()
    const p = normalizePath(req.path)
    if (req.userAccount || isNeteaseAuthPath(p)) {
      res.set('Cache-Control', 'private, no-store')
      return next()
    }
    const middleware = LONG_CACHE_PATHS.includes(p) ? longCache : shortCache
    return middleware(req, res, next)
  })

  // static
  app.use(express.static(path.join(__dirname, 'public')))


  // 代理路由 - 伪造请求头获取第三方音乐 URL
  app.get('/proxy', async (req, res) => {
    const id = typeof req.query.id === 'string' ? req.query.id.trim() : ''

    if (!/^\d{1,20}$/.test(id)) {
      return res.status(400).json({
        code: 400,
        msg: 'Invalid id parameter',
        url: null
      })
    }

    const targetUrl = `https://fy-musicbox-api.mu-jie.cc/meting/?server=netease&type=url&id=${id}`

    try {
      const https = require('https')
      const { URL } = require('url')

      // 发起请求并跟随重定向
      const fetchWithRedirect = (urlString, maxRedirects = 3) => {
        return new Promise((resolve, reject) => {
          const urlObj = new URL(urlString)

          const options = {
            hostname: urlObj.hostname,
            port: urlObj.port || 443,
            path: urlObj.pathname + urlObj.search,
            method: 'GET',
            headers: {
              'Referer': 'https://mu-jie.cc/',
              'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36',
              'Accept': '*/*',
            }
          }

          const request = https.request(options, (response) => {
            response.resume() // 只看状态码和 Location，不读 body，及时释放连接
            if (response.statusCode >= 300 && response.statusCode < 400 && response.headers.location) {
              if (maxRedirects > 0) {
                // 处理相对路径重定向
                let redirectUrl = response.headers.location
                if (!redirectUrl.startsWith('http')) {
                  redirectUrl = `https://${urlObj.hostname}${redirectUrl}`
                }
                resolve(fetchWithRedirect(redirectUrl, maxRedirects - 1))
              } else {
                reject(new Error('Too many redirects'))
              }
            } else {
              resolve({
                url: urlString,
                statusCode: response.statusCode
              })
            }
          })

          request.setTimeout(10000, () => request.destroy(new Error('Upstream timeout')))
          request.on('error', reject)
          request.end()
        })
      }

      const result = await fetchWithRedirect(targetUrl)

      res.json({
        code: result.statusCode,
        url: result.url,
        id: id
      })

    } catch (error) {
      console.error('[proxy] error:', error.name)
      res.status(502).json({
        code: 502,
        msg: 'Upstream request failed',
        url: null
      })
    }
  })

  // router
  const special = {
    'daily_signin.js': '/daily_signin',
    'fm_trash.js': '/fm_trash',
    'personal_fm.js': '/personal_fm'
  }

  fs.readdirSync(path.join(__dirname, 'module')).reverse().forEach(file => {
    if (!file.endsWith('.js')) return
    let route = (file in special) ? special[file] : '/' + file.replace(/\.js$/i, '').replace(/_/g, '/')
    let question = require(path.join(__dirname, 'module', file))

    app.use(route, (req, res) => {
      let query = Object.assign({}, req.query, req.body, { cookie: req.cookies })
      // 只记静态路由模板，绝不记录查询参数、凭证或上游原始错误。
      const started = Date.now()
      const requestId = randomUUID()
      res.set('X-Request-Id', requestId)
      res.once('finish', () => console.log('[API]', requestId, req.method, route, res.statusCode, Date.now() - started))
      question(query, request)
        .then(answer => {
          res.status(answer.status).send(answer.body)
        })
        .catch(answer => {
          // 模块偶尔会以普通 Error reject（例如上游返回结构异常），此时没有 status/body，
          // 直接读 answer.body.code 会在 catch 里再抛错，变成未处理的 rejection 拖垮进程
          if (!answer || !answer.body || typeof answer.status !== 'number') {
            return res.status(502).send({ code: 502, msg: '上游请求失败' })
          }
          if (answer.body.code == '301') answer.body.msg = '需要登录'
          res.status(answer.status).send(answer.body)
        })
    })
  })

  // 全局错误处理：不论 NODE_ENV 是什么，都不把堆栈、文件路径返回给客户端
  // （body-parser 的 JSON 解析错误、模块同步抛出的异常等都会走到这里）
  app.use((err, req, res, next) => {
    if (res.headersSent) return next(err)
    const status = Number.isInteger(err && err.status) && err.status >= 400 && err.status < 600 ? err.status : 500
    if (status >= 500) console.error('[Unhandled]', req.method, status, err.name)
    if (status === 413) return res.status(413).json({ code: 413, msg: '请求数据过大，请分批提交' })
    res.status(status).json({ code: status, msg: status >= 500 ? '服务器错误' : '请求无效' })
  })

  return app
}

if (require.main === module) {
  const app = createApp()
  const host = process.env.HOST || ''
  const port = process.env.PORT || 3000
  const server = app.listen(port, host, () => {
    console.log(`server running @ http://${host || 'localhost'}:${server.address().port}`)
  })
}

module.exports = createApp
