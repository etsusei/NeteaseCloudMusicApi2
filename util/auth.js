const crypto = require('crypto');
const jwt = require('jsonwebtoken');

const JWT_SECRET = (process.env.JWT_SECRET || '').trim();
const JWT_EXPIRES_IN = '7d';

const AUTH_CODES = Object.freeze({
  REQUIRED: 'AUTH_REQUIRED',
  EXPIRED: 'TOKEN_EXPIRED',
  INVALID: 'TOKEN_INVALID'
});

if (!JWT_SECRET || JWT_SECRET === 'default-secret-change-me' || JWT_SECRET.length < 32) {
  throw new Error('JWT_SECRET must be set to a strong random value of at least 32 characters');
}

// 密码版本：从当前密码哈希派生的短指纹。改密码 / 重置密码后哈希变化，
// 之前签发的 token 里的 pwv 对不上，从而全部失效（无需额外的数据库字段）。
function passwordVersion(passwordHash) {
  return crypto.createHash('sha256').update(String(passwordHash || '')).digest('hex').slice(0, 16);
}

// Generate JWT token. user 必须是数据库里的当前行（含 password 哈希）。
function generateToken(user) {
  return jwt.sign(
    { id: user.id, username: user.username, is_admin: user.is_admin, pwv: passwordVersion(user.password) },
    JWT_SECRET,
    { algorithm: 'HS256', expiresIn: JWT_EXPIRES_IN }
  );
}

const unauthorized = (res, msg, authCode) => res.status(401).json({ code: 401, msg, auth_code: authCode });

// Verify JWT token middleware.
// 签名有效还不够：每次都回库确认账号仍存在、密码没变，并以数据库里的当前身份
// （用户名、is_admin）作为 req.user，这样删号、改密、降级都能立即生效。
async function authMiddleware(req, res, next) {
  const authHeader = req.headers.authorization;

  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return unauthorized(res, '未登录', AUTH_CODES.REQUIRED);
  }

  const token = authHeader.substring(7);

  let decoded;
  try {
    decoded = jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] });
  } catch (err) {
    const expired = err && err.name === 'TokenExpiredError';
    return unauthorized(res, expired ? '登录已过期' : '登录凭证无效', expired ? AUTH_CODES.EXPIRED : AUTH_CODES.INVALID);
  }

  if (!decoded || !Number.isInteger(decoded.id) || typeof decoded.pwv !== 'string') {
    return unauthorized(res, '登录凭证无效', AUTH_CODES.INVALID);
  }

  let row;
  try {
    const result = await req.app.locals.pool.query(
      'SELECT id, username, password, is_admin, created_at FROM users WHERE id = $1',
      [decoded.id]
    );
    row = result.rows[0];
  } catch (err) {
    // 数据库不可用不是凭证问题：不带 auth_code，前端不会因此登出
    console.error('Auth lookup error:', err.code);
    return res.status(503).json({ code: 503, msg: '服务暂时不可用' });
  }

  if (!row || passwordVersion(row.password) !== decoded.pwv) {
    return unauthorized(res, '登录凭证已失效，请重新登录', AUTH_CODES.INVALID);
  }

  req.user = { id: row.id, username: row.username, is_admin: !!row.is_admin };
  req.authUser = row;
  next();
}

// Verify admin permission middleware：is_admin 取自数据库当前值，不信任 token 里的声明
function adminMiddleware(req, res, next) {
  authMiddleware(req, res, () => {
    if (!req.user || !req.user.is_admin) {
      return res.status(403).json({ code: 403, msg: '无管理员权限' });
    }
    next();
  });
}

module.exports = {
  generateToken,
  authMiddleware,
  adminMiddleware,
  passwordVersion,
  JWT_SECRET,
  JWT_EXPIRES_IN,
  AUTH_CODES
};
