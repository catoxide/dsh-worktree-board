/**
 * Windows 上把一个检出目录真正删掉。
 *
 * 两条硬规矩，都是踩过坑之后定的：
 *
 * 1. 删目录绝不让 git 动手。`git worktree remove --force` 会顺着目录联接把目标目录
 *    里的东西删光（实测：联接指向的目录从 2 个文件变成 0 个）。Node 的 fs.rm 只摘链接
 *    本身，不跟进去。所以顺序是「自己删目录 → 让 git prune 注销条目」。
 *
 * 2. 一步都不许占住宿主的事件循环。DSH 的主机半是单线程，一次同步的 rmSync /
 *    execFileSync 就能把整个 DSH 卡住 —— 检出动辄几个 G，同步删一遍就是几分钟，
 *    面板和聊天一起僵住。这里全部用异步原语，重活在 libuv 线程池里跑。
 */
import fs from 'node:fs/promises'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const run = promisify(execFile)

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms) })

async function exists(target) {
  try {
    await fs.lstat(target)
    return true
  } catch {
    return false
  }
}

/** Windows 上目录删不掉，多半是有 java 进程在里面跑（IDEA 起的游戏、手敲的 gradlew）。
 *  命令行里带这个检出路径的 java/javaw 都算占用者，丢弃前先收掉。 */
export async function killCheckoutHolders(checkoutPath) {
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
    const result = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      windowsHide: true, timeout: 20000, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024,
    })
    out = String(result.stdout ?? '')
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
      await run('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true })
      killed += 1
    } catch { /* 已经退了 */ }
  }
  if (killed > 0) await sleep(400) // 进程刚退出，句柄还要一小会儿才松手
  return killed
}

export async function listRemaining(dir, limit) {
  const out = []
  const walk = async (abs, rel) => {
    if (out.length >= limit) return
    let entries = []
    try { entries = await fs.readdir(abs, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      if (out.length >= limit) return
      const childRel = rel === '' ? entry.name : `${rel}/${entry.name}`
      if (entry.isDirectory()) { await walk(path.join(abs, entry.name), childRel); continue }
      out.push(childRel)
    }
  }
  await walk(dir, '')
  return out
}

export async function clearReadonly(dir) {
  let entries = []
  try { entries = await fs.readdir(dir, { withFileTypes: true, recursive: true }) } catch { return }
  for (const entry of entries) {
    if (!entry.isFile()) continue
    try { await fs.chmod(path.join(entry.parentPath ?? entry.path, entry.name), 0o666) } catch { /* 尽力 */ }
  }
}

/** 删目录要重试：占用往往只是进程正在退，几百毫秒后就松手了。 */
export async function removeDirNow(dir) {
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try {
      await fs.rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 150 })
    } catch { /* 下一轮 */ }
    if (!(await exists(dir))) return { gone: true, leftover: [] }
    await clearReadonly(dir)
    await sleep(250)
  }
  const gone = !(await exists(dir))
  return { gone, leftover: gone ? [] : await listRemaining(dir, 5) }
}
