/**
 * dsh-worktree-board — 主机半。
 *
 * 「我的工作落在哪个分支里」这件事有三个动作：看清楚、切过去、开一条新的。
 * 浏览器半渲染右侧栏页面，本文件负责它需要的全部数据与副作用：
 *
 *   GET  /dsh-worktree/api/state?session=<id>   扫仓库里的所有检出 + 当前会话目录
 *   POST /dsh-worktree/api/action               { session, op: 'enter' | 'create', ... }
 *
 * 约束：
 * - 只接受本机回环页面的请求（自定义请求头 + Host/Origin 校验），别的网页不能借道切目录；
 * - 切目录只允许切到「本仓库已登记的检出」，不接受任意路径；
 * - 副作用全部走宿主服务：ctx.workingDirectory.set / ctx.worktrees.create，
 *   和 Agent 的 working_directory / create_worktree 工具是同一套实现。
 */
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { execFile, execFileSync, spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

export const name = 'worktree-board'
export const inject = ['webServer', 'workingDirectory', 'agents']

const BUNDLE_DIR = path.dirname(fileURLToPath(import.meta.url))
const RENAME_SCRIPT = path.join(BUNDLE_DIR, 'rename-window.ps1')

/** 启动后把窗口标题改成实例名 —— 多个客户端同时开时才分得清。失败只是标题不变。 */
function renameClientWindow(title, gameDir) {
  try {
    const child = spawn('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-File', RENAME_SCRIPT, '-Title', title, '-Match', gameDir,
    ], { detached: true, stdio: 'ignore', windowsHide: true })
    child.unref()
  } catch { /* 锦上添花，失败不影响游戏 */ }
}

const API_BASE = '/dsh-worktree/api'
const GATE_HEADER = 'x-dsh-worktree-board'
const LOOPBACK_ADDRESS = /^(127\.\d+\.\d+\.\d+|localhost|\[::1\]|::1)(:(\d+))?$/u
const CACHE_MS = 2500
/**
 * 状态缓存的代际。每次「写操作」完成后自增：
 * 操作开始前清缓存是没用的 —— 操作那几十毫秒里并发进来的读会把旧状态重新写回去，
 * 随后的刷新正好读到它。用代际号让操作期间写入的条目直接作废。
 */
let stateEpoch = 0
function invalidateState(cache) {
  stateEpoch += 1
  cache.clear()
}
const RESERVED_RUN_DIRS = new Set([
  'client', 'server', 'gameTestServer', 'junit', 'data', 'downloads',
  'logs', 'mods', 'config', 'defaultconfigs', 'crash-reports', 'saves', 'resourcepacks',
])

// ─────────────────────────────────────────────────────────────── git 原语

function runGit(cwd, args, maxBuffer = 16 * 1024 * 1024) {
  return new Promise((resolve) => {
    execFile('git', ['-C', cwd, ...args], { maxBuffer, windowsHide: true }, (error, stdout, stderr) => {
      resolve({
        ok: !error,
        out: String(stdout ?? ''),
        err: String(stderr ?? '').trim(),
      })
    })
  })
}

/** 未提交条目分两类：改过的（合并会覆盖它）和纯未跟踪的（合并一般不碰）。 */
function splitStatus(porcelainOut) {
  const lines = String(porcelainOut ?? '').split('\n').filter((line) => line !== '')
  return {
    tracked: lines.filter((line) => !line.startsWith('??')),
    untracked: lines.filter((line) => line.startsWith('??')),
  }
}

function parseShortstat(text) {
  let files = 0
  let added = 0
  let deleted = 0
  const f = /(\d+)\s+files? changed/u.exec(text)
  const a = /(\d+)\s+insertions?\(\+\)/u.exec(text)
  const d = /(\d+)\s+deletions?\(-\)/u.exec(text)
  if (f) files = Number(f[1])
  if (a) added = Number(a[1])
  if (d) deleted = Number(d[1])
  return { files, added, deleted, net: added - deleted }
}

/** 从任意目录向上找仓库根；worktree 里的 .git 是文件，master 的 rev-parse 同样认。 */
async function findRepo(from) {
  if (typeof from !== 'string' || from.trim() === '') return null
  const probe = await runGit(from, ['rev-parse', '--show-toplevel'])
  if (!probe.ok) return null
  const root = probe.out.trim()
  return root === '' ? null : root
}

async function listWorktrees(repoRoot) {
  const res = await runGit(repoRoot, ['worktree', 'list', '--porcelain'])
  if (!res.ok) throw new Error(`git worktree list 失败：${res.err || '未知错误'}`)
  const entries = []
  let cur = null
  for (const line of res.out.split('\n')) {
    if (line.startsWith('worktree ')) {
      if (cur) entries.push(cur)
      cur = { path: line.slice(9).trim(), head: '', branch: '', detached: false }
    } else if (line.startsWith('HEAD ') && cur) {
      cur.head = line.slice(5).trim()
    } else if (line.startsWith('branch refs/heads/') && cur) {
      cur.branch = line.slice(18).trim()
    } else if (line === 'detached' && cur) {
      cur.branch = '(detached)'
      cur.detached = true
    }
  }
  if (cur) entries.push(cur)
  return entries.filter((entry) => {
    try {
      return fs.statSync(entry.path).isDirectory()
    } catch {
      return false
    }
  })
}

function parseRefs(text) {
  if (typeof text !== 'string' || text.trim() === '') return []
  return text
    .replace(/^[\s(]+/u, '')
    .replace(/[\s)]+$/u, '')
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part !== '')
    .map((part) => (part.startsWith('HEAD -> ') ? part.slice(8).trim() : part))
}

/** 提交图：按 git 的 date-order 顺序自己分泳道，产出「圆点 + 连线」需要的几何数据。 */
async function buildGraph(repoRoot, refs, depth, trunkChain) {
  const format = '%H%x1f%P%x1f%h%x1f%s%x1f%d'
  const res = await runGit(repoRoot, ['log', '--date-order', `-n${depth}`, `--format=${format}`, ...refs])
  if (!res.ok) return { nodes: [], laneCount: 0, error: res.err || 'git log 失败' }

  const commits = []
  for (const raw of res.out.split('\n')) {
    if (raw.trim() === '') continue
    const [full, parentText, short, subject, decoration] = raw.split('\u001f')
    commits.push({
      full,
      short,
      parents: String(parentText ?? '').split(' ').filter(Boolean),
      subject: subject ?? '',
      refs: parseRefs(decoration ?? ''),
    })
  }

  // 主干 = base 的第一父链，永远占 0 号泳道；分支只允许用 ≥1 的泳道。
  // 分支遇到主干上的提交时并进去（画一条并入线），而不是把主干挤到右边——
  // 泳道序号决定颜色（client.js 的 LANE_COLORS），主干一跳道就会换色。
  const trunk = trunkChain instanceof Set ? trunkChain : new Set()
  const lanes = []
  const nodes = []
  const joins = new Map() // sha → 需要在这一行并入的泳道（在父提交那行画收线）
  let laneCount = 0

  /** 给非主干提交找泳道：0 号留给主干，从 1 号开始找空位。 */
  const allocateBranchLane = (sha) => {
    for (let index = 1; index < lanes.length; index += 1) {
      if (lanes[index] === null) { lanes[index] = sha; return index }
    }
    lanes.push(sha)
    return lanes.length - 1
  }

  for (const commit of commits) {
    // 这个提交的落点：已经有泳道在等它就复用，否则开一条（主干固定 0）
    let lane = lanes.indexOf(commit.full)
    if (lane === -1) {
      if (trunk.has(commit.full) && lanes[0] == null) {
        lane = 0
        lanes[0] = commit.full
      } else {
        lane = allocateBranchLane(commit.full)
      }
    }
    // 同一提交被多条泳道盯着：左边那条继续，其余在本行并入（画成 |/ 的收线）
    const incoming = []
    for (let index = lane + 1; index < lanes.length; index += 1) {
      if (lanes[index] === commit.full) incoming.push(index)
    }
    const before = lanes.slice()
    for (const index of incoming) lanes[index] = null

    const edges = []
    if (commit.parents.length === 0) {
      lanes[lane] = null
    } else {
      const first = commit.parents[0]
      const existing = lanes.indexOf(first)
      if (existing !== -1 && existing !== lane) {
        if (existing > lane) {
          // 父提交在右边：本泳道接管它（主干不跳道），右边那条稍后在父提交那行并入
          lanes[lane] = first
          edges.push({ lane })
          const set = joins.get(first) ?? new Set()
          set.add(existing)
          joins.set(first, set)
        } else {
          // 父提交在左边（多是主干）：本泳道到此为止，画一条斜线过去
          lanes[lane] = null
          edges.push({ lane: existing })
        }
      } else {
        lanes[lane] = first
        edges.push({ lane })
      }
      for (let index = 1; index < commit.parents.length; index++) {
        const parent = commit.parents[index]
        let target = lanes.indexOf(parent)
        if (target === -1) {
          if (trunk.has(parent) && lanes[0] == null) {
            target = 0
            lanes[0] = parent
          } else {
            target = allocateBranchLane(parent)
          }
        }
        edges.push({ lane: target })
      }
    }
    while (lanes.length > 0 && lanes[lanes.length - 1] === null) lanes.pop()
    const after = lanes.slice()

    const used = new Set([lane])
    const width = Math.max(before.length, after.length)
    for (let index = 0; index < width; index++) {
      if (before[index] != null) used.add(index)
      if (after[index] != null) used.add(index)
    }
    for (const edge of edges) used.add(edge.lane)
    const usedList = [...used].sort((a, b) => a - b)
    laneCount = Math.max(laneCount, usedList[usedList.length - 1] + 1)

    const extraIncoming = [...(joins.get(commit.full) ?? [])].filter((item) => item !== lane)
    joins.delete(commit.full)

    nodes.push({
      sha: commit.short,
      full: commit.full,
      subject: commit.subject,
      refs: commit.refs,
      parents: commit.parents.map((parent) => parent.slice(0, 7)),
      lane,
      above: before[lane] != null,
      below: after[lane] != null,
      used: usedList,
      edges,
      incoming: extraIncoming,
      merge: commit.parents.length > 1,
    })
  }
  return { nodes, laneCount }
}

async function refExists(repoRoot, ref) {
  const res = await runGit(repoRoot, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])
  return res.ok
}

/** 新建检出时可选的上游：本地分支 + 远端分支 + tag，最近的排前面。 */
async function listRefs(repoRoot) {
  // 注意：for-each-ref 不认 %x1f 这类转义，分隔符只能写字面量（真 tab）
  const res = await runGit(repoRoot, [
    'for-each-ref', '--format=%(refname:short)\t%(objectname:short)', '--sort=-committerdate',
    'refs/heads', 'refs/remotes', 'refs/tags',
  ])
  if (!res.ok) return []
  const refs = []
  for (const line of res.out.split('\n')) {
    if (line.trim() === '') continue
    const [name, head] = line.split('\t')
    if (!name || name.endsWith('/HEAD') || name === 'HEAD') continue
    refs.push({ name, head: (head ?? '').trim() })
    if (refs.length >= 40) break
  }
  return refs
}

function listInstances(checkoutPath) {
  const runDir = path.join(checkoutPath, 'run')
  let names = []
  try {
    names = fs.readdirSync(runDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !RESERVED_RUN_DIRS.has(entry.name))
      .filter((entry) => {
        const dir = path.join(runDir, entry.name)
        return fs.existsSync(path.join(dir, 'mods')) || fs.existsSync(path.join(dir, 'options.txt'))
      })
      .map((entry) => entry.name)
  } catch { /* 没有 run/ */ }
  const initialized = fs.existsSync(path.join(runDir, 'mods')) || fs.existsSync(path.join(runDir, 'options.txt'))
  if (!fs.existsSync(runDir)) return { exists: false, names, note: '未建实例（run/ 未生成）' }
  if (names.length > 0) return { exists: true, names, note: `默认 run/ + ${names.length} 个实例` }
  return { exists: true, names, note: initialized ? '默认实例 run/' : 'run/ 未初始化（缺 mods/）' }
}

function newestJar(checkoutPath) {
  const libs = path.join(checkoutPath, 'build', 'libs')
  try {
    const jars = fs.readdirSync(libs)
      .filter((file) => file.toLowerCase().endsWith('.jar') && !/-sources|-javadoc/iu.test(file))
    if (jars.length === 0) return null
    let latest = 0
    for (const jar of jars) {
      try {
        latest = Math.max(latest, fs.statSync(path.join(libs, jar)).mtimeMs)
      } catch { /* 忽略 */ }
    }
    return { count: jars.length, latest: latest === 0 ? null : new Date(latest).toISOString() }
  } catch {
    return null
  }
}

// ─────────────────────────────────────────────────────────────── 状态扫描

/**
 * 真正待合入的提交数：`git cherry` 按 patch-id 判等价 —— 已经在 base 里有等价补丁的
 * 提交不算，`--no-ff` 同步产生的合并提交也不计（git cherry 本身跳过 merge）。
 * 返回 null 表示判定失败，调用方退回用提交条数。
 */
async function pendingCommitCount(dir, base, head) {
  const res = await runGit(dir, ['cherry', base, head])
  if (!res.ok) return null
  return res.out.split('\n').filter((line) => line.startsWith('+')).length
}

async function checkoutState(entry, base, sessionCwd, primaryPath) {  const dir = entry.path
  const name = path.basename(dir)
  const out = {
    name,
    path: dir,
    primary: false,
    branch: entry.branch || '(detached)',
    head: '',
    headFull: entry.head,
    subject: '',
    when: '',
    ahead: 0,
    aheadRaw: 0,
    behind: 0,
    committed: { files: 0, added: 0, deleted: 0, net: 0 },
    dirty: { files: 0, added: 0, deleted: 0, net: 0, untracked: 0 },
    instances: { exists: false, names: [], note: '未建实例（run/ 未生成）' },
    jar: null,
    current: false,
  }

  const log = await runGit(dir, ['log', '-1', '--format=%h%x00%ad%x00%s', '--date=format:%m-%d %H:%M'])
  if (log.ok && log.out.trim() !== '') {
    const [short, when, subject] = log.out.replace(/\n$/u, '').split('\u0000')
    out.head = short ?? ''
    out.when = when ?? ''
    out.subject = subject ?? ''
  }

  if (out.headFull && base) {
    const lr = await runGit(dir, ['rev-list', '--left-right', '--count', `${base}...${out.headFull}`])
    if (lr.ok) {
      const m = /^(\d+)\s+(\d+)$/u.exec(lr.out.trim())
      if (m) {
        out.behind = Number(m[1])
        out.aheadRaw = Number(m[2])
        // 领先只算「真正待合入的改动」：同步用的 --no-ff 合并提交、
        // 以及已经用别的 sha 进到 base 的等价补丁都不算 —— 否则会出现
        // 「领先 1、点合并进去却什么都没有」。
        const pending = await pendingCommitCount(dir, base, out.headFull)
        out.ahead = pending === null ? out.aheadRaw : pending
      }
    }
    if (out.ahead > 0) {
      const ds = await runGit(dir, ['diff', '--shortstat', `${base}...${out.headFull}`])
      if (ds.ok) out.committed = parseShortstat(ds.out)
    }
  }

  // -uall：把未跟踪目录拆成文件，才能数它们的行数；只报目录名的话永远只知道「有 1 个未跟踪」
  const status = await runGit(dir, ['status', '--porcelain', '-uall'])
  if (status.ok) {
    const lines = status.out.split('\n').filter((line) => line !== '')
    const untrackedPaths = lines
      .filter((line) => line.startsWith('?? '))
      .map((line) => line.slice(3).trim().replace(/^"|"$/gu, ''))
    const tracked = lines.length - untrackedPaths.length
    const dirty = { files: 0, added: 0, deleted: 0, net: 0, untracked: untrackedPaths.length, newAdded: 0, newSkipped: 0 }
    if (tracked > 0) {
      const ds = await runGit(dir, ['diff', 'HEAD', '--shortstat'])
      const stat = ds.ok ? parseShortstat(ds.out) : { files: 0, added: 0, deleted: 0, net: 0 }
      dirty.files = stat.files === 0 ? tracked : stat.files
      dirty.added = stat.added
      dirty.deleted = stat.deleted
      dirty.net = stat.net
    }
    // 新增文件的行数也算进「未提交」：它们是成品的一部分，只报个数等于看不见工作量
    let scanned = 0
    for (const rel of untrackedPaths) {
      if (scanned >= 400) { dirty.newSkipped = untrackedPaths.length - scanned; break }
      scanned += 1
      const counted = countFileLines(path.join(dir, rel))
      if (counted !== null) dirty.newAdded += counted
    }
    out.dirty = dirty
  }

  out.instances = listInstances(dir)
  out.jar = newestJar(dir)
  out.design = designDrift(primaryPath, dir)
  out.shared = SHARED_LINKS.map((name) => ({
    name,
    linked: isJunction(path.join(dir, name)),
    present: fs.existsSync(path.join(dir, name)),
  })).filter((item) => item.present)
  out.current = typeof sessionCwd === 'string'
    && sessionCwd !== ''
    && path.resolve(sessionCwd).toLowerCase() === path.resolve(dir).toLowerCase()
  return out
}

/** 递归列出目录下的文件（相对路径，正斜杠）。 */
function listFilesDeep(dir) {
  const out = []
  const walk = (abs, rel) => {
    let entries = []
    try { entries = fs.readdirSync(abs, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      const childRel = rel === '' ? entry.name : `${rel}/${entry.name}`
      if (entry.isDirectory()) walk(path.join(abs, entry.name), childRel)
      else out.push(childRel)
    }
  }
  walk(dir, '')
  return out
}

/** 这个检出的 design/ 和主检出那份差多少：每个检出各改各的，差异要看得见。 */
function designDrift(primaryPath, checkoutPath) {
  const info = { present: false, files: 0, pending: 0, storeFiles: 0, source: 'primary' }
  const local = path.join(checkoutPath, 'design')
  info.present = fs.existsSync(local)
  if (info.present) {
    try {
      info.files = listFilesDeep(local).length
    } catch { /* 读不了就当 0 */ }
  }
  const source = primaryPath ? path.join(primaryPath, 'design') : null
  if (!source || !fs.existsSync(source)) return info
  let sourceFiles = []
  try { sourceFiles = listFilesDeep(source) } catch { sourceFiles = [] }
  info.storeFiles = sourceFiles.length
  for (const rel of sourceFiles) {
    const mine = path.join(local, rel)
    try {
      if (!fs.readFileSync(mine).equals(fs.readFileSync(path.join(source, rel)))) info.pending += 1
    } catch { info.pending += 1 }
  }
  return info
}

function isJunction(dirPath) {
  try {
    return fs.lstatSync(dirPath).isSymbolicLink()
  } catch {
    return false
  }
}

/** 未跟踪文件没有 diff 可用，只能自己数行；二进制 / 超大文件只记个数，不数行。 */
function countFileLines(file) {
  let fd = null
  try {
    const stat = fs.statSync(file)
    if (!stat.isFile() || stat.size > 8 * 1024 * 1024) return null
    if (stat.size === 0) return 0
    fd = fs.openSync(file, 'r')
    const chunk = Buffer.alloc(256 * 1024)
    let lines = 0
    let last = 10
    let head = true
    for (;;) {
      const read = fs.readSync(fd, chunk, 0, chunk.length, null)
      if (read <= 0) break
      for (let i = 0; i < read; i += 1) {
        if (head && i < 8192 && chunk[i] === 0) return null // 二进制
        if (chunk[i] === 10) lines += 1
      }
      head = false
      last = chunk[read - 1]
    }
    return last === 10 ? lines : lines + 1
  } catch {
    return null
  } finally {
    if (fd !== null) { try { fs.closeSync(fd) } catch { /* 忽略 */ } }
  }
}

async function buildState(ctx, config, sessionId, cache) {
  let agent
  try {
    agent = typeof sessionId === 'string' && sessionId !== '' ? ctx.agents.get(sessionId) : undefined
  } catch {
    agent = undefined
  }

  const sessionCwd = agent
    ? ctx.workingDirectory.get(agent.session)
    : (typeof config.repository === 'string' ? config.repository : undefined)

  let repoRoot = null
  if (typeof config.repository === 'string' && config.repository.trim() !== '') {
    repoRoot = await findRepo(config.repository.trim())
  }
  if (repoRoot === null && sessionCwd) repoRoot = await findRepo(sessionCwd)
  if (repoRoot === null) repoRoot = await findRepo(ctx.workingDirectory.defaultDirectory)

  const payload = {
    session: { id: sessionId ?? null, cwd: sessionCwd ?? null, live: agent !== undefined },
    repo: { root: repoRoot, base: null, baseHead: null },
    checkouts: [],
    graph: { nodes: [], laneCount: 0 },
    refs: [],
    launches: {},
    scannedAt: new Date().toISOString(),
  }
  if (repoRoot === null) {
    payload.repo.error = '当前目录不在任何 git 仓库里；请在插件配置里写 repository（主检出路径）'
    return payload
  }

  const cacheKey = repoRoot.toLowerCase()
  const cached = cache.get(cacheKey)
  if (cached && cached.epoch === stateEpoch && Date.now() - cached.at < CACHE_MS) {
    payload.repo = cached.repo
    payload.checkouts = cached.checkouts
    payload.graph = cached.graph
    payload.refs = cached.refs ?? []
    payload.launches = describeLaunches()
    payload.design = cached.repo?.primary
      ? { path: designStoreDir(cached.repo.primary), commits: designLog(cached.repo.primary) }
      : null
    payload.scannedAt = cached.scannedAt
    // 每次都要按新的会话目录重算「当前」标记
    for (const item of payload.checkouts) {
      item.current = typeof sessionCwd === 'string' && sessionCwd !== ''
        && path.resolve(sessionCwd).toLowerCase() === path.resolve(item.path).toLowerCase()
    }
    return payload
  }

  const entries = await listWorktrees(repoRoot)
  entries.forEach((entry, index) => { entry.primary = index === 0 })

  let base = typeof config.base === 'string' && config.base.trim() !== '' ? config.base.trim() : ''
  if (base === '') {
    for (const candidate of ['main', 'master']) {
      if (await refExists(repoRoot, `refs/heads/${candidate}`)) { base = candidate; break }
    }
    if (base === '' && entries[0]?.branch) base = entries[0].branch
  }
  const baseOk = base !== '' && await refExists(repoRoot, base)
  const baseHeadRes = baseOk ? await runGit(repoRoot, ['rev-parse', '--short', base]) : { out: '' }

  payload.repo = {
    root: repoRoot,
    base: baseOk ? base : null,
    baseHead: baseOk ? baseHeadRes.out.trim() : null,
    primary: entries[0]?.path ?? null,
  }
  const names = entries[0] ? readNames(path.join(path.dirname(entries[0].path), '_worktrees')) : {}
  payload.checkouts = await Promise.all(
    entries.map(async (entry) => {
      const item = await checkoutState(entry, baseOk ? base : null, sessionCwd, entries[0]?.path ?? null)
      item.primary = entry.primary === true
      // name 只用于显示：有中文显示名就用它，注册名另放 id
      item.id = path.basename(item.path)
      const display = names[nameKey(item.path)]
      if (typeof display === 'string' && display !== '') item.name = display
      return item
    }),
  )
  payload.refs = await listRefs(repoRoot)
  payload.launches = describeLaunches()
  payload.design = entries[0]
    ? { path: designStoreDir(entries[0].path), commits: designLog(entries[0].path) }
    : null

  // 提交图的引用：基线 + 每个检出所在分支（同一分支只画一次）
  const graphRefs = []
  if (baseOk) graphRefs.push(base)
  for (const item of payload.checkouts) {
    if (item.branch && item.branch !== '(detached)' && !graphRefs.includes(item.branch)) graphRefs.push(item.branch)
  }
  const depth = Number.isInteger(config.graphDepth) && config.graphDepth > 0 ? config.graphDepth : 30
  // 主干泳道要固定的那条链：base 的第一父链（取足够深，避免行数多时只拿到半截）
  const trunkChain = new Set()
  if (baseOk) {
    const chainRes = await runGit(repoRoot, ['rev-list', '--first-parent', `-n${Math.max(depth * 6, 240)}`, base])
    for (const sha of chainRes.out.split('\n')) {
      const trimmed = sha.trim()
      if (trimmed !== '') trunkChain.add(trimmed)
    }
  }
  payload.graph = graphRefs.length === 0
    ? { nodes: [], laneCount: 0 }
    : await buildGraph(repoRoot, graphRefs, Math.min(depth, 200), trunkChain)

  cache.set(cacheKey, {
    at: Date.now(),
    epoch: stateEpoch,
    repo: payload.repo,
    checkouts: payload.checkouts,
    graph: payload.graph,
    refs: payload.refs,
    scannedAt: payload.scannedAt,
  })
  return payload
}

// ─────────────────────────────────────────────────────────────── 动作

async function enterCheckout(ctx, sessionId, targetPath) {
  const agent = ctx.agents.get(sessionId)
  if (!agent) throw new Error('会话不在运行：先给它发一条消息，再切目录')
  const cwd = await ctx.workingDirectory.set(agent, targetPath)
  return { cwd }
}

/** 列出这些路径下「被忽略、因而 git checkout 不出来」的文件（相对路径，正斜杠）。 */
function listIgnoredFiles(repoRoot, scopes) {
  const res = execFileSync('git', [
    '-C', repoRoot, 'ls-files', '-o', '-i', '--exclude-standard', '-z', '--', ...scopes,
  ], { windowsHide: true, maxBuffer: 16 * 1024 * 1024 })
  return String(res).split('\u0000').filter((item) => item !== '')
}

// 资料目录：里面有多个嵌套 git 仓库、还有 318 个超过 240 字符的路径，塞不进 git 库，
// 每个检出都复制 232 MB 也不划算。用目录联接共享主检出那一份（只读用途）。
const SHARED_LINKS = ['Deprecated&References']

// ─────────────────────────────────────────────────────────────── design 库
//
// design/ 被 .gitignore 排除，代码分支合并不了它。所以单独维护一个内层 git 仓库
// `<主检出>/.design-store`（分支 design）：代码合并时，把那个检出的 design/ 写成
// 库里的一次提交——这样 design 也有自己的提交历史，面板里能切过去看。

const DESIGN_STORE_NAME = '.design-store'

function designStoreDir(primaryPath) {
  return path.join(primaryPath, DESIGN_STORE_NAME)
}

function storeGit(cwd, args) {
  try {
    return execFileSync('git', ['-C', cwd, ...args], { windowsHide: true, maxBuffer: 32 * 1024 * 1024 }).toString()
  } catch {
    return ''
  }
}

/** 建库（如果还没有）并让外层忽略它（.git/info/exclude，本地文件，不进版本库）。 */
function ensureDesignStore(primaryPath) {
  const store = designStoreDir(primaryPath)
  if (!fs.existsSync(path.join(store, '.git'))) {
    fs.mkdirSync(store, { recursive: true })
    storeGit(store, ['init', '-b', 'design'])
  }
  try {
    const file = path.join(primaryPath, '.git', 'info', 'exclude')
    const body = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : ''
    if (!body.split('\n').some((line) => line.trim() === `${DESIGN_STORE_NAME}/`)) {
      fs.writeFileSync(file, `${body}${body.endsWith('\n') || body === '' ? '' : '\n'}${DESIGN_STORE_NAME}/\n`, 'utf8')
    }
  } catch { /* 忽略不了也不致命 */ }
  return store
}

/** 把某个来源的 design/ 写进设计库并提交；有变化才提交，返回是否产生了提交。 */
function commitDesignToStore(primaryPath, sourceRoot, message) {
  const store = ensureDesignStore(primaryPath)
  const source = path.join(sourceRoot, 'design')
  const files = fs.existsSync(source) ? listFilesDeep(source) : []
  const keep = new Set(files)
  const storeDesign = path.join(store, 'design')
  for (const rel of listFilesDeep(storeDesign)) {
    if (keep.has(rel)) continue
    try { fs.rmSync(path.join(storeDesign, rel), { force: true }) } catch { /* 忽略 */ }
  }
  for (const rel of files) {
    const from = path.join(source, rel)
    const to = path.join(storeDesign, rel)
    try {
      fs.mkdirSync(path.dirname(to), { recursive: true })
      let same = false
      try {
        same = fs.statSync(from).size === fs.statSync(to).size
          && fs.readFileSync(from).equals(fs.readFileSync(to))
      } catch { same = false }
      if (!same) fs.copyFileSync(from, to)
    } catch { /* 单个文件失败不影响整体 */ }
  }
  storeGit(store, ['add', '-A'])
  if (storeGit(store, ['status', '--porcelain']).trim() === '') {
    return { files: files.length, committed: false }
  }
  storeGit(store, [
    '-c', 'user.name=worktree-board', '-c', 'user.email=board@local',
    'commit', '-q', '-m', message,
  ])
  return { files: files.length, committed: true }
}

/** 读设计库 HEAD 里 design/ 下的文件内容（作为三方合并的 base）。 */
function storeDesignBase(primaryPath) {
  const store = designStoreDir(primaryPath)
  const base = new Map()
  if (!fs.existsSync(path.join(store, '.git'))) return base
  const list = storeGit(store, ['ls-tree', '-r', '--name-only', 'HEAD', '--', 'design/'])
    .split('\n').filter((line) => line !== '')
  for (const item of list) {
    const rel = item.replace(/^design\//u, '')
    const body = storeGit(store, ['show', `HEAD:${item}`])
    base.set(rel, body)
  }
  return base
}

function readTree(root) {
  const dir = path.join(root, 'design')
  const map = new Map()
  if (!fs.existsSync(dir)) return map
  for (const rel of listFilesDeep(dir)) {
    try { map.set(rel, fs.readFileSync(path.join(dir, rel), 'utf8')) } catch { /* 跳过 */ }
  }
  return map
}

/**
 * design 的三方合并计划：base = 设计库 HEAD（上次合并后的状态），
 * ours = 主检出的 design/，theirs = 被合并检出的 design/。
 * 双方都改过同一文件 ⇒ 冲突，交给人处理（和代码合并一样先拦下来）。
 */
function designMergePlan(primaryPath, sourcePath) {
  const base = storeDesignBase(primaryPath)
  const ours = readTree(primaryPath)
  const theirs = readTree(sourcePath)
  const rels = new Set([...base.keys(), ...ours.keys(), ...theirs.keys()])
  const plan = { update: [], remove: [], conflict: [], unchanged: 0, theirsFiles: theirs.size, oursFiles: ours.size }
  for (const rel of rels) {
    const b = base.has(rel) ? base.get(rel) : null
    const o = ours.has(rel) ? ours.get(rel) : null
    const t = theirs.has(rel) ? theirs.get(rel) : null
    if (o === t) continue
    if (b === o) { // 主检出没动过 → 直接取 theirs（包括删除）
      if (t === null) plan.remove.push(rel)
      else plan.update.push(rel)
      continue
    }
    if (b === t) { plan.unchanged += 1; continue } // 源检出没动过 → 保留主检出
    plan.conflict.push(rel)
  }
  return plan
}

/** 执行合并计划：把 theirs 的改动落进主检出。 */
function applyDesignPlan(primaryPath, sourcePath, plan) {
  let applied = 0
  for (const rel of plan.update) {
    const from = path.join(sourcePath, 'design', rel)
    const to = path.join(primaryPath, 'design', rel)
    try {
      fs.mkdirSync(path.dirname(to), { recursive: true })
      fs.copyFileSync(from, to)
      applied += 1
    } catch { /* 单个失败不影响其它 */ }
  }
  for (const rel of plan.remove) {
    try { fs.rmSync(path.join(primaryPath, 'design', rel), { force: true }); applied += 1 } catch { /* 忽略 */ }
  }
  return applied
}

/** 设计库的提交历史（新→旧），给面板画第二张图用。 */
function designLog(primaryPath, limit = 40) {
  const store = designStoreDir(primaryPath)
  if (!fs.existsSync(path.join(store, '.git'))) return []
  const out = storeGit(store, ['log', `-${limit}`, '--date=format:%m-%d %H:%M', '--format=%h%x00%ad%x00%s'])
  return out.split('\n').filter((line) => line !== '').map((line) => {
    const [sha, when, subject] = line.split('\u0000')
    return { sha: sha ?? '', when: when ?? '', subject: subject ?? '' }
  })
}

/** 资料目录用目录联接共享主检出那一份（不复制、不占空间、不会被合并碰到）。 */
function linkSharedDir(sourceDir, targetDir, name) {
  const source = path.join(sourceDir, name)
  if (!fs.existsSync(source)) return false
  const dest = path.join(targetDir, name)
  try {
    if (fs.existsSync(dest)) return false
    // 走 PowerShell 而不是 cmd：路径里的 & 和空格在单引号里最安全
    execFileSync('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-Command',
      `New-Item -ItemType Junction -Path '${dest.replace(/'/gu, "''")}' -Target '${source.replace(/'/gu, "''")}' | Out-Null`,
    ], { windowsHide: true, stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

/** 拆除联接：只删链接本身，绝不跟进目标目录（用 rmdir，对普通目录会失败而不是递归删）。 */
function unlinkSharedDir(dirPath) {
  try {
    fs.lstatSync(dirPath)
  } catch {
    return true // 都不存在了，算是干净
  }
  try {
    execFileSync('cmd', ['/c', 'rmdir', dirPath], { windowsHide: true, stdio: 'ignore' })
  } catch { /* 不是联接（普通目录会被拒绝）或正被占用 */ }
  return !fs.existsSync(dirPath)
}

/** 把 source 检出的 design/ 里与 target 不同的文件覆盖过去（合并时用）。 */
function copyDesignTree(sourceRoot, targetRoot) {
  const from = path.join(sourceRoot, 'design')
  if (!fs.existsSync(from)) return 0
  let copied = 0
  for (const rel of listFilesDeep(from)) {
    const src = path.join(from, rel)
    const dest = path.join(targetRoot, 'design', rel)
    try {
      fs.mkdirSync(path.dirname(dest), { recursive: true })
      let same = false
      try {
        same = fs.statSync(dest).size === fs.statSync(src).size
          && fs.readFileSync(dest).equals(fs.readFileSync(src))
      } catch { same = false }
      if (!same) { fs.copyFileSync(src, dest); copied += 1 }
    } catch { /* 单个文件失败不影响整体 */ }
  }
  return copied
}

/** 把主检出的 design/ 铺到某个检出里（每个检出各有一份，之后各自读写）。 */
function copyDesignFromPrimary(primaryPath, targetPath) {
  const source = path.join(primaryPath, 'design')
  if (!fs.existsSync(source)) return 0
  const dest = path.join(targetPath, 'design')
  const countTree = (dir) => {
    let total = 0
    const walk = (abs) => {
      let entries = []
      try { entries = fs.readdirSync(abs, { withFileTypes: true }) } catch { return }
      for (const entry of entries) {
        if (entry.isDirectory()) walk(path.join(abs, entry.name))
        else total += 1
      }
    }
    walk(dir)
    return total
  }
  try {
    fs.mkdirSync(dest, { recursive: true })
    try {
      execFileSync('robocopy', [source, dest, '/E', '/NFL', '/NDL', '/NJH', '/NJS', '/NP'], { windowsHide: true })
    } catch (error) {
      if (Number(error?.status) >= 8) throw error // robocopy 0-7 都算成功
    }
    return countTree(source)
  } catch {
    return 0
  }
}

/** 从主检出复制构建种子（.gradle + build/neoForm），否则新检出会在 NeoForm 上 NPE。 */
function seedCheckout(primaryPath, targetPath) {
  const copy = (relative) => {
    const source = path.join(primaryPath, relative)
    if (!fs.existsSync(source)) return
    const dest = path.join(targetPath, relative)
    fs.mkdirSync(path.dirname(dest), { recursive: true })
    try {
      execFileSync('robocopy', [source, dest, '/E', '/NFL', '/NDL', '/NJH', '/NJS', '/NP'], { windowsHide: true })
    } catch (error) {
      // robocopy 0-7 都是成功；>=8 才是失败
      if (Number(error?.status) >= 8) throw new Error(`种子复制失败（${relative}）：robocopy ${error.status}`)
    }
  }
  copy('.gradle')
  copy(path.join('build', 'neoForm'))

  // design/、AGENTS.md：提交里没有（从提交复制永远拿不到），从内层 design 库铺一份过去
  const seeded = copyDesignFromPrimary(primaryPath, targetPath)
  // Deprecated&References 这类资料目录用目录联接共享，不复制
  for (const name of SHARED_LINKS) linkSharedDir(primaryPath, targetPath, name)
  return seeded
}

// ─────────────────────────────────────────────────────────────── 检出名//
// 目录名和分支名要同时满足 git 和 Windows 的规矩（git ref 不许空格、: ? * \ 等），
// 而人想用中文起名。所以拆成两层：
//   显示名（随便写，中文、空格都行）→ 只存在 _worktrees/.names.json 里，面板显示用；
//   注册名（wt-3f2a1c 这种 ASCII slug + 哈希）→ 真正的目录名和 agent/<注册名> 分支。

const DISPLAY_MAX = 40

function namesFile(baseDir) {
  return path.join(baseDir, '.names.json')
}

function readNames(baseDir) {
  try {
    const parsed = JSON.parse(fs.readFileSync(namesFile(baseDir), 'utf8'))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

function writeNames(baseDir, map) {
  try {
    fs.writeFileSync(namesFile(baseDir), `${JSON.stringify(map, null, 2)}\n`, 'utf8')
  } catch { /* 只是个标签，写不进去不影响检出 */ }
}

function nameKey(dir) {
  return path.resolve(dir).toLowerCase()
}

/** 检出显示名：登记过中文名就用中文，否则退回目录名。 */
function displayForPath(checkoutPath) {
  const dir = path.resolve(checkoutPath)
  const names = readNames(path.dirname(dir))
  const display = names[nameKey(dir)]
  return typeof display === 'string' && display !== '' ? display : path.basename(dir)
}

/** 显示名：给人看的，只要不是控制字符、不含路径分隔符就行。 */
function displayNameOf(raw) {
  const value = String(raw ?? '').trim().replace(/\s+/gu, ' ')
  if (value === '') return ''
  const length = [...value].length
  if (length > DISPLAY_MAX) throw new Error(`显示名最多 ${DISPLAY_MAX} 个字（现在 ${length} 个）`)
  if (/[\u0000-\u001f\u007f]/u.test(value)) throw new Error('显示名里不能有控制字符')
  if (/[\\/]/u.test(value)) throw new Error('显示名里不能有 / 或 \\')
  return value
}

/** 注册名：显示名里的 ASCII 部分当可读前缀，剩下的用哈希区分，保证过 git 的 ref 校验。 */
function checkoutIdFor(display, baseDir) {
  const slug = String(display).toLowerCase()
    .replace(/[^a-z0-9]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, 18) || 'wt'
  for (let size = 6; size <= 12; size += 2) {
    const hash = crypto.createHash('sha1').update(String(display)).digest('hex').slice(0, size)
    const id = `${slug}-${hash}`
    if (!fs.existsSync(path.join(baseDir, id))
      && !fs.existsSync(path.join(baseDir, `${id}.lock`))) return id
  }
  return `${slug}-${Date.now().toString(36)}`
}

async function createCheckout(ctx, sessionId, name, from, config) {
  const agent = ctx.agents.get(sessionId)
  if (!agent) throw new Error('会话不在运行：先给它发一条消息，再建检出')
  const cwd = ctx.workingDirectory.get(agent.session)
  let repoRoot = await findRepo(cwd)
  // 会话目录不在仓库里（比如停在工作区根）时退回插件配置的主检出
  if (repoRoot === null && typeof config?.repository === 'string' && config.repository.trim() !== '') {
    repoRoot = await findRepo(config.repository.trim())
  }
  if (repoRoot === null) throw new Error(`当前目录不在 git 仓库里：${cwd}；请在插件配置里写 repository`)
  const entries = await listWorktrees(repoRoot)
  const primary = entries[0]
  if (!primary) throw new Error('找不到主检出')

  // 放在主检出旁边的 _worktrees\<注册名>，和现有约定一致；
  // 不用 DSH 的 worktrees.create —— 它会塞进 <当前检出>/.agents/worktrees/（嵌套），
  // 而且不种子构建缓存，新检出必然在 NeoForm 上失败。
  const label = typeof name === 'string' && name.trim() !== '' ? name.trim() : `dsh-${Date.now().toString(36)}`
  const baseDir = path.join(path.dirname(primary.path), '_worktrees')
  fs.mkdirSync(baseDir, { recursive: true })
  const id = checkoutIdFor(label, baseDir)
  const targetPath = path.join(baseDir, id)
  if (fs.existsSync(targetPath)) throw new Error(`目录已存在：${targetPath}`)
  const branch = `agent/${id}`
  const branchExists = await runGit(repoRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`])
  if (branchExists.ok) throw new Error(`分支已存在：${branch}`)

  const base = typeof from === 'string' && from !== '' ? from : 'HEAD'
  const add = await runGit(repoRoot, ['worktree', 'add', '-b', branch, targetPath, base])
  if (!add.ok) throw new Error(`git worktree add 失败：${add.err || add.out}`)

  const names = readNames(baseDir)
  names[nameKey(targetPath)] = label
  writeNames(baseDir, names)

  // 主检出的 design/ 直接铺一份过去（每个检出之后各自读写）
  const seededIgnored = seedCheckout(primary.path, targetPath)
  const entered = await ctx.workingDirectory.set(agent, targetPath)
  return {
    path: targetPath, id, display: label, branch, cwd: entered,
    seeded: true, seededIgnored, base,
  }
}

// ─────────────────────────────────────────────────────────────── 合并

const DEFAULT_IGNORED = ['design', 'docs', 'TASKS.md']

function samePath(a, b) {
  return path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase()
}

/** 冲突预演：git merge-tree 只算不写，不动任何工作树。 */
async function conflictFiles(repoRoot, targetBranch, sourceBranch) {
  const res = await runGit(repoRoot, ['merge-tree', '--write-tree', targetBranch, sourceBranch])
  if (res.ok) return []
  const files = []
  for (const line of res.out.split('\n')) {
    const text = line.trim()
    // 两种形状：
    //   CONFLICT (content): Merge conflict in <path>
    //   CONFLICT (modify/delete): <path> deleted in main and modified in agent/x.  Version ...
    const modify = /CONFLICT \([^)]*\):\s+(.+?)\s+(?:deleted|modified|added|renamed)\s+in\s+/u.exec(text)
    const merge = /CONFLICT \([^)]*\):\s+Merge conflict in (.+?)\s*$/u.exec(text)
    if (modify) files.push(modify[1].trim())
    else if (merge) files.push(merge[1].trim())
  }
  return [...new Set(files)]
}

/**
 * 被 .gitignore 排掉的文件（design/、docs/ 这类）git 合并不了：
 * 它们在每个检出里是各自一份副本，只能比对 + 提示。
 */
function ignoredDrift(sourceDir, targetDir, configured) {
  const roots = Array.isArray(configured) && configured.length > 0 ? configured : DEFAULT_IGNORED
  const changed = []
  const walk = (absDir, relDir) => {
    if (changed.length >= 200) return
    let entries = []
    try { entries = fs.readdirSync(absDir, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      if (changed.length >= 200) return
      const absChild = path.join(absDir, entry.name)
      const relChild = relDir === '' ? entry.name : `${relDir}/${entry.name}`
      if (entry.isDirectory()) { walk(absChild, relChild); continue }
      let sourceStat
      try { sourceStat = fs.statSync(absChild) } catch { continue }
      let targetStat = null
      try { targetStat = fs.statSync(path.join(targetDir, relChild)) } catch { targetStat = null }
      if (targetStat === null || targetStat.size !== sourceStat.size
        || Math.abs(targetStat.mtimeMs - sourceStat.mtimeMs) > 1000) {
        changed.push(relChild)
      }
    }
  }
  for (const root of roots) walk(path.join(sourceDir, root), root)
  return changed
}

/** Windows 上目录删不掉，多半是有 java 进程在里面跑（IDEA 起的游戏、手敲的 gradlew）。
 *  命令行里带这个检出路径的 java/javaw 都算占用者，丢弃前先收掉。 */
function killCheckoutHolders(checkoutPath) {
  const raw = String(checkoutPath)
  // git 的 worktree 路径是正斜杠，进程命令行里多是反斜杠：两种都得比，
  // 且大小写不敏感（Windows 路径大小写无所谓）。
  const needles = [...new Set([raw, raw.replace(/\\/gu, '/'), raw.replace(/\//gu, '\\')])]
    .filter((value) => value !== '')
  if (needles.length === 0) return 0
  const quote = (value) => `'${value.replace(/'/gu, "''")}'`
  const script = [
    `$needles = @(${needles.map(quote).join(', ')})`,
    "$targets = @('java.exe', 'javaw.exe')",
    'function Hit($cl) {',
    '  foreach ($n in $needles) {',
    '    if ($cl.IndexOf($n, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) { return $true }',
    '  }',
    '  return $false',
    '}',
    'Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object {',
    '  $targets -contains $_.Name -and $_.CommandLine -and (Hit $_.CommandLine)',
    '} | ForEach-Object { $_.ProcessId }',
  ].join('\n')
  let out = ''
  try {
    out = String(execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      windowsHide: true, timeout: 20000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    }) ?? '')
  } catch {
    return 0
  }
  const pids = out
    .split(/\r?\n/u)
    .map((line) => Number(line.trim()))
    .filter((pid) => Number.isInteger(pid) && pid > 0 && pid !== process.pid)
  let killed = 0
  for (const pid of pids) {
    try {
      execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
      killed += 1
    } catch { /* 已经退了 */ }
  }
  if (killed > 0) {
    // 进程刚退出，句柄还要一小会儿才松手
    try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 400) } catch { /* 忽略 */ }
  }
  return killed
}

function listRemaining(dir, limit) {
  const out = []
  const walk = (abs, rel) => {
    if (out.length >= limit) return
    let entries = []
    try { entries = fs.readdirSync(abs, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      if (out.length >= limit) return
      const childRel = rel === '' ? entry.name : `${rel}/${entry.name}`
      if (entry.isDirectory()) { walk(path.join(abs, entry.name), childRel); continue }
      out.push(childRel)
    }
  }
  walk(dir, '')
  return out
}

function clearReadonly(dir) {
  let entries = []
  try { entries = fs.readdirSync(dir, { withFileTypes: true, recursive: true }) } catch { return }
  for (const entry of entries) {
    if (!entry.isFile()) continue
    try { fs.chmodSync(path.join(entry.parentPath ?? entry.path, entry.name), 0o666) } catch { /* 尽力 */ }
  }
}

/** 删目录要重试：占用往往只是进程正在退，几百毫秒后就松手了。 */
function removeDirNow(dir) {
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 150 }) } catch { /* 下一轮 */ }
    if (!fs.existsSync(dir)) return { gone: true, leftover: [] }
    clearReadonly(dir)
    try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250) } catch { /* 忽略 */ }
  }
  return { gone: !fs.existsSync(dir), leftover: listRemaining(dir, 5) }
}

/** 丢弃一个检出前，先把「会丢什么」摆清楚。 */
async function discardPreview(sourcePath) {
  const repoRoot = await findRepo(sourcePath)
  if (repoRoot === null) throw new Error(`不是 git 检出：${sourcePath}`)
  const entries = await listWorktrees(repoRoot)
  const target = entries[0]
  const entry = entries.find((item) => samePath(item.path, sourcePath))
  if (!entry) throw new Error('不在本仓库的检出列表里')
  if (target && samePath(target.path, entry.path)) throw new Error('主检出不能丢弃')
  const status = await runGit(entry.path, ['status', '--porcelain'])
  const dirty = status.out.split('\n').filter((line) => line !== '').length
  const aheadRes = target && entry.branch
    ? await runGit(repoRoot, ['rev-list', '--count', `${target.branch}..${entry.branch}`])
    : { out: '0' }
  return {
    path: entry.path,
    branch: entry.branch || '(detached)',
    targetBranch: target?.branch ?? null,
    commits: Number(aheadRes.out.trim() || 0),
    dirty,
  }
}

async function discardCheckout(ctx, sessionId, sourcePath) {
  const repoRoot = await findRepo(sourcePath)
  if (repoRoot === null) throw new Error(`不是 git 检出：${sourcePath}`)
  const entries = await listWorktrees(repoRoot)
  const target = entries[0]
  const entry = entries.find((item) => samePath(item.path, sourcePath))
  if (!entry) throw new Error('不在本仓库的检出列表里')
  if (target && samePath(target.path, entry.path)) throw new Error('主检出不能丢弃')

  // 会话自己的 cwd 就在这个检出里时，先把它挪回主检出：
  // Windows 删不掉正在被当作工作目录的文件夹，否则必然 Permission denied。
  let movedOut = null
  try {
    const agent = typeof ctx?.agents?.get === 'function' ? ctx.agents.get(sessionId) : undefined
    if (agent && target?.path && typeof ctx?.workingDirectory?.get === 'function') {
      const current = ctx.workingDirectory.get(agent.session)
      if (typeof current === 'string' && current !== '') {
        const here = path.resolve(current).toLowerCase()
        const dir = path.resolve(entry.path).toLowerCase()
        if (here === dir || here.startsWith(`${dir}${path.sep}`)) {
          await ctx.workingDirectory.set(agent, target.path)
          movedOut = target.path
        }
      }
    }
  } catch { /* 挪不动就继续，删目录会失败但会如实报告 */ }

  const running = launched.get(entry.path.toLowerCase())
  if (running && processAlive(running.pid)) {
    try { execFileSync('taskkill', ['/PID', String(running.pid), '/T', '/F'], { windowsHide: true }) } catch { /* 已退 */ }
    launched.delete(entry.path.toLowerCase())
  }
  // 不是面板起的占用者（IDEA 里跑的游戏、手敲的 gradlew）也要收，否则删目录会 Permission denied
  const killed = killCheckoutHolders(entry.path)

  // 先拆掉指向主检出的目录联接，绝不能让删除操作顺着链接走；拆不掉就停手，宁可不删
  for (const name of SHARED_LINKS) {
    const link = path.join(entry.path, name)
    if (!fs.existsSync(link)) continue
    if (!unlinkSharedDir(link)) {
      throw new Error(`检出里的联接 ${name} 拆不掉（可能被占用），为免误删主检出的资料，先停下：${link}`)
    }
  }

  const remove = await runGit(repoRoot, ['worktree', 'remove', '--force', entry.path])
  let warning = null
  if (!remove.ok) {
    // 目录被占用时 git 会先注销条目再删失败：补 prune，再自己重试删目录
    await runGit(repoRoot, ['worktree', 'prune'])
    const cleanup = removeDirNow(entry.path)
    if (!cleanup.gone) {
      const left = cleanup.leftover.length > 0 ? `（还占着：${cleanup.leftover.slice(0, 3).join('、')}）` : ''
      warning = `分支已删、检出已注销，但目录删不掉${left}：${remove.err || remove.out}。`
        + '多半还有进程把它当工作目录（终端/IDE 里的 shell）；关掉后手动删掉这个目录即可：' + entry.path
    }
  }
  // 分支必须在主检出里删：repoRoot 对 worktree 就是它自己的路径，目录一删
  // `git -C <已删目录>` 会报 "cannot change to ..."，分支就留在那儿了。
  const anchor = target?.path && fs.existsSync(target.path) ? target.path : null
  let branchDeleted = false
  if (entry.branch && entry.branch !== '(detached)') {
    const del = anchor
      ? await runGit(anchor, ['branch', '-D', entry.branch])
      : { ok: false, err: '主检出不可用' }
    branchDeleted = del.ok
    if (!del.ok) {
      // 目录已经没了，抛错会让人以为整件事失败；把残局说清楚就行
      await runGit(repoRoot, ['worktree', 'prune']).catch(() => {})
      const reason = `删分支 ${entry.branch} 失败：${del.err || del.out}`
      warning = warning ? `${warning}；另外${reason}` : `检出已移除，但${reason}`
    }
  }
  try {
    const baseDir = path.dirname(entry.path)
    const names = readNames(baseDir)
    if (names[nameKey(entry.path)]) {
      delete names[nameKey(entry.path)]
      writeNames(baseDir, names)
    }
  } catch { /* 标签清不掉不影响结果 */ }
  return { path: entry.path, name: displayForPath(entry.path), branch: entry.branch, branchDeleted, warning, killed, movedOut, dirGone: !fs.existsSync(entry.path) }
}

async function mergeCheckouts(ctx, sessionId, sourcePath, config) {
  const repoRoot = await findRepo(sourcePath)
  if (repoRoot === null) throw new Error(`不是 git 检出：${sourcePath}`)
  const entries = await listWorktrees(repoRoot)
  const target = entries[0]
  const source = entries.find((entry) => samePath(entry.path, sourcePath))
  if (!target || !source) throw new Error('找不到源检出或主检出')
  if (!source.branch || source.branch === '(detached)') throw new Error('源检出的 HEAD 是游离的，先切回分支')
  if (source.branch === target.branch) throw new Error('源和目标是同一条分支')

  const status = await runGit(target.path, ['status', '--porcelain'])
  const { tracked, untracked } = splitStatus(status.out)
  const targetDirty = tracked.length

  const countRes = await runGit(repoRoot, ['rev-list', '--count', `${target.branch}..${source.branch}`])
  const commits = Number(countRes.out.trim() || 0)
  if (commits === 0) throw new Error(`分支 ${source.branch} 没有超出 ${target.branch} 的提交，没有可合并的内容`)

  const conflicts = await conflictFiles(repoRoot, target.branch, source.branch)
  if (conflicts.length > 0) {
    const error = new Error(`冲突预演未通过（${conflicts.length} 个文件），没有执行合并：${conflicts.slice(0, 6).join('、')}`)
    error.conflicts = conflicts
    throw error
  }

  // design 的三方合并要先算：双方都改过同一文件就停下，让人自己处理（不写任何东西）
  const designPlan = designMergePlan(target.path, source.path)
  if (designPlan.conflict.length > 0) {
    const error = new Error(`design 有 ${designPlan.conflict.length} 个文件两边都改过，不能自动合并：${designPlan.conflict.slice(0, 6).join('、')}。先在其中一边解决，或把改动提交到设计库后再合`)
    error.conflicts = designPlan.conflict
    throw error
  }

  const merge = await runGit(target.path, ['merge', '--no-ff', source.branch, '-m', `merge: ${source.branch} → ${target.branch}`])
  if (!merge.ok) {
    const raw = merge.err || merge.out
    // git 只在真要覆盖未跟踪文件/本地改动时才拒绝，把话说清楚，别让人以为合并本身坏了
    if (/would be overwritten by merge|untracked working tree files/iu.test(raw)) {
      throw new Error(`主检出的未跟踪文件会被这次合并覆盖，git 拒绝了。先挪走它们再合并：${raw}`)
    }
    if (/would be overwritten|local changes|Please commit your changes or stash them/iu.test(raw)) {
      throw new Error(`合并被 git 拒绝：主线的合并会覆盖主检出里 ${targetDirty} 个未提交改动（它们没被碰）。提交或还原后再试：${raw}`)
    }
    throw new Error(`git merge 失败：${raw}`)
  }

  // 代码合完再落 design：按三方计划把 theirs 的改动写进主检出，然后在设计库提交一次，
  // 这样设计库的这次提交就是下一次合并的 base（多个人先后改也不会互相踩）。
  let design = null
  try {
    const applied = applyDesignPlan(target.path, source.path, designPlan)
    const commit = commitDesignToStore(
      target.path,
      target.path,
      `design: merge ${source.branch} → ${target.branch}（+${designPlan.update.length} ~${designPlan.remove.length} ⟳${designPlan.unchanged}）`,
    )
    design = {
      applied,
      update: designPlan.update.length,
      remove: designPlan.remove.length,
      unchanged: designPlan.unchanged,
      committed: commit.committed,
      files: commit.files,
    }
  } catch (error) {
    design = { error: String(error?.message ?? error) }
  }

  return {
    target: target.path,
    targetBranch: target.branch,
    branch: source.branch,
    untrackedCount: untracked.length,
    commits,
    design,
    conflicts: [],
    ignoredDrift: ignoredDrift(source.path, target.path, config?.syncIgnored),
  }
}

/** 合并预演：只算不写，给确认弹窗提供全部事实。 */
async function mergePreview(sourcePath, config) {
  const repoRoot = await findRepo(sourcePath)
  if (repoRoot === null) throw new Error(`不是 git 检出：${sourcePath}`)
  const entries = await listWorktrees(repoRoot)
  const target = entries[0]
  const source = entries.find((entry) => samePath(entry.path, sourcePath))
  if (!target || !source) throw new Error('找不到源检出或主检出')
  if (!source.branch || source.branch === '(detached)') throw new Error('源检出的 HEAD 是游离的，先切回分支')
  if (source.branch === target.branch) throw new Error('源和目标是同一条分支')

  const status = await runGit(target.path, ['status', '--porcelain'])
  const { tracked, untracked } = splitStatus(status.out)
  const targetDirty = tracked.length
  const countRes = await runGit(repoRoot, ['rev-list', '--count', `${target.branch}..${source.branch}`])
  const commits = Number(countRes.out.trim() || 0)
  const diff = await runGit(repoRoot, ['diff', '--shortstat', `${target.branch}...${source.branch}`])
  const conflicts = commits > 0 ? await conflictFiles(repoRoot, target.branch, source.branch) : []

  // design 走真正的三方合并：base=设计库上次状态，ours=主检出，theirs=源检出。
  // 双方都改过同一文件就算冲突，先拦下来让人处理（和代码合并同一套规矩）。
  const design = designMergePlan(target.path, source.path)
  const designConflict = design.conflict.length > 0
  // 不再因为主检出有未提交改动就直接判死：交给 git，撞了它会拒绝且不碰你的改动
  const blocked = commits === 0
    ? `分支 ${source.branch} 没有超出 ${target.branch} 的提交`
    : (conflicts.length > 0
      ? `预演发现 ${conflicts.length} 个代码冲突文件`
      : (designConflict ? `预演发现 ${design.conflict.length} 个 design 冲突文件：${design.conflict.slice(0, 4).join('、')}` : null))
  const dirtyNote = targetDirty > 0
    ? (() => {
      const staged = tracked.filter((line) => line.startsWith('A ')).length
      const extra = staged > 0
        ? `；其中 ${staged} 个是已暂存但没提交的新文件，git 合并要重写索引，会被直接拒绝——先提交它们`
        : '；不冲突的会原样保留，撞上的 git 会拒绝并保留你的改动'
      return `主检出还有 ${targetDirty} 个未提交改动${extra}`
    })()
    : null

  return {
    source: source.path,
    target: target.path,
    sourceBranch: source.branch,
    targetBranch: target.branch,
    commits,
    files: parseShortstat(diff.out),
    conflicts,
    design: {
      update: design.update.length,
      remove: design.remove.length,
      unchanged: design.unchanged,
      conflict: design.conflict,
      files: design.theirsFiles,
    },
    ignoredDrift: ignoredDrift(source.path, target.path, config?.syncIgnored),
    targetDirty,
    targetUntracked: untracked.length,
    dirtyNote,
    blocked,
  }
}

/**
 * 启动客户端。
 *
 * 不用 MC 实例管理器那条 `gradlew --no-daemon`：`--no-daemon` 会让 Gradle 为这份 JVM 参数
 * 再 fork 一个「单次 daemon」，那个进程自己开控制台、把构建输出接走，结果外部日志里只剩头部，
 * 看起来就像启动即死。这里去掉 `--no-daemon`，让构建走常驻 daemon，输出由 gradlew 自己采、
 * 落到日志文件（stdio 直接接 fd，实测 cmd 子进程的输出能落盘）。
 */
const launched = new Map()

function processAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

function readTextTail(file, bytes = 6000) {
  try {
    const stat = fs.statSync(file)
    const start = Math.max(0, stat.size - bytes)
    const fd = fs.openSync(file, 'r')
    const buffer = Buffer.alloc(stat.size - start)
    fs.readSync(fd, buffer, 0, buffer.length, start)
    fs.closeSync(fd)
    return buffer.toString('utf8')
  } catch {
    return ''
  }
}

/** 启动到底怎么了：进程还在、构建完了没、失败原因是什么，外加控制台尾巴。 */
function describeLaunch(entry) {
  const alive = processAlive(entry.pid)
  const outTail = readTextTail(entry.logFile)
  const errTail = readTextTail(entry.errFile)
  const combined = `${outTail}\n${errTail}`
  let status = alive ? 'building' : 'exited'
  let message = ''
  if (alive && /Backend library: LWJGL|Setting user:|ModLauncher running|Loading \d+ mods/u.test(outTail)) {
    status = 'game'
  }
  if (!alive) {
    if (/BUILD FAILED|FAILURE:/u.test(combined)) {
      status = 'failed'
      const task = /Execution failed for task '([^']+)'/u.exec(errTail)
      const what = /What went wrong:\s*\n\s*(.+)/u.exec(errTail)
      message = [task ? `任务 ${task[1]}` : '', what ? what[1].trim().slice(0, 200) : '']
        .filter(Boolean).join('：') || 'BUILD FAILED'
    } else {
      message = '进程已退出'
    }
  }
  const lines = (text, count) => text.split('\n').filter((line) => line.trim() !== '').slice(-count)
  return {
    status,
    pid: entry.pid,
    startedAt: entry.startedAt ?? null,
    elapsedMs: entry.startedAt ? Date.now() - entry.startedAt : null,
    logFile: entry.logFile,
    errorLog: entry.errFile,
    message,
    tail: lines(outTail, 40),
    gameTail: status === 'game'
      ? lines(readTextTail(path.join(entry.checkoutPath, 'run', 'logs', 'latest.log')), 25)
      : [],
  }
}

/** 当前跟踪的启动：检出路径（小写）→ 状态。 */
function describeLaunches() {
  const result = {}
  for (const [key, entry] of launched) result[key] = describeLaunch(entry)
  return result
}

async function launchClient(checkoutPath, side) {
  if (side !== 'client') throw new Error('目前只做了客户端启动')
  const previous = launched.get(checkoutPath.toLowerCase())
  if (previous && processAlive(previous.pid)) {
    throw new Error(`这个检出的客户端还在跑（pid ${previous.pid}，日志 ${previous.logFile}）`)
  }
  const gradlew = path.join(checkoutPath, 'gradlew.bat')
  if (!fs.existsSync(gradlew)) throw new Error(`找不到 gradlew.bat：${gradlew}`)

  const logDir = path.join(checkoutPath, 'logs')
  fs.mkdirSync(logDir, { recursive: true })
  const stamp = new Date().toISOString().replace(/[:.]/gu, '-').slice(0, 19)
  const logFile = path.join(logDir, `launch-client-${stamp}.log`)
  fs.writeFileSync(logFile,
    `# ${new Date().toISOString()}  启动 ${path.basename(checkoutPath)} 客户端\n`
    + `# cwd=${checkoutPath}\n# cmd=gradlew --console=plain runClient\n`)

  const fd = fs.openSync(logFile, 'a')
  fs.closeSync(fd)
  const errFile = logFile.replace(/\.log$/u, '.err.log')
  const pidFile = `${logFile}.pid`
  const quote = (value) => `'${String(value).replace(/'/gu, "''")}'`
  // 走 Start-Process -RedirectStandardOutput：把子进程 stdout 接到管道再写文件，
  // 比直接把裸文件句柄继承给 java 靠谱（后者一行都不落）。
  // pid 用文件回传：execFileSync 的管道会被长命的 gradle 子进程holding住 → ETIMEDOUT。
  const script = [
    `$p = Start-Process -WindowStyle Hidden -PassThru -WorkingDirectory ${quote(checkoutPath)}`,
    `-FilePath ${quote(gradlew)} -ArgumentList '--console=plain','runClient'`,
    `-RedirectStandardOutput ${quote(logFile)} -RedirectStandardError ${quote(errFile)};`,
    `$p.Id | Set-Content -LiteralPath ${quote(pidFile)} -Encoding ASCII`,
  ].join(' ')
  try {
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      stdio: 'ignore', windowsHide: true, timeout: 25000,
    })
  } catch (error) {
    throw new Error(`启动失败：${error?.message ?? error}`)
  }
  let pid = 0
  try { pid = Number(fs.readFileSync(pidFile, 'utf8').trim()) || 0 } catch { pid = 0 }
  launched.set(checkoutPath.toLowerCase(), {
    pid, logFile, errFile, checkoutPath, startedAt: Date.now(),
  })
  const gameDir = path.join(checkoutPath, 'run')
  const title = displayForPath(checkoutPath)
  renameClientWindow(title, gameDir)
  return {
    runConfigName: title,
    side: 'client',
    pid,
    logFile,
    errorLog: errFile,
    gameDir,
  }
}

// ─────────────────────────────────────────────────────────────── HTTP

function allowed(req, expectedPort) {
  try {
    if (req?.headers?.[GATE_HEADER] !== '1') return false
    const site = typeof req?.headers?.host === 'string' ? req.headers.host.trim().toLowerCase() : ''
    if (site === '' || !LOOPBACK_ADDRESS.test(site)) return false
    if (expectedPort) {
      const match = /:(\d+)$/u.exec(site)
      if ((match ? match[1] : '') !== String(expectedPort)) return false
    }
    const origin = typeof req?.headers?.origin === 'string' ? req.headers.origin.trim().toLowerCase() : ''
    if (origin === 'null') return false
    if (origin !== '') {
      let originSite = ''
      try { originSite = new URL(origin).host.toLowerCase() } catch { return false }
      if (originSite !== site) return false
    }
    return true
  } catch {
    return false
  }
}

function sendJson(res, status, body) {
  try {
    if (res.writableEnded === true || res.destroyed === true) return
    const text = JSON.stringify(body)
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'content-length': Buffer.byteLength(text),
    })
    res.end(text)
  } catch { /* 连接已断 */ }
}

const ok = (res, data) => sendJson(res, 200, { ok: true, data })
const fail = (res, message) => sendJson(res, 200, { ok: false, error: { message: String(message ?? '未知错误') } })

function readJsonBody(req, limit = 256 * 1024) {
  return new Promise((resolve) => {
    let size = 0
    const chunks = []
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) {
        resolve(null)
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      } catch {
        resolve(null)
      }
    })
    req.on('error', () => resolve(null))
  })
}

// ─────────────────────────────────────────────────────────────── 安装

export function apply(ctx, config = {}) {
  const cache = new Map()
  /** 待确认的合并请求：Agent 也能发起，但必须由人在面板上点确认。 */
  const pending = new Map()
  const PENDING_TTL_MS = 30 * 60 * 1000

  const sweepPending = () => {
    const now = Date.now()
    for (const [id, entry] of pending) {
      if (now - entry.at > PENDING_TTL_MS) pending.delete(id)
    }
  }

  ctx.inject(['webServer'], (scope) => {
    const server = scope.webServer
    let expectedPort = ''
    let selfOrigin = ''
    try {
      const origin = new URL(server.getOrigin())
      expectedPort = origin.port || (origin.protocol === 'https:' ? '443' : '80')
      selfOrigin = origin.origin
    } catch { /* 端口还没绑，只校验回环主机名 */ }

    scope.effect(() => {
      const disposeState = server.register({
        kind: 'exact',
        path: `${API_BASE}/state`,
        handler: async (req, res) => {
          try {
            if (!allowed(req, expectedPort)) return sendJson(res, 403, { ok: false, error: { message: '拒绝非本机回环页面的请求' } })
            const method = String(req.method ?? 'GET').toUpperCase()
            if (method !== 'GET' && method !== 'HEAD') return sendJson(res, 405, { ok: false, error: { message: '只支持 GET' } })
            const url = new URL(req.url ?? '/', 'http://localhost')
            const sessionId = url.searchParams.get('session') ?? ''
            ok(res, await buildState(ctx, config, sessionId, cache))
          } catch (error) {
            fail(res, error?.message ?? error)
          }
        },
      })

      const disposeAction = server.register({
        kind: 'exact',
        path: `${API_BASE}/action`,
        handler: async (req, res) => {
          try {
            if (!allowed(req, expectedPort)) return sendJson(res, 403, { ok: false, error: { message: '拒绝非本机回环页面的请求' } })
            if (String(req.method ?? 'GET').toUpperCase() !== 'POST') return sendJson(res, 405, { ok: false, error: { message: '只支持 POST' } })
            const payload = await readJsonBody(req)
            if (!payload || typeof payload !== 'object') return sendJson(res, 400, { ok: false, error: { message: '请求体不是合法 JSON' } })

            const sessionId = typeof payload.session === 'string' ? payload.session : ''
            if (sessionId === '') throw new Error('缺少 session')
            const op = String(payload.op ?? '')

            if (op === 'enter') {
              const target = String(payload.path ?? '')
              if (target === '') throw new Error('缺少 path')
              // 只允许切到本仓库已登记的检出
              const repoRoot = await findRepo(target)
              if (repoRoot === null) throw new Error(`不是 git 检出：${target}`)
              const entries = await listWorktrees(repoRoot)
              const match = entries.find((entry) => path.resolve(entry.path).toLowerCase() === path.resolve(target).toLowerCase())
              if (!match) throw new Error(`不在本仓库的检出列表里：${target}`)
              const entered = await enterCheckout(ctx, sessionId, match.path)
              invalidateState(cache)
              return ok(res, entered)
            }

            if (op === 'create') {
              const display = displayNameOf(payload.name)
              const from = typeof payload.from === 'string' && payload.from.trim() !== '' ? payload.from.trim() : undefined
              const created = await createCheckout(ctx, sessionId, display === '' ? undefined : display, from, config)
              invalidateState(cache)
              return ok(res, created)
            }

            if (op === 'merge') {
              const source = String(payload.path ?? '')
              if (source === '') throw new Error('缺少 path')
              const merged = await mergeCheckouts(ctx, sessionId, source, config)
              invalidateState(cache)
              return ok(res, merged)
            }

            if (op === 'preview-merge') {
              const source = String(payload.path ?? '')
              if (source === '') throw new Error('缺少 path')
              return ok(res, await mergePreview(source, config))
            }

            // Agent 发起的合并：不直接执行，先排队，等人在面板上确认。
            if (op === 'request-merge') {
              sweepPending()
              const source = String(payload.path ?? '')
              if (source === '') throw new Error('缺少 path')
              const preview = await mergePreview(source, config)
              const id = `merge-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`
              pending.set(id, { id, at: Date.now(), preview })
              return ok(res, { id, preview })
            }

            if (op === 'confirm-merge') {
              const id = String(payload.id ?? '')
              const entry = pending.get(id)
              if (!entry) throw new Error('这条合并请求已经不存在（可能已确认、取消或过期）')
              pending.delete(id)
              const merged = await mergeCheckouts(ctx, sessionId, entry.preview.source, config)
              invalidateState(cache)
              return ok(res, merged)
            }

            if (op === 'cancel-merge') {
              const id = String(payload.id ?? '')
              const existed = pending.delete(id)
              return ok(res, { cancelled: existed })
            }

            if (op === 'launch') {
              const target = String(payload.path ?? '')
              if (target === '') throw new Error('缺少 path')
              const side = payload.side === 'server' ? 'server' : 'client'
              return ok(res, await launchClient(target, side))
            }

            if (op === 'stop') {
              const target = String(payload.path ?? '')
              const entry = launched.get(target.toLowerCase())
              if (!entry) throw new Error('这个检出没有由面板启动的客户端')
              try { execFileSync('taskkill', ['/PID', String(entry.pid), '/T', '/F'], { windowsHide: true }) } catch { /* 已经退了 */ }
              launched.delete(target.toLowerCase())
              return ok(res, { stopped: entry.pid })
            }

            if (op === 'discard-preview') {
              const source = String(payload.path ?? '')
              if (source === '') throw new Error('缺少 path')
              return ok(res, await discardPreview(source))
            }

            if (op === 'discard') {
              const source = String(payload.path ?? '')
              if (source === '') throw new Error('缺少 path')
              const discarded = await discardCheckout(ctx, sessionId, source)
              invalidateState(cache)
              return ok(res, discarded)
            }

            if (op === 'sync-branch') {
              // 主线前进了：把 main 合进这个检出所在的分支（只合代码，冲突先预演拦下）
              const target = String(payload.path ?? '')
              if (target === '') throw new Error('缺少 path')
              const root = await findRepo(target)
              if (root === null) throw new Error(`不是 git 检出：${target}`)
              const entries = await listWorktrees(root)
              const primary = entries[0]
              const entry = entries.find((item) => samePath(item.path, target))
              if (!primary || !entry) throw new Error('不在本仓库的检出列表里')
              if (samePath(primary.path, entry.path)) throw new Error('主检出不需要跟上自己')
              const upstream = primary.branch
              if (!upstream || entry.branch === '(detached)') throw new Error('检出没有分支，无法跟上主线')

              // 不再因为「有未提交改动」就直接拒绝：交给 git 自己判断。
              // git merge 只在真要覆盖你的改动时才会拒绝，那些文件是你自己的活，它会如实报出来。
              const status = await runGit(entry.path, ['status', '--porcelain'])
              const { tracked } = splitStatus(status.out)
              const dirty = tracked.length
              const behind = Number((await runGit(root, ['rev-list', '--count', `${entry.branch}..${upstream}`])).out.trim() || 0)
              if (behind === 0) throw new Error(`分支已经跟 ${upstream} 一致，没有要合的提交`)

              const conflicts = await conflictFiles(root, entry.branch, upstream)
              if (conflicts.length > 0) {
                const error = new Error(`预演发现 ${conflicts.length} 个代码冲突，没有执行合并：${conflicts.slice(0, 6).join('、')}`)
                error.conflicts = conflicts
                throw error
              }
              const merge = await runGit(entry.path, ['merge', '--no-ff', upstream, '-m', `merge: ${upstream} → ${entry.branch}`])
              if (!merge.ok) {
                const raw = merge.err || merge.out
                if (/would be overwritten|local changes|Please commit your changes or stash them/iu.test(raw)) {
                  // 已暂存但没提交的新文件最坑：git 合并要重写索引，会整批拒绝
                  const staged = tracked.filter((line) => line.startsWith('A ')).length
                  const hint = staged > 0
                    ? `其中 ${staged} 个是「已暂存但没提交」的新文件——git 合并要重写索引，先把它们提交（或 git reset 取消暂存）就能合。`
                    : '提交或还原这些文件后再试。'
                  throw new Error(`合并被 git 拒绝：主线的改动和你这 ${dirty} 个未提交文件冲突（你的改动没被碰）。${hint}`)
                }
                throw new Error(`git merge 失败：${raw}`)
              }

              // design 也顺带跟上主检出（三方合并：base=设计库、ours=这个检出、theirs=主检出）
              let design = null
              try {
                const plan = designMergePlan(entry.path, primary.path)
                if (plan.conflict.length > 0) {
                  design = { conflict: plan.conflict, applied: 0 }
                } else {
                  design = { applied: applyDesignPlan(entry.path, primary.path, plan), conflict: [] }
                }
              } catch (error) {
                design = { error: String(error?.message ?? error) }
              }
              invalidateState(cache)
              return ok(res, { behind, branch: entry.branch, upstream, design })
            }

            if (op === 'seed-checkout') {
              // 给已存在的检出补铺 design/ 和共享目录联接（老检出建于这个功能之前）
              const target = String(payload.path ?? '')
              if (target === '') throw new Error('缺少 path')
              const root = await findRepo(target)
              if (root === null) throw new Error(`不是 git 检出：${target}`)
              const entries = await listWorktrees(root)
              const primary = entries[0]
              const entry = entries.find((item) => samePath(item.path, target))
              if (!primary || !entry) throw new Error('不在本仓库的检出列表里')
              const design = copyDesignFromPrimary(primary.path, entry.path)
              let linked = 0
              for (const name of SHARED_LINKS) {
                if (linkSharedDir(primary.path, entry.path, name)) linked += 1
              }
              invalidateState(cache)
              return ok(res, { design, linked })
            }

            if (op === 'commit-design') {
              // 把某个检出的 design/ 写进设计库，成为库里的一次提交
              const target = String(payload.path ?? '')
              if (target === '') throw new Error('缺少 path')
              const root = await findRepo(target)
              if (root === null) throw new Error(`不是 git 检出：${target}`)
              const entries = await listWorktrees(root)
              const primary = entries[0]
              const entry = entries.find((item) => samePath(item.path, target))
              if (!primary || !entry) throw new Error('不在本仓库的检出列表里')
              const message = `design: ${displayForPath(entry.path)}（${entry.branch ?? 'detached'}）`
              const result = commitDesignToStore(primary.path, entry.path, message)
              invalidateState(cache)
              return ok(res, result)
            }

            if (op === 'undo-design') {
              // 撤销设计库最近一次提交（把库退回到上一条，检出里的 design/ 一个字节都不动）
              const root = await findRepo(
                typeof config?.repository === 'string' && config.repository.trim() !== ''
                  ? config.repository.trim()
                  : ctx.workingDirectory.defaultDirectory,
              )
              if (root === null) throw new Error('找不到仓库根')
              const entries = await listWorktrees(root)
              const primary = entries[0]
              if (!primary) throw new Error('找不到主检出')
              const store = designStoreDir(primary.path)
              if (!fs.existsSync(path.join(store, '.git'))) throw new Error('设计库还没建')
              const head = storeGit(store, ['rev-parse', '--short', 'HEAD']).trim()
              if (head === '') throw new Error('设计库还没有提交')
              const parent = storeGit(store, ['rev-parse', '--verify', '--quiet', 'HEAD~1']).trim()
              if (parent === '') throw new Error('这是设计库的第一条提交，没有上一条可退')
              storeGit(store, ['reset', '--hard', 'HEAD~1'])
              invalidateState(cache)
              return ok(res, {
                undone: head,
                head: storeGit(store, ['rev-parse', '--short', 'HEAD']).trim(),
                files: listFilesDeep(path.join(store, 'design')).length,
              })
            }

            throw new Error(`未知操作：${op}`)
          } catch (error) {
            fail(res, error?.message ?? error)
          }
        },
      })

      const disposePending = server.register({
        kind: 'exact',
        path: `${API_BASE}/pending`,
        handler: (req, res) => {
          try {
            if (!allowed(req, expectedPort)) return sendJson(res, 403, { ok: false, error: { message: '拒绝非本机回环页面的请求' } })
            sweepPending()
            ok(res, {
              items: [...pending.values()].map((entry) => ({ id: entry.id, at: entry.at, preview: entry.preview })),
            })
          } catch (error) {
            fail(res, error?.message ?? error)
          }
        },
      })

      return () => {
        try { disposePending() } catch { /* 忽略 */ }
        try { disposeAction() } catch { /* 忽略 */ }
        try { disposeState() } catch { /* 忽略 */ }
        cache.clear()
        pending.clear()
      }
    }, 'worktree-board: panel routes')
  })
}
