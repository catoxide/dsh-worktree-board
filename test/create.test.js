/**
 * 新建检出的真仓库测试。
 *
 * 起点分支不存在时，git 只给一句 "invalid reference" —— 什么线索都没有。
 * 这里钉住的是「先自己验、把现有分支和相近的摆出来」，以及失败时不留半截目录和分支。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { createCheckout } from '../index.js'

function git(cwd, args) {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8', windowsHide: true, maxBuffer: 16 * 1024 * 1024,
  })
}

/** 一个主检出 + 一条别的分支（agent/wt-ee0117），用来验「相近的分支」提示。 */
function makeFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wtb-create-'))
  const repo = path.join(dir, 'repo')
  fs.mkdirSync(repo)
  git(repo, ['init', '-b', 'main'])
  git(repo, ['config', 'user.name', 'test'])
  git(repo, ['config', 'user.email', 'test@local'])
  git(repo, ['config', 'commit.gpgsign', 'false'])
  fs.writeFileSync(path.join(repo, 'a.txt'), 'one\n')
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-m', 'init'])
  git(repo, ['branch', 'agent/wt-ee0117'])
  return { dir, repo }
}

function fakeCtx(cwd) {
  return {
    agents: { get: () => ({ session: 's1' }) },
    workingDirectory: { get: () => cwd, set: async (_agent, target) => target },
  }
}

test('起点分支不存在：说清不存在、摆出相近的分支，且不留半截目录和分支', async () => {
  const { dir, repo } = makeFixture()

  await assert.rejects(
    () => createCheckout(fakeCtx(repo), 's1', '新检出', 'agent/wt-ee01', {}),
    (error) => {
      assert.match(error.message, /起点 agent\/wt-ee01 不存在/u)
      assert.match(error.message, /agent\/wt-ee0117/u, '应提示相近的分支')
      return true
    },
  )

  const baseDir = path.join(dir, '_worktrees')
  const created = fs.existsSync(baseDir) ? fs.readdirSync(baseDir).filter((name) => name !== '.names.json') : []
  assert.deepEqual(created, [], '失败时不该留下检出目录')
  assert.ok(!git(repo, ['branch', '--list', 'agent/*']).includes('agent/wt-ee01-'), '失败时不该留下分支')
})

test('起点存在：照常建出检出和分支', async () => {
  const { repo } = makeFixture()

  const result = await createCheckout(fakeCtx(repo), 's1', '新检出', 'agent/wt-ee0117', {})

  assert.ok(fs.existsSync(result.path), '检出目录应当建出来')
  assert.equal(result.branch, `agent/${result.id}`)
  assert.ok(git(repo, ['branch', '--list', result.branch]).includes(result.branch), '分支应当建出来')
  assert.equal(result.base, 'agent/wt-ee0117')
})
