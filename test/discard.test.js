/**
 * 丢弃检出的真仓库测试。
 *
 * 两件事必须钉死：
 *   1. 联接指向的目录要毫发无损 —— git 自己的 `worktree remove` 会顺着联接把目标删光，
 *      所以删目录这一步不许交给 git。
 *   2. 删目录期间宿主的事件循环要一直在转 —— 同步的 rmSync 删几个 G 的检出能把整个 DSH 卡死。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { discardCheckout } from '../index.js'
import { removeDirNow } from '../src/win-disk.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))

function git(cwd, args) {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8', windowsHide: true, maxBuffer: 16 * 1024 * 1024,
  })
}

function refExists(repo, ref) {
  try {
    git(repo, ['rev-parse', '--verify', '--quiet', ref])
    return true
  } catch {
    return false
  }
}

/** 注释里提到这些原语是允许的（文件头就写着为什么不能用），只看真正的代码。 */
function stripComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//gu, '').replace(/\/\/.*$/gmu, '')
}

/** 目录联接（Windows）/ 目录符号链接（POSIX），指向检出外面的一份资料。 */
function linkDir(linkPath, targetPath) {
  if (process.platform === 'win32') {
    execFileSync('cmd', ['/c', 'mklink', '/J', linkPath, targetPath], { windowsHide: true, stdio: 'ignore' })
  } else {
    fs.symlinkSync(targetPath, linkPath, 'dir')
  }
}

/** 一个主检出 + 一个 worktree，检出里挂了一个指向外部资料目录的联接。 */
function makeFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wtb-discard-'))
  const repo = path.join(dir, 'repo')
  fs.mkdirSync(repo)
  git(repo, ['init', '-b', 'main'])
  git(repo, ['config', 'user.name', 'test'])
  git(repo, ['config', 'user.email', 'test@local'])
  git(repo, ['config', 'commit.gpgsign', 'false'])
  fs.writeFileSync(path.join(repo, 'a.txt'), 'one\n')
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-m', 'init'])

  const wt = path.join(dir, 'wt')
  git(repo, ['worktree', 'add', '-b', 'agent/feat', wt, 'main'])

  const shared = path.join(dir, 'shared')
  fs.mkdirSync(path.join(shared, 'sub'), { recursive: true })
  fs.writeFileSync(path.join(shared, 'keep.txt'), 'keep\n')
  fs.writeFileSync(path.join(shared, 'sub', 'deep.txt'), 'deep\n')
  linkDir(path.join(wt, 'Shared'), shared)

  return { dir, repo, wt, shared }
}

test('丢弃检出：目录、分支、登记条目都清掉，联接指向的资料一个文件都不少', async () => {
  const { repo, wt, shared } = makeFixture()

  const result = await discardCheckout(null, '', wt)

  assert.equal(result.dirGone, true, '检出目录应当删掉')
  assert.equal(fs.existsSync(wt), false, '检出目录不该还在')
  assert.equal(result.branchDeleted, true, '分支应当删掉')
  assert.equal(refExists(repo, 'refs/heads/agent/feat'), false, '分支不该还留着')
  assert.equal(result.warning, null, `不该有残局警告：${result.warning}`)
  assert.ok(!git(repo, ['worktree', 'list', '--porcelain']).includes(wt), '登记条目应当注销')

  assert.equal(fs.readFileSync(path.join(shared, 'keep.txt'), 'utf8'), 'keep\n')
  assert.equal(fs.readFileSync(path.join(shared, 'sub', 'deep.txt'), 'utf8'), 'deep\n')
})

test('丢弃检出：删目录期间事件循环一直在转（同步 rmSync 会让这里一个 tick 都数不到）', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wtb-discard-loop-'))
  for (let i = 0; i < 3000; i += 1) fs.writeFileSync(path.join(dir, `f${i}.txt`), 'x')

  let ticks = 0
  const timer = setInterval(() => { ticks += 1 }, 1)
  const result = await removeDirNow(dir)
  clearInterval(timer)

  assert.equal(result.gone, true)
  assert.ok(ticks > 0, '删目录期间事件循环被占死了')
})

test('丢弃链路的源码里不许再出现同步阻塞原语', () => {
  const winDisk = stripComments(fs.readFileSync(path.join(HERE, '..', 'src', 'win-disk.js'), 'utf8'))
  const blocking = /execFileSync|rmSync|readdirSync|chmodSync|Atomics\.wait/u
  assert.ok(!blocking.test(winDisk), 'src/win-disk.js 又用回了同步原语：删几个 G 的检出会把宿主卡死')
})

test('丢弃链路的源码里不许再把删目录交给 git worktree remove', () => {
  const source = stripComments(fs.readFileSync(path.join(HERE, '..', 'index.js'), 'utf8'))
  const start = source.indexOf('async function discardCheckout')
  assert.ok(start >= 0, '找不到 discardCheckout')
  const body = source.slice(start, source.indexOf('\n}\n', start))
  assert.ok(!/'worktree',\s*'remove'/u.test(body), 'git worktree remove 会顺着联接把目标目录删光')
})
