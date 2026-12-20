const express = require('express')
const { authMiddleware } = require('../util/auth')
const { validPlaylist, validSong, readPlaylists } = require('../util/playlist')
const withTransaction = require('../util/transaction')

const router = express.Router()
router.use(authMiddleware)

async function exportData(req, res, ids) {
  if (ids !== null && (!Array.isArray(ids) || !ids.length ||
      !ids.every(id => Number.isInteger(id) && id > 0 && id <= 2147483647))) {
    return res.status(400).json({ code: 400, msg: '请选择要导出的歌单' })
  }
  try {
    const playlists = await readPlaylists(req.app.locals.pool, req.user.id, ids)
    if (ids && playlists.length !== new Set(ids).size) {
      return res.status(404).json({ code: 404, msg: '选中的歌单已发生变化，请刷新后重试' })
    }
    res.json({
      code: 200,
      data: { version: '2.0', exported_at: new Date().toISOString(), username: req.user.username, playlists }
    })
  } catch (err) {
    console.error('Export error:', err.code)
    res.status(500).json({ code: 500, msg: '导出失败' })
  }
}

// 旧客户端仍可请求完整备份。选中导出用 POST，避免长 ID 列表超出 URL 限制。
router.get('/', (req, res) => exportData(req, res, null))
router.post('/selected', express.json(), (req, res) => exportData(req, res, req.body.ids || []))

// 请求超时后重试时，已提交过的同一份歌单不能再建一次。正常导入允许同名歌单。
async function alreadyImported(client, userId, playlist, songs) {
  const result = await client.query(
    `SELECT p.id FROM playlists p
     WHERE p.user_id = $1 AND p.name = $2 AND p.cover IS NOT DISTINCT FROM $3
       AND ARRAY(SELECT s.song_id::text FROM playlist_songs s WHERE s.playlist_id = p.id
                 ORDER BY s.added_at DESC, s.id DESC) = $4::text[]
     LIMIT 1`,
    [userId, playlist.name, playlist.cover || null, songs.map(s => String(s.song_id))]
  )
  return result.rows.length > 0
}

async function restore(client, userId, backup) {
  let imported = 0
  let skipped = 0
  let inserted = 0
  let duplicates = 0
  // 1.0 按添加时间升序存储，2.0 明确按界面展示顺序存储。旧文件不需要手工转换。
  const legacy = !backup.version || backup.version === '1.0'
  const playlists = legacy ? backup.playlists : backup.playlists.slice().reverse()
  await client.query('SELECT pg_advisory_xact_lock(71109, $1)', [userId])
  for (const playlist of playlists) {
    const songs = legacy ? playlist.songs.slice().reverse() : playlist.songs
    if (backup.retry === true && await alreadyImported(client, userId, playlist, songs)) {
      skipped++
      continue
    }
    const result = await client.query(
      'INSERT INTO playlists (user_id, name, cover) VALUES ($1, $2, $3) RETURNING id',
      [userId, playlist.name, playlist.cover || null]
    )
    const playlistId = result.rows[0].id
    // 从末尾开始批量插入，让 id DESC 严格还原原顺序，无需修改存量表结构。
    for (let end = songs.length; end > 0; end -= 500) {
      const batch = songs.slice(Math.max(0, end - 500), end)
      const added = await client.query(
        `INSERT INTO playlist_songs (playlist_id, song_id, song_name, artist, album, cover)
         SELECT $1, song->>'song_id', song->>'song_name', song->>'artist', song->>'album', song->>'cover'
         FROM jsonb_array_elements($2::jsonb) WITH ORDINALITY AS entries(song, ord)
         ORDER BY ord DESC ON CONFLICT (playlist_id, song_id) DO NOTHING`,
        [playlistId, JSON.stringify(batch)]
      )
      inserted += added.rowCount
      duplicates += batch.length - added.rowCount
    }
    imported++
  }
  return { imported, skipped, inserted, duplicates }
}

router.post('/', express.json({ limit: '16mb' }), async (req, res) => {
  const { version, playlists } = req.body
  if ((version != null && !['1.0', '2.0'].includes(version)) ||
      !Array.isArray(playlists) || !playlists.every(p => p && validPlaylist(p) &&
        Array.isArray(p.songs) && p.songs.every(validSong))) {
    return res.status(400).json({ code: 400, msg: '无效的导入数据，请检查歌单和歌曲字段' })
  }
  try {
    const data = await withTransaction(req.app.locals.pool, client => restore(client, req.user.id, req.body))
    res.json({ code: 200, msg: `成功导入 ${data.imported} 个歌单，跳过 ${data.skipped} 个`, data })
  } catch (err) {
    console.error('Import error:', err.code)
    res.status(500).json({ code: 500, msg: '导入失败' })
  }
})

module.exports = router
