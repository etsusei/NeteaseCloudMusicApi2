const express = require('express');
const { validPlaylist, validSong, readPlaylists } = require('../util/playlist');
const { authMiddleware } = require('../util/auth');

const router = express.Router();

// 所有歌单路由都需要认证
router.use(authMiddleware);

router.param('id', (req, res, next, value) => {
  if (!/^[1-9]\d*$/.test(value) || Number(value) > 2147483647) {
    return res.status(400).json({ code: 400, msg: '无效的歌单ID' });
  }
  next();
});

// 获取我的歌单列表
router.get('/', async (req, res) => {
  try {
    const result = await req.app.locals.pool.query(
      `SELECT p.*, COUNT(ps.id) as song_count 
             FROM playlists p 
             LEFT JOIN playlist_songs ps ON p.id = ps.playlist_id 
             WHERE p.user_id = $1 
             GROUP BY p.id 
             ORDER BY p.created_at DESC, p.id DESC`,
      [req.user.id]
    );
    res.json({ code: 200, data: result.rows });
  } catch (err) {
    console.error('Get playlists error:', err.code);
    res.status(500).json({ code: 500, msg: '服务器错误' });
  }
});

// 创建歌单
router.post('/', async (req, res) => {
  const { name, cover } = req.body;

  if (!validPlaylist({ name, cover })) {
    return res.status(400).json({ code: 400, msg: '歌单名称需为 1 到 100 个字符' });
  }

  try {
    const result = await req.app.locals.pool.query(
      'INSERT INTO playlists (user_id, name, cover) VALUES ($1, $2, $3) RETURNING *',
      [req.user.id, name.trim(), cover || null]
    );
    res.json({ code: 200, msg: '创建成功', data: result.rows[0] });
  } catch (err) {
    console.error('Create playlist error:', err.code);
    res.status(500).json({ code: 500, msg: '服务器错误' });
  }
});

// 删除歌单
router.delete('/:id', async (req, res) => {
  const { id } = req.params;

  try {
    const result = await req.app.locals.pool.query(
      'DELETE FROM playlists WHERE id = $1 AND user_id = $2 RETURNING id',
      [id, req.user.id]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ code: 404, msg: '歌单不存在' });
    }

    res.json({ code: 200, msg: '删除成功' });
  } catch (err) {
    console.error('Delete playlist error:', err.code);
    res.status(500).json({ code: 500, msg: '服务器错误' });
  }
});

// 前端详情页只需一次请求。保留原 /:id/songs 接口供旧客户端使用。
router.get('/:id', async (req, res) => {
  try {
    const [playlist] = await readPlaylists(req.app.locals.pool, req.user.id, [req.params.id]);
    if (!playlist) return res.status(404).json({ code: 404, msg: '歌单不存在' });
    res.json({ code: 200, data: playlist });
  } catch (err) {
    console.error('Playlist detail error:', err.code);
    res.status(500).json({ code: 500, msg: '服务器错误' });
  }
});

// 获取歌单歌曲
router.get('/:id/songs', async (req, res) => {
  const { id } = req.params;

  try {
    // 验证歌单所有权
    const playlist = await req.app.locals.pool.query(
      'SELECT id FROM playlists WHERE id = $1 AND user_id = $2',
      [id, req.user.id]
    );

    if (playlist.rows.length === 0) {
      return res.status(404).json({ code: 404, msg: '歌单不存在' });
    }

    const result = await req.app.locals.pool.query(
      'SELECT * FROM playlist_songs WHERE playlist_id = $1 ORDER BY added_at DESC, id DESC',
      [id]
    );
    res.json({ code: 200, data: result.rows });
  } catch (err) {
    console.error('Get playlist songs error:', err.code);
    res.status(500).json({ code: 500, msg: '服务器错误' });
  }
});

// 添加歌曲到歌单
router.post('/:id/songs', async (req, res) => {
  const { id } = req.params;
  const { song_id, song_name, artist, album, cover } = req.body;

  if (!validSong(req.body)) {
    return res.status(400).json({ code: 400, msg: '歌曲信息无效' });
  }

  try {
    // 单条语句完成归属校验、去重和首次封面设置，任意一步失败均不提交。
    const result = await req.app.locals.pool.query(
      `WITH owned AS (
         SELECT id FROM playlists WHERE id = $1 AND user_id = $2
       ), inserted AS (
         INSERT INTO playlist_songs (playlist_id, song_id, song_name, artist, album, cover)
         SELECT id, $3, $4, $5, $6, $7 FROM owned
         ON CONFLICT (playlist_id, song_id) DO NOTHING RETURNING playlist_id
       ), updated AS (
         UPDATE playlists SET cover = $7 WHERE id IN (SELECT playlist_id FROM inserted)
           AND (cover IS NULL OR cover = '') AND NULLIF($7, '') IS NOT NULL
       )
       SELECT EXISTS(SELECT 1 FROM inserted) AS added FROM owned`,
      [id, req.user.id, song_id, song_name, artist, album, cover]
    );
    if (!result.rows.length) return res.status(404).json({ code: 404, msg: '歌单不存在' });
    const { added } = result.rows[0];
    res.json({ code: 200, msg: added ? '添加成功' : '歌曲已在歌单中', data: { added } });
  } catch (err) {
    console.error('Add song error:', err.code);
    res.status(500).json({ code: 500, msg: '服务器错误' });
  }
});

// 从歌单删除歌曲
router.delete('/:id/songs/:songId', async (req, res) => {
  const { id, songId } = req.params;

  try {
    const result = await req.app.locals.pool.query(
      `DELETE FROM playlist_songs s USING playlists p
       WHERE p.id = $1 AND p.user_id = $2 AND s.playlist_id = p.id AND s.song_id = $3
       RETURNING s.id`,
      [id, req.user.id, songId]
    );
    if (!result.rows.length) return res.status(404).json({ code: 404, msg: '歌曲不存在' });
    res.json({ code: 200, msg: '删除成功' });
  } catch (err) {
    console.error('Delete song error:', err.code);
    res.status(500).json({ code: 500, msg: '服务器错误' });
  }
});

module.exports = router;
