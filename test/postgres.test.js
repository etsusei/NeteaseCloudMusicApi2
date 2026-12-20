// 仅在指定测试库中创建独立的临时 schema，不读写现有业务表。
const assert = require('assert').strict
const { randomBytes } = require('crypto')
const fs = require('fs')
const { Pool } = require('pg')
const bcrypt = require('bcrypt')
const { useApp } = require('./helpers')
const { generateToken } = require('../util/auth')
const connectionString = process.env.NEON_TEST_DATABASE_URL

if (connectionString) describe('PostgreSQL 事务与歌单回归', () => {
  const schema = 'neon_test_' + randomBytes(8).toString('hex')
  const pool = new Pool({ connectionString, options: '-c search_path=' + schema })
  const { json, call: callAdmin } = useApp({ pool })
  const hash = bcrypt.hashSync('sample-password', 4)
  const tokenFor = (id, is_admin = false) => generateToken({ id, username: 'user' + id, password: hash, is_admin })
  const token = tokenFor(1)
  const save = (body, status) => json('POST', '/api/export', { token, body }, status)
  const songs = Array.from({ length: 1201 }, (_, i) => ({
    song_id: String(i + 101), song_name: '测试歌曲 ' + i, artist: '歌手', album: '专辑',
    cover: 'https://example.invalid/cover.jpg'
  }))
  const backup = { version: '2.0', playlists: [
    { name: '我的歌单', cover: null, songs }, { name: '空歌单', cover: null, songs: [] }
  ] }

  before(async () => {
    await pool.query('CREATE SCHEMA ' + schema)
    await pool.query(fs.readFileSync(require.resolve('../scripts/init-db.sql'), 'utf8'))
    for (let id = 1; id <= 4; id++) {
      await pool.query('INSERT INTO users (username, password, is_admin) VALUES ($1, $2, $3)',
        ['user' + id, hash, id >= 3])
    }
  })
  after(async () => {
    try { await pool.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE') } finally { await pool.end() }
  })

  it('大备份跨 3 个写入批次保序，保留空歌单，重试不重复导入', async () => {
    assert(Buffer.byteLength(JSON.stringify(backup)) > 102400)
    assert.deepEqual(await save(backup), { imported: 2, skipped: 0, inserted: songs.length, duplicates: 0 })
    assert.equal((await save({ ...backup, retry: true })).skipped, 2)
    const data = await json('GET', '/api/export', { token })
    assert.equal(data.version, '2.0')
    assert.deepEqual(data.playlists.map(p => p.name), ['我的歌单', '空歌单'])
    assert.deepEqual(data.playlists[0].songs, songs)
    assert.deepEqual(data.playlists[1].songs, [])
    const id = data.playlists[0].id
    const selected = await json('POST', '/api/export/selected', { token, body: { ids: [id] } })
    assert.deepEqual(selected.playlists, [data.playlists[0]])
    const other = tokenFor(2)
    await json('POST', '/api/export/selected', { token: other, body: { ids: [id] } }, 404)
    const restored = await json('POST', '/api/export', { token: other, body: data })
    assert.equal(restored.inserted, songs.length)
    const copied = await json('GET', '/api/export', { token: other })
    assert.deepEqual(copied.playlists[0].songs, songs)
    assert.deepEqual(await json('GET', '/api/playlists/' + id, { token }), selected.playlists[0])
  })

  it('1.0 备份的升序记录恢复为页面降序，提交无效数据时不部分写入', async () => {
    await save({ version: '1.0', playlists: [{ name: '旧备份', songs: songs.slice(0, 3) }] })
    const before = await json('GET', '/api/playlists', { token })
    const detail = await json('GET', '/api/playlists/' + before[0].id, { token })
    assert.deepEqual(detail.songs, songs.slice(0, 3).reverse())
    await save({ playlists: [backup.playlists[1], { name: '无效', songs: [{ song_id: '' }] }] }, 400)
    assert.deepEqual(await json('GET', '/api/playlists', { token }), before)
  })

  it('添加歌曲去重，保留首个封面，移除不存在的歌曲返回 404', async () => {
    const created = await json('POST', '/api/playlists', { token, body: { name: '收藏' } })
    const path = '/api/playlists/' + created.id + '/songs'
    const add = (id, cover) => json('POST', path, { token, body: { song_id: id, cover } })
    assert.equal((await add('10', 'A')).added, true)
    assert.equal((await add('10', 'B')).added, false)
    assert.equal((await add('11', 'C')).added, true)
    assert.equal((await json('GET', '/api/playlists/' + created.id, { token })).cover, 'A')
    await json('DELETE', path + '/10', { token: tokenFor(2) }, 404)
    await json('DELETE', path + '/10', { token })
    await json('DELETE', path + '/10', { token }, 404)
  })

  it('用户名冲突时密码不会改变，旧会话仍可用', async () => {
    await json('PUT', '/api/auth/profile', {
      token, body: { username: 'user2', password: 'sample-password', newPassword: 'another-password' }
    }, 409)
    assert.equal((await json('GET', '/api/auth/me', { token })).username, 'user1')
  })

  it('组合更新校验失败不改角色，并发降级至少保留一名管理员', async () => {
    const a = tokenFor(3, true)
    const b = tokenFor(4, true)
    await json('PUT', '/api/admin/users/4', { token: a, body: { password: 'short', is_admin: false } }, 400)
    assert.equal((await json('GET', '/api/auth/me', { token: b })).is_admin, true)
    const demote = async (actor, id) => {
      const response = await callAdmin('PUT', '/api/admin/users/' + id, { token: actor, body: { is_admin: false } })
      return response.status
    }
    const statuses = await Promise.all([demote(a, 4), demote(b, 3)])
    assert.deepEqual(statuses.sort(), [200, 403])
    const admins = await pool.query('SELECT id FROM users WHERE is_admin')
    assert.equal(admins.rows.length, 1)
    const id = admins.rows[0].id
    await json('PUT', '/api/admin/users/' + id, { token: tokenFor(id, true), body: { is_admin: false } }, 400)
  })
})
