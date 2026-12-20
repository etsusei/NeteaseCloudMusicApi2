const express = require('express');
const bcrypt = require('bcrypt');
const { generateToken, authMiddleware } = require('../util/auth');
const router = express.Router();

// 登录
router.post('/login', async (req, res) => {
  const { username, password } = req.body;

  if (typeof username !== 'string' || typeof password !== 'string' || !username || !password) {
    return res.status(400).json({ code: 400, msg: '用户名和密码不能为空' });
  }

  try {
    const result = await req.app.locals.pool.query(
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
    console.error('Login error:', err.code);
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

// 鉴权已读取了最新用户记录，响应只挑选公开字段。
router.get('/me', authMiddleware, (req, res) => {
  res.json({ code: 200, data: { ...req.user, created_at: req.authUser.created_at } });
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
    const oldHash = req.authUser.password;
    if (!await bcrypt.compare(password, oldHash)) {
      return res.status(401).json({ code: 401, msg: '当前密码错误' });
    }
    const name = username ? username.trim() : null;
    if (username && !name) return res.status(400).json({ code: 400, msg: '用户名无效' });
    const hash = newPassword ? await bcrypt.hash(newPassword, 10) : null;
    // 单条语句原子更新。验证期间若已改密，不覆盖新密码。
    const updated = await req.app.locals.pool.query(
      `UPDATE users SET username = COALESCE($1, username), password = COALESCE($2, password)
       WHERE id = $3 AND password = $4 RETURNING id, username, password, is_admin, created_at`,
      [name, hash, req.user.id, oldHash]
    );
    if (!updated.rows.length) {
      return res.status(409).json({ code: 409, msg: '账号已变更，请重新登录' });
    }
    const row = updated.rows[0];
    const user = { id: row.id, username: row.username, is_admin: row.is_admin, created_at: row.created_at };
    res.json({ code: 200, msg: '更新成功', data: { user, token: hash ? generateToken(row) : undefined } });
  } catch (err) {
    if (err.code === '23505') return res.status(409).json({ code: 409, msg: '用户名已被使用' });
    console.error('Update profile error:', err.code);
    res.status(500).json({ code: 500, msg: '服务器错误' });
  }
});

module.exports = router;
