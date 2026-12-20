const validText = (value, limit) => value == null ||
  (typeof value === 'string' && !value.includes('\0') && (!limit || (value.length <= 2 * limit && Array.from(value).length <= limit)))

function validPlaylist({ name, cover } = {}) {
  return typeof name === 'string' && !!name.trim() && validText(name, 100) && validText(cover)
}

function validSong(song) {
  return !!song && ['number', 'string'].includes(typeof song.song_id) &&
    /^\d{1,20}$/.test(String(song.song_id)) &&
    ['song_name', 'artist', 'album'].every(key => validText(song[key], 200)) && validText(song.cover)
}

// 统一按页面顺序读取。事务内 added_at 可能相同，必须再按自增 ID 定序。
// 一个快照同时读元数据与歌曲。LEFT JOIN 保留空歌单。
async function readPlaylists(pool, userId, ids = null) {
  const result = await pool.query(
    `SELECT p.id, p.name, p.cover,
            COALESCE(json_agg(json_build_object(
              'song_id', s.song_id, 'song_name', s.song_name, 'artist', s.artist,
              'album', s.album, 'cover', s.cover
            ) ORDER BY s.added_at DESC, s.id DESC) FILTER (WHERE s.id IS NOT NULL), '[]') AS songs
     FROM playlists p LEFT JOIN playlist_songs s ON s.playlist_id = p.id
     WHERE p.user_id = $1 AND ($2::int[] IS NULL OR p.id = ANY($2))
     GROUP BY p.id ORDER BY p.created_at DESC, p.id DESC`,
    [userId, ids]
  )
  return result.rows
}

module.exports = { validPlaylist, validSong, readPlaylists }
