/**
 * 检出的显示名与注册名。
 *
 * 目录名和分支名要同时满足 git 和 Windows 的规矩（git ref 不许空格、: ? * \ 等），
 * 而人想用中文起名。所以拆成两层：
 *   显示名（随便写，中文、空格都行）→ 只存在 _worktrees/.names.json 里，面板显示用；
 *   注册名（wt-3f2a1c 这种 ASCII slug + 哈希）→ 真正的目录名和 agent/<注册名> 分支。
 */
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'

const DISPLAY_MAX = 40

export function namesFile(baseDir) {
  return path.join(baseDir, '.names.json')
}

export function readNames(baseDir) {
  try {
    const parsed = JSON.parse(fs.readFileSync(namesFile(baseDir), 'utf8'))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

export function writeNames(baseDir, map) {
  try {
    fs.writeFileSync(namesFile(baseDir), `${JSON.stringify(map, null, 2)}\n`, 'utf8')
  } catch { /* 只是个标签，写不进去不影响检出 */ }
}

export function nameKey(dir) {
  return path.resolve(dir).toLowerCase()
}

/** 检出显示名：登记过中文名就用中文，否则退回目录名。 */
export function displayForPath(checkoutPath) {
  const dir = path.resolve(checkoutPath)
  const names = readNames(path.dirname(dir))
  const display = names[nameKey(dir)]
  return typeof display === 'string' && display !== '' ? display : path.basename(dir)
}

/** 显示名：给人看的，只要不是控制字符、不含路径分隔符就行。 */
export function displayNameOf(raw) {
  const value = String(raw ?? '').trim().replace(/\s+/gu, ' ')
  if (value === '') return ''
  const length = [...value].length
  if (length > DISPLAY_MAX) throw new Error(`显示名最多 ${DISPLAY_MAX} 个字（现在 ${length} 个）`)
  if (/[\u0000-\u001f\u007f]/u.test(value)) throw new Error('显示名里不能有控制字符')
  if (/[\\/]/u.test(value)) throw new Error('显示名里不能有 / 或 \\')
  return value
}

/** 注册名：显示名里的 ASCII 部分当可读前缀，剩下的用哈希区分，保证过 git 的 ref 校验。 */
export function checkoutIdFor(display, baseDir) {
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
