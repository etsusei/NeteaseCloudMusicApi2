const express = require('express');
const bcrypt = require('bcrypt');
const pool = require('../util/db');
const { generateToken, authMiddleware } = require('../util/auth');
const createRateLimiter = require('../util/rateLimit');

const router = express.Router();
const loginRateLimit = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 10,
  message: { code: 429, msg: 'Too many login attempts, please try again later' }
});

// 登录
router.post('/login', loginRateLimit, async (req, res) => {
  const { username, password } = req.body;

  if (typeof username !== 'string' || typeof password !== 'string' || !username || !password) {
    return res.status(400).json({ code: 400, msg: '用户名和密码不能为空' });
  }

  try {
    const result = await pool.query(
      'SELECT id, username, password, is_admin FROM users WHERE username = $1',
      [username]
    );

    if (result.rows.length === 0) {
      return res.status(401).json({ code: 401, msg: '用户名或密码错误' });
    }

    const user = result.rows[0];
    const validPassword = await bcrypt.compare(password, user.password);

    if (!validPassword) {
      return res.status(401).json({ code: 401, msg: '用户名或密码错误' });
    }

    const token = generateToken(user);
    res.json({
      code: 200,
      msg: '登录成功',
      data: {
        token,
        user: {
          id: user.id,
          username: user.username,
          is_admin: user.is_admin
        }
      }
    });
  } catch (err) {
    console.error('Login error:', err);
    res.status(500).json({ code: 500, msg: '服务器错误' });
  }
});

// 普通自建账号滑动续期：只有当前 token 仍有效时才能换取新的 7 天 token。
// 管理员凭证保持固定有效期，避免高权限会话被无限续签。
router.post('/refresh', authMiddleware, (req, res) => {
  if (req.user.is_admin) {
    return res.status(403).json({
      code: 403,
      msg: '管理员登录不支持自动续期',
      auth_code: 'ADMIN_REFRESH_DISABLED'
    });
  }

  // 从数据库当前行签发（authMiddleware 已确认账号存在且密码未变）
  const token = generateToken(req.authUser);
  res.json({
    code: 200,
    msg: '续期成功',
    data: { token }
  });
});

// 获取当前用户信息
router.get('/me', authMiddleware, async (req, res) => {
  try {
    const result = await pool.query(
      'SELECT id, username, is_admin, created_at FROM users WHERE id = $1',
      [req.user.id]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ code: 404, msg: '用户不存在' });
    }

    res.json({ code: 200, data: result.rows[0] });
  } catch (err) {
    console.error('Get user error:', err);
    res.status(500).json({ code: 500, msg: '服务器错误' });
  }
});

// 修改用户信息
router.put('/profile', authMiddleware, async (req, res) => {
  const { username, password, newPassword } = req.body;

  if (typeof password !== 'string' || !password) {
    return res.status(400).json({ code: 400, msg: '请输入当前密码' });
  }
  if (newPassword !== undefined && newPassword !== '' && (typeof newPassword !== 'string' || newPassword.length < 6)) {
    return res.status(400).json({ code: 400, msg: '新密码至少6个字符' });
  }
  if (username !== undefined && username !== '' && (typeof username !== 'string' || username.length > 50)) {
    return res.status(400).json({ code: 400, msg: '用户名无效' });
  }

  try {
    // 验证当前密码
    const userResult = await pool.query(
      'SELECT password FROM users WHERE id = $1',
      [req.user.id]
    );

    if (userResult.rows.length === 0) {
      return res.status(404).json({ code: 404, msg: '用户不存在' });
    }

    const validPassword = await bcrypt.compare(password, userResult.rows[0].password);
    if (!validPassword) {
      return res.status(401).json({ code: 401, msg: '当前密码错误' });
    }

    // 更新用户名
    if (username && username !== req.user.username) {
      const existing = await pool.query(
        'SELECT id FROM users WHERE username = $1 AND id != $2',
        [username, req.user.id]
      );
      if (existing.rows.length > 0) {
        return res.status(400).json({ code: 400, msg: '用户名已被使用' });
      }
      await pool.query('UPDATE users SET username = $1 WHERE id = $2', [username, req.user.id]);
    }

    // 更新密码：旧 token 随之全部失效（pwv 变化），给当前会话换发新 token
    let token;
    if (newPassword) {
      const newHash = await bcrypt.hash(newPassword, 10);
      const updated = await pool.query(
        'UPDATE users SET password = $1 WHERE id = $2 RETURNING id, username, password, is_admin',
        [newHash, req.user.id]
      );
      token = generateToken(updated.rows[0]);
    }

    res.json({ code: 200, msg: '更新成功', data: token ? { token } : undefined });
  } catch (err) {
    console.error('Update profile error:', err);
    res.status(500).json({ code: 500, msg: '服务器错误' });
  }
});

module.exports = router;
