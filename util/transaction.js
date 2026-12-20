// 始终使用同一连接。回滚失败的连接必须从池中丢弃，并保留原始异常。
async function withTransaction(pool, operation) {
  const client = await pool.connect()
  let discard
  try {
    await client.query('BEGIN')
    const result = await operation(client)
    await client.query('COMMIT')
    return result
  } catch (error) {
    try {
      await client.query('ROLLBACK')
    } catch (rollbackError) {
      discard = rollbackError
    }
    throw error
  } finally {
    client.release(discard)
  }
}

module.exports = withTransaction
