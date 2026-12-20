#!/usr/bin/env node
// 用法：node scripts/reset-password.js <username>。也可从标准输入读取一行密码。
const bcrypt = require('bcrypt')
const readline = require('readline')
const { Writable } = require('stream')

async function readPassword() {
  const input = process.stdin
  const terminal = !!input.isTTY
  // readline 仍负责退格、粘贴和恢复终端，所有按键回显写入空流。
  const output = new Writable({ write(chunk, encoding, done) { done() } })
  const rl = readline.createInterface({ input, output, terminal, historySize: 0 })
  if (terminal) process.stderr.write('请输入新密码（输入时不显示） ')
  try {
    return await new Promise((resolve, reject) => {
      rl.once('line', resolve)
      rl.once('SIGINT', () => reject(new Error('cancelled')))
      rl.once('close', () => reject(new Error('cancelled')))
    })
  } finally {
    rl.close()
    if (terminal) process.stderr.write('\n')
  }
}

async function resetPassword() {
  const username = process.argv[2]
  if (!username || process.argv.length !== 3) {
    throw new Error('用法：node scripts/reset-password.js <用户名>，请从标准输入提供新密码')
  }
  const password = await readPassword()
  if (password.length < 6) throw new Error('新密码至少 6 个字符')
  const hash = await bcrypt.hash(password, 10)
  const pool = require('../util/db')
  try {
    const result = await pool.query('UPDATE users SET password = $1 WHERE username = $2', [hash, username])
    if (!result.rowCount) throw new Error('用户不存在')
    console.log('密码已重置')
  } finally {
    await pool.end()
  }
}

resetPassword().catch(error => {
  console.error(error.code ? '重置失败，请检查数据库连接' : error.message)
  process.exitCode = 1
})
