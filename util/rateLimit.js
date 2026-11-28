function createRateLimiter(options) {
  const windowMs = options.windowMs;
  const max = options.max;
  const message = options.message || { code: 429, msg: 'Too many requests' };
  const hits = new Map();
  let lastSweep = Date.now();

  // 客户端地址只用 Express 按 app.set('trust proxy', ...) 解析出的 req.ip。
  // 不能直接读 X-Forwarded-For 的第一项：那一项是客户端自己填的，换个值就能绕过限流。
  const getClientKey = (req) => req.ip || (req.socket && req.socket.remoteAddress) || 'unknown';

  // 定期清掉过期窗口，避免 Map 随不同来源无限增长
  const sweep = (now) => {
    if (now - lastSweep < windowMs) return;
    lastSweep = now;
    for (const [key, entry] of hits) {
      if (now > entry.resetAt) hits.delete(key);
    }
  };

  return (req, res, next) => {
    const now = Date.now();
    sweep(now);
    const key = getClientKey(req);
    const current = hits.get(key);

    if (!current || now > current.resetAt) {
      hits.set(key, { count: 1, resetAt: now + windowMs });
      return next();
    }

    current.count += 1;
    if (current.count > max) {
      res.set('Retry-After', String(Math.ceil((current.resetAt - now) / 1000)));
      return res.status(429).json(message);
    }

    next();
  };
}

module.exports = createRateLimiter;
