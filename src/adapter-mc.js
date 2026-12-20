/**
 * Minecraft 适配层。
 *
 * 主机半里凡是「Minecraft 特有」的东西都在这儿：实例目录、构建产物、
 * 起客户端、给新检出铺构建缓存。通用那半（git、提交图、合并）不认识这些，
 * 所以同一个插件既能伺候 MC 工程，也能伺候任意任务 —— 只是后者看不到这些列。
 *
 * 别的适配层照着这个形状写就行：每个钩子都可以是「没有」，调用方负责躲开 null。
 */
import fs from 'node:fs'
import path from 'node:path'
import { execFile, execFileSync, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'

const run = promisify(execFile)

/** run/ 下的这些是 NeoForge / Gradle 自己的，不是实例。 */
const RESERVED_RUN_DIRS = new Set([
  'client', 'server', 'gameTestServer', 'junit', 'data', 'downloads',
  'logs', 'mods', 'config', 'defaultconfigs', 'crash-reports', 'saves', 'resourcepacks',
])

const RENAME_SCRIPT = fileURLToPath(new URL('../rename-window.ps1', import.meta.url))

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

/** 这个检出里有哪些 MC 实例（run/ 下的目录）。 */
export function listInstances(checkoutPath) {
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

/** 构建产物（build/libs 里的 jar）。 */
export function newestJar(checkoutPath) {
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

// ─────────────────────────────────────────────────────────────── 客户端启动

/** 当前跟踪的启动：检出路径（小写）→ 状态。 */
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
export function describeLaunch(entry) {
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

/** 所有由面板启动过的客户端的状态。 */
export function describeLaunches() {
  const result = {}
  for (const [key, entry] of launched) result[key] = describeLaunch(entry)
  return result
}

/**
 * 启动客户端。
 *
 * 不用 MC 实例管理器那条 `gradlew --no-daemon`：`--no-daemon` 会让 Gradle 为这份 JVM 参数
 * 再 fork 一个「单次 daemon」，那个进程自己开控制台、把构建输出接走，结果外部日志里只剩头部，
 * 看起来就像启动即死。这里去掉 `--no-daemon`，让构建走常驻 daemon，输出由 gradlew 自己采、
 * 落到日志文件（stdio 直接接 fd，实测 cmd 子进程的输出能落盘）。
 */
export async function launchClient(checkoutPath, side, displayNameOf) {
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
  const title = displayNameOf ? displayNameOf(checkoutPath) : path.basename(checkoutPath)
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

/** 停掉由面板启动的客户端；返回 pid（本来就没跑则返回 0）。 */
export async function stopLaunch(checkoutPath) {
  const entry = launched.get(checkoutPath.toLowerCase())
  if (!entry) return 0
  try {
    await run('taskkill', ['/PID', String(entry.pid), '/T', '/F'], { windowsHide: true })
  } catch { /* 已经退了 */ }
  launched.delete(checkoutPath.toLowerCase())
  return entry.pid
}

/** 丢弃检出前收掉它的客户端（面板起的）。 */
export async function killLaunch(checkoutPath) {
  return stopLaunch(checkoutPath)
}
