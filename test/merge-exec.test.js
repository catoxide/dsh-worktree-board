/**
 * 合并执行器的真仓库测试。
 *
 * 这里不造假数据：真的建一个仓库、真的开一个 worktree、真的合并。
 * 断言的是「合完之后仓库长什么样」（文件在不在、提交长什么样），
 * 而不是把实现里的中间值再算一遍。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { mergeCheckouts, mergePreview } from '../index.js'

function git(cwd, args) {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8', windowsHide: true, maxBuffer: 16 * 1024 * 1024,
  })
}

/** 一个主检出 + 一个 worktree 的最小仓库。 */
function makeFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wtb-merge-'))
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
  return { dir, repo, wt }
}

function commitIn(dir, file, body, message) {
  fs.writeFileSync(path.join(dir, file), body)
  git(dir, ['add', '-A'])
  git(dir, ['commit', '-m', message])
}

function headOf(dir) {
  return git(dir, ['rev-parse', 'HEAD']).trim()
}

function parentsOf(dir) {
  return git(dir, ['rev-list', '--parents', '-n', '1', 'HEAD']).trim().split(/\s+/u).length - 1
}

test('合并提交：主检出拿到源分支的内容，并留下一个合并提交', async () => {
  const { repo, wt } = makeFixture()
  commitIn(wt, 'b.txt', 'two\n', 'feature')

  const result = await mergeCheckouts(null, '', wt, {}, 'merge')

  assert.equal(result.strategy, 'merge')
  assert.equal(result.targetBranch, 'main')
  assert.equal(result.branch, 'agent/feat')
  assert.ok(fs.existsSync(path.join(repo, 'b.txt')), '合并后主检出应有 b.txt')
  assert.equal(parentsOf(repo), 2, '合并提交应有两个父')
  assert.ok(result.files.files >= 1, '应报出带过去的内容量')
})

test('快进：主检出直接指到源，不产生合并提交', async () => {
  const { repo, wt } = makeFixture()
  commitIn(wt, 'b.txt', 'two\n', 'feature')

  const before = headOf(repo)
  const result = await mergeCheckouts(null, '', wt, {}, 'ff')

  assert.equal(result.strategy, 'ff')
  assert.ok(fs.existsSync(path.join(repo, 'b.txt')), '快进后主检出应有 b.txt')
  assert.equal(parentsOf(repo), 1, '快进不该产生合并提交')
  assert.notEqual(headOf(repo), before, '主检出应已前进')
  assert.equal(headOf(repo), headOf(wt), '快进后两边指向同一个提交')
})

test('快进不了时直接拒绝，并说清为什么', async () => {
  const { repo, wt } = makeFixture()
  // 主线先走一步 → 目标不再是源的祖先
  commitIn(repo, 'c.txt', 'three\n', 'main moves on')
  commitIn(wt, 'b.txt', 'two\n', 'feature')

  await assert.rejects(() => mergeCheckouts(null, '', wt, {}, 'ff'), /祖先/u)
  assert.ok(!fs.existsSync(path.join(repo, 'b.txt')), '拒绝时不能动主检出')
})

test('变基：源提交被重放到主线之上，主检出跟着快进', async () => {
  const { repo, wt } = makeFixture()
  const mainBefore = headOf(repo)
  commitIn(repo, 'c.txt', 'three\n', 'main moves on')
  commitIn(wt, 'b.txt', 'two\n', 'feature')

  const result = await mergeCheckouts(null, '', wt, {}, 'rebase')

  assert.equal(result.strategy, 'rebase')
  assert.equal(result.rebased, true)
  assert.ok(fs.existsSync(path.join(repo, 'b.txt')), '变基后主检出应有 b.txt')
  assert.ok(fs.existsSync(path.join(repo, 'c.txt')), '主线的提交也该在')
  assert.equal(parentsOf(repo), 1, '变基后是快进，不留合并提交')
  assert.notEqual(headOf(repo), mainBefore)
  // 源分支被改写：现在它带着主线的提交
  const log = git(wt, ['log', '--format=%s', '-n', '3']).split('\n').map((s) => s.trim())
  assert.ok(log.includes('main moves on'), '变基后源分支应含主线的提交')
  assert.ok(log.includes('feature'), '变基后源分支应保留自己的提交')
})

test('变基前源检出不干净就拒绝', async () => {
  const { repo, wt } = makeFixture()
  commitIn(wt, 'b.txt', 'two\n', 'feature')
  fs.writeFileSync(path.join(wt, 'dirty.txt'), 'uncommitted\n')

  await assert.rejects(() => mergeCheckouts(null, '', wt, {}, 'rebase'), /未提交/u)
  assert.ok(!fs.existsSync(path.join(repo, 'b.txt')), '拒绝时不能动主检出')
})

test('代码冲突时不合并，冲突文件要被点名', async () => {
  const { repo, wt } = makeFixture()
  commitIn(repo, 'a.txt', 'main side\n', 'main edits a')
  commitIn(wt, 'a.txt', 'feature side\n', 'feature edits a')

  let thrown = null
  try {
    await mergeCheckouts(null, '', wt, {}, 'merge')
  } catch (error) {
    thrown = error
  }
  assert.ok(thrown, '有冲突时必须抛错')
  assert.match(thrown.message, /冲突/u)
  assert.ok(Array.isArray(thrown.conflicts) && thrown.conflicts.includes('a.txt'))
  assert.equal(fs.readFileSync(path.join(repo, 'a.txt'), 'utf8'), 'main side\n', '主检出不能被改')
})

test('预演只算不写：主检出在预演前后一模一样', async () => {
  const { repo, wt } = makeFixture()
  commitIn(wt, 'b.txt', 'two\n', 'feature')
  const before = headOf(repo)

  const preview = await mergePreview(wt, {})

  assert.equal(preview.sourceBranch, 'agent/feat')
  assert.equal(preview.targetBranch, 'main')
  assert.ok(preview.files.files >= 1)
  assert.equal(preview.blocked, null)
  assert.equal(headOf(repo), before, '预演不能动仓库')
  assert.ok(!fs.existsSync(path.join(repo, 'b.txt')), '预演不能把文件搬过去')
})

test('预演报出三种策略各自能不能用', async () => {
  const { repo, wt } = makeFixture()
  commitIn(repo, 'c.txt', 'three\n', 'main moves on')
  commitIn(wt, 'b.txt', 'two\n', 'feature')

  const preview = await mergePreview(wt, {})

  assert.equal(preview.strategies.ff.available, false, '主线走过后快进不了')
  assert.equal(preview.strategies.merge.available, true)
  assert.equal(preview.strategies.rebase.available, true)
})
