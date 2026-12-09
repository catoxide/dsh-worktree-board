/**
 * Windows 上把一个检出目录真正删掉。
 *
 * 删不掉的原因几乎总是「有进程把它当工作目录」：面板自己起的客户端、
 * IDEA 里跑的游戏、手敲的 gradlew。所以先找占用者、收掉，再删目录；
 * 收不掉的（比如资源管理器正开着它）就如实报告，不硬来。
 */
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'

/** Windows 上目录删不掉，多半是有 java 进程在里面跑（IDEA 起的游戏、手敲的 gradlew）。
 *  命令行里带这个检出路径的 java/javaw 都算占用者，丢弃前先收掉。 */
export function killCheckoutHolders(checkoutPath) {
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

export function listRemaining(dir, limit) {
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

export function clearReadonly(dir) {
  let entries = []
  try { entries = fs.readdirSync(dir, { withFileTypes: true, recursive: true }) } catch { return }
  for (const entry of entries) {
    if (!entry.isFile()) continue
    try { fs.chmodSync(path.join(entry.parentPath ?? entry.path, entry.name), 0o666) } catch { /* 尽力 */ }
  }
}

/** 删目录要重试：占用往往只是进程正在退，几百毫秒后就松手了。 */
export function removeDirNow(dir) {
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 150 }) } catch { /* 下一轮 */ }
    if (!fs.existsSync(dir)) return { gone: true, leftover: [] }
    clearReadonly(dir)
    try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250) } catch { /* 忽略 */ }
  }
  return { gone: !fs.existsSync(dir), leftover: listRemaining(dir, 5) }
}
