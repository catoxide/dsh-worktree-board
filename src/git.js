/**
 * git 原语：跑 git、看检出、算内容差。
 *
 * 面板（给人看）和模型工具（给 AI 看）都从这里取事实 ——
 * 两边看到的必须是同一份数字，否则 AI 报的和面板显示的对不上。
 */
import fs from 'node:fs'
import path from 'node:path'
import { execFile } from 'node:child_process'

export function runGit(cwd, args, maxBuffer = 16 * 1024 * 1024) {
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
export function splitStatus(porcelainOut) {
  const lines = String(porcelainOut ?? '').split('\n').filter((line) => line !== '')
  return {
    tracked: lines.filter((line) => !line.startsWith('??')),
    untracked: lines.filter((line) => line.startsWith('??')),
  }
}

export function parseShortstat(text) {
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
export async function findRepo(from) {
  if (typeof from !== 'string' || from.trim() === '') return null
  const probe = await runGit(from, ['rev-parse', '--show-toplevel'])
  if (!probe.ok) return null
  const root = probe.out.trim()
  return root === '' ? null : root
}

export async function listWorktrees(repoRoot) {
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

export function samePath(a, b) {
  return path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase()
}

export async function refExists(repoRoot, ref) {
  const res = await runGit(repoRoot, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])
  return res.ok
}

/** 新建检出时可选的上游：本地分支 + 远端分支 + tag，最近的排前面。 */
export async function listRefs(repoRoot) {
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

/**
 * 领先 / 落后按「真实内容」算，不按提交条数。
 *
 * 提交条数在这个项目里已经没有意义了 —— 提交图的一行是一份内容，
 * 六个内容相同的合并提交也只是一份内容。这里用双向的 tree 差：
 *   ahead  = merge-base → head  的内容差（这个检出比基线多了什么）
 *   behind = merge-base → base  的内容差（这个检出比基线少了什么）
 * 内容一样就显示 0，和图里那一行显示成一份内容是一致的。
 */
export async function contentDiff(dir, from, to) {
  const res = await runGit(dir, ['diff', '--shortstat', `${from}...${to}`])
  if (!res.ok) return null
  return parseShortstat(res.out)
}

/** 冲突预演：git merge-tree 只算不写，不动任何工作树。 */
export async function conflictFiles(repoRoot, targetBranch, sourceBranch) {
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

/** 未跟踪文件没有 diff 可用，只能自己数行；二进制 / 超大文件只记个数，不数行。 */
export function countFileLines(file) {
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

/** 改动过的文件与未跟踪的文件，分开列出来。 */
export async function dirtyPaths(dir) {
  const status = await runGit(dir, ['status', '--porcelain', '-uall'])
  if (!status.ok) return { tracked: [], untracked: [] }
  const lines = status.out.split('\n').filter((line) => line !== '')
  const untracked = lines
    .filter((line) => line.startsWith('?? '))
    .map((line) => line.slice(3).trim().replace(/^"|"$/gu, ''))
  const tracked = lines
    .filter((line) => !line.startsWith('?? '))
    .map((line) => line.slice(3).trim().replace(/^"|"$/gu, ''))
  return { tracked, untracked }
}

/**
 * 一个检出的 git 事实：HEAD、相对基线的真实内容差、未提交改动。
 * 不含 MC 实例、jar、设计库这些项目特有的东西 —— 那些留给项目适配层。
 */
export async function checkoutSummary(dir, base) {
  const out = {
    path: dir,
    head: '',
    headFull: '',
    subject: '',
    when: '',
    ahead: { files: 0, added: 0, deleted: 0, net: 0 },
    behind: { files: 0, added: 0, deleted: 0, net: 0 },
    aheadCommits: 0,
    behindCommits: 0,
    committed: { files: 0, added: 0, deleted: 0, net: 0 },
    dirty: { files: 0, added: 0, deleted: 0, net: 0, untracked: 0, newAdded: 0, newSkipped: 0 },
  }

  const headRes = await runGit(dir, ['rev-parse', 'HEAD'])
  if (headRes.ok) out.headFull = headRes.out.trim()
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
        out.behindCommits = Number(m[1])
        out.aheadCommits = Number(m[2])
      }
    }
    const ahead = await contentDiff(dir, base, out.headFull)
    if (ahead) {
      out.ahead = ahead
      out.committed = ahead
    }
    const behind = await contentDiff(dir, out.headFull, base)
    if (behind) out.behind = behind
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

  return out
}

/** 基线分支：优先用配置的，其次 main / master，最后主检出所在分支。 */
export async function resolveBaseBranch(repoRoot, entries, configured = '') {
  let base = typeof configured === 'string' ? configured.trim() : ''
  if (base === '') {
    for (const candidate of ['main', 'master']) {
      if (await refExists(repoRoot, `refs/heads/${candidate}`)) { base = candidate; break }
    }
    if (base === '' && entries[0]?.branch) base = entries[0].branch
  }
  if (base === '') return null
  return await refExists(repoRoot, base) ? base : null
}
