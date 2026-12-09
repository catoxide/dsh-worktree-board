/**
 * 模型工具层的行为。
 *
 * 工具是 AI 唯一的入口，所以这里钉住三件事：
 *   - 工具面就是那五个，不多不少（多一个就多一条绕过安全的路）；
 *   - 合并方式必须显式选，不替 AI 做主；
 *   - 插件自己所在的仓库，AI 合不进去。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { registerWorktreeTools } from '../src/tools.js'

function git(cwd, args) {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8', windowsHide: true, maxBuffer: 16 * 1024 * 1024,
  })
}

/** git 报的是正斜杠路径，Node 的 path.join 是反斜杠 —— 比之前先归一。 */
function norm(p) {
  return String(p).replace(/\\/gu, '/').toLowerCase()
}

function makeFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wtb-tools-'))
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
  fs.writeFileSync(path.join(wt, 'b.txt'), 'two\n')
  git(wt, ['add', '-A'])
  git(wt, ['commit', '-m', 'feature'])
  return { dir, repo, wt }
}

/** 假宿主：只提供工具层要用的那几个入口。 */
function makeHost(repo, overrides = {}) {
  return {
    selfRepoRoot: () => null,
    dirtyPaths: async () => ({ tracked: [], untracked: [] }),
    listRefs: async () => [],
    previewMerge: async () => ({
      source: 'src', target: 'dst', sourceBranch: 'agent/feat', targetBranch: 'main',
      files: { files: 1, added: 1, deleted: 0, net: 1 }, conflicts: [], blocked: null,
    }),
    mergeCheckouts: async (sourcePath, strategy) => ({
      source: sourcePath, target: 'dst', sourceBranch: 'agent/feat', targetBranch: 'main',
      strategy, files: { files: 1, added: 1, deleted: 0, net: 1 }, conflicts: [],
    }),
    ...overrides,
  }
}

function setup(repo, host) {
  const registered = []
  const ctx = {
    tools: { register: (tool) => registered.push(tool) },
    workingDirectory: { get: () => repo, defaultDirectory: repo },
  }
  registerWorktreeTools(ctx, { repository: repo }, host ?? makeHost(repo))
  const byName = new Map(registered.map((tool) => [tool.name, tool]))
  return { registered, byName }
}

test('只注册五个工具：看和合，没有丢弃 / 建检出', () => {
  const { repo } = makeFixture()
  const { registered } = setup(repo)
  const names = registered.map((tool) => tool.name).sort()
  assert.deepEqual(names, [
    'worktree_branch',
    'worktree_list',
    'worktree_merge',
    'worktree_merge_preview',
    'worktree_status',
  ])
  for (const tool of registered) {
    assert.equal(typeof tool.description, 'string')
    assert.ok(tool.description.length > 20, `${tool.name} 的说明太短，模型看不懂`)
    assert.equal(typeof tool.execute, 'function')
  }
})

test('worktree_list 报出内容差，而不是提交条数', async () => {
  const { repo } = makeFixture()
  const { byName } = setup(repo)
  const result = await byName.get('worktree_list').execute({}, {})
  assert.equal(norm(result.repository), norm(repo))
  assert.equal(result.base, 'main')
  assert.equal(result.checkouts.length, 2)
  const feat = result.checkouts.find((c) => c.branch === 'agent/feat')
  assert.equal(feat.primary, false)
  assert.ok(feat.ahead.files >= 1, '领先要按内容算')
  assert.equal(feat.aheadCommits, 1)
})

test('worktree_status 能按分支名找到检出，并列出未提交文件', async () => {
  const { repo, wt } = makeFixture()
  fs.writeFileSync(path.join(wt, 'dirty.txt'), 'x\n')
  const host = makeHost(repo, { dirtyPaths: async () => ({ tracked: [], untracked: ['dirty.txt'] }) })
  const { byName } = setup(repo, host)
  const result = await byName.get('worktree_status').execute({ checkout: 'agent/feat' }, {})
  assert.equal(result.checkout.branch, 'agent/feat')
  assert.deepEqual(result.files, ['?? dirty.txt'])
})

test('找不到检出时要说清现在有哪些', async () => {
  const { repo } = makeFixture()
  const { byName } = setup(repo)
  await assert.rejects(
    () => byName.get('worktree_status').execute({ checkout: 'nope' }, {}),
    /agent\/feat/u,
  )
})

test('合并方式必须显式给，不给就拒绝', async () => {
  const { repo, wt } = makeFixture()
  const { byName } = setup(repo)
  const tool = byName.get('worktree_merge')
  await assert.rejects(() => tool.execute({ checkout: 'agent/feat' }, {}), /strategy/u)
  await assert.rejects(
    () => tool.execute({ checkout: 'agent/feat', strategy: 'squash' }, {}),
    /strategy/u,
  )
})

test('合并方式选了就照着传给宿主', async () => {
  const { repo } = makeFixture()
  let seen = null
  const host = makeHost(repo, {
    mergeCheckouts: async (sourcePath, strategy) => {
      seen = { sourcePath, strategy }
      return { source: sourcePath, target: 'dst', sourceBranch: 'agent/feat', targetBranch: 'main', strategy, files: {}, conflicts: [] }
    },
  })
  const { byName } = setup(repo, host)
  const result = await byName.get('worktree_merge').execute({ checkout: 'agent/feat', strategy: 'rebase' }, {})
  assert.equal(seen.strategy, 'rebase')
  assert.equal(result.strategy, 'rebase')
})

test('插件自己所在的仓库，AI 合不进去', async () => {
  const { repo } = makeFixture()
  const host = makeHost(repo, { selfRepoRoot: () => repo })
  const { byName } = setup(repo, host)
  await assert.rejects(
    () => byName.get('worktree_merge').execute({ checkout: 'agent/feat', strategy: 'merge' }, {}),
    /自己/u,
  )
})

test('预演只算不写：宿主收到的是同一个源检出', async () => {
  const { repo, wt } = makeFixture()
  let asked = null
  const host = makeHost(repo, {
    previewMerge: async (sourcePath) => {
      asked = sourcePath
      return { source: sourcePath, target: 'dst', sourceBranch: 'agent/feat', targetBranch: 'main', files: {}, conflicts: [], blocked: null }
    },
  })
  const { byName } = setup(repo, host)
  const result = await byName.get('worktree_merge_preview').execute({ checkout: 'agent/feat' }, {})
  assert.equal(norm(asked), norm(wt))
  assert.equal(result.sourceBranch, 'agent/feat')
})
