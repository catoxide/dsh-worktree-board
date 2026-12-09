/**
 * 私有文档库。
 *
 * 私有文档目录（默认 design/）被 .gitignore 排除，代码分支合并不了它。
 * 所以单独维护一个内层 git 仓库 `<主检出>/<storeDir>`（默认 .design-store，分支 design）：
 * 代码合并时，把那个检出的私有文档写成库里的一次提交 —— 这样它也有自己的提交历史，
 * 面板里能切过去看。
 *
 * 目录名可配（config.privateDocs / config.storeDir），所以这套机制不只服务 design/。
 *
 * 这套机制与 Minecraft 无关：任何「有一份 git 合并不了的私有文档」的仓库都能用。
 */
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'

export const DEFAULT_PRIVATE_DOCS = 'design'
export const DEFAULT_STORE_DIR = '.design-store'

export function designStoreDir(primaryPath, storeDir = DEFAULT_STORE_DIR) {
  return path.join(primaryPath, storeDir)
}

/** 递归列出目录下的文件（相对路径，正斜杠）。 */
export function listFilesDeep(dir) {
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

export function storeGit(cwd, args) {
  try {
    return execFileSync('git', ['-C', cwd, ...args], { windowsHide: true, maxBuffer: 32 * 1024 * 1024 }).toString()
  } catch {
    return ''
  }
}

/** 建库（如果还没有）并让外层忽略它（.git/info/exclude，本地文件，不进版本库）。 */
export function ensureDesignStore(primaryPath, storeDir = DEFAULT_STORE_DIR) {
  const store = designStoreDir(primaryPath, storeDir)
  if (!fs.existsSync(path.join(store, '.git'))) {
    fs.mkdirSync(store, { recursive: true })
    storeGit(store, ['init', '-b', 'design'])
  }
  try {
    const file = path.join(primaryPath, '.git', 'info', 'exclude')
    const body = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : ''
    if (!body.split('\n').some((line) => line.trim() === `${storeDir}/`)) {
      fs.writeFileSync(file, `${body}${body.endsWith('\n') || body === '' ? '' : '\n'}${storeDir}/\n`, 'utf8')
    }
  } catch { /* 忽略不了也不致命 */ }
  return store
}

/** 把某个来源的私有文档写进库里并提交；有变化才提交，返回是否产生了提交。 */
export function commitDesignToStore(primaryPath, sourceRoot, message, layout) {
  const docs = layout?.privateDocs ?? DEFAULT_PRIVATE_DOCS
  const store = ensureDesignStore(primaryPath, layout?.storeDir ?? DEFAULT_STORE_DIR)
  const source = path.join(sourceRoot, docs)
  const files = fs.existsSync(source) ? listFilesDeep(source) : []
  const keep = new Set(files)
  const storeDesign = path.join(store, docs)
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

/** 读库里 HEAD 里私有文档的文件内容（作为三方合并的 base）。 */
export function storeDesignBase(primaryPath, layout) {
  const docs = layout?.privateDocs ?? DEFAULT_PRIVATE_DOCS
  const store = designStoreDir(primaryPath, layout?.storeDir ?? DEFAULT_STORE_DIR)
  const base = new Map()
  if (!fs.existsSync(path.join(store, '.git'))) return base
  const list = storeGit(store, ['ls-tree', '-r', '--name-only', 'HEAD', '--', `${docs}/`])
    .split('\n').filter((line) => line !== '')
  for (const item of list) {
    const rel = item.replace(new RegExp(`^${docs}/`, 'u'), '')
    const body = storeGit(store, ['show', `HEAD:${item}`])
    base.set(rel, body)
  }
  return base
}

export function readTree(root, docs = DEFAULT_PRIVATE_DOCS) {
  const dir = path.join(root, docs)
  const map = new Map()
  if (!fs.existsSync(dir)) return map
  for (const rel of listFilesDeep(dir)) {
    try { map.set(rel, fs.readFileSync(path.join(dir, rel), 'utf8')) } catch { /* 跳过 */ }
  }
  return map
}

/**
 * 私有文档的三方合并计划：base = 库里 HEAD（上次合并后的状态），
 * ours = 主检出的文档目录，theirs = 被合并检出的文档目录。
 * 双方都改过同一文件 ⇒ 冲突，交给人处理（和代码合并一样先拦下来）。
 */
export function designMergePlan(primaryPath, sourcePath, layout) {
  const base = storeDesignBase(primaryPath, layout)
  const docs = layout?.privateDocs ?? DEFAULT_PRIVATE_DOCS
  const ours = readTree(primaryPath, docs)
  const theirs = readTree(sourcePath, docs)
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
export function applyDesignPlan(primaryPath, sourcePath, plan, layout) {
  const docs = layout?.privateDocs ?? DEFAULT_PRIVATE_DOCS
  let applied = 0
  for (const rel of plan.update) {
    const from = path.join(sourcePath, docs, rel)
    const to = path.join(primaryPath, docs, rel)
    try {
      fs.mkdirSync(path.dirname(to), { recursive: true })
      fs.copyFileSync(from, to)
      applied += 1
    } catch { /* 单个失败不影响其它 */ }
  }
  for (const rel of plan.remove) {
    try { fs.rmSync(path.join(primaryPath, docs, rel), { force: true }); applied += 1 } catch { /* 忽略 */ }
  }
  return applied
}

/** 私有文档库的提交历史（新→旧），给面板画第二张图用。 */
export function designLog(primaryPath, limit = 40, layout) {
  const store = designStoreDir(primaryPath, layout?.storeDir ?? DEFAULT_STORE_DIR)
  if (!fs.existsSync(path.join(store, '.git'))) return []
  const out = storeGit(store, ['log', `-${limit}`, '--date=format:%m-%d %H:%M', '--format=%h%x00%ad%x00%s'])
  return out.split('\n').filter((line) => line !== '').map((line) => {
    const [sha, when, subject] = line.split('\u0000')
    return { sha: sha ?? '', when: when ?? '', subject: subject ?? '' }
  })
}

/** 资料目录用目录联接共享主检出那一份（不复制、不占空间、不会被合并碰到）。 */
export function linkSharedDir(sourceDir, targetDir, name) {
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
export function unlinkSharedDir(dirPath) {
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

/** 把 source 检出的私有文档里与 target 不同的文件覆盖过去（合并时用）。 */
export function copyDesignTree(sourceRoot, targetRoot, docs = DEFAULT_PRIVATE_DOCS) {
  const from = path.join(sourceRoot, docs)
  if (!fs.existsSync(from)) return 0
  let copied = 0
  for (const rel of listFilesDeep(from)) {
    const src = path.join(from, rel)
    const dest = path.join(targetRoot, docs, rel)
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

/** 把主检出的私有文档铺到某个检出里（每个检出各有一份，之后各自读写）。 */
export function copyDesignFromPrimary(primaryPath, targetPath, docs = DEFAULT_PRIVATE_DOCS) {
  const source = path.join(primaryPath, docs)
  if (!fs.existsSync(source)) return 0
  const dest = path.join(targetPath, docs)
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
