/**
 * 工程形态（profile）与目录布局。
 *
 * 同一个插件要能伺候两类仓库：
 *   mc      Minecraft 工程 —— 多出实例目录、构建产物、起客户端
 *   generic 任意任务 —— 只有检出、提交图、合并这些通用能力
 *
 * 形态可以在插件配置里写死（config.profile），也可以自动认：
 * 有 gradlew + build.gradle 的就是 MC 工程。
 *
 * 目录布局同理可配：
 *   privateDocs  被 gitignore 排除、每个检出各有一份的私有文档目录（默认 design）
 *   storeDir     私有文档的内层 git 仓库（默认 .design-store）
 */
import fs from 'node:fs'
import path from 'node:path'
import { listInstances, newestJar, launchClient } from './adapter-mc.js'
import { DEFAULT_PRIVATE_DOCS, DEFAULT_STORE_DIR } from './design-store.js'

export const PROFILE_IDS = ['auto', 'generic', 'mc']

/** 通用形态：什么都不额外做，面板照常用。 */
export const genericProfile = {
  id: 'generic',
  label: '通用',
  supportsLaunch: false,
  instances: () => null,
  artifact: () => null,
  launch: null,
  /** 新建检出时要额外铺过去的目录（构建缓存之类）。 */
  seedDirs: [],
  /** 用目录联接共享、而不是各拷一份的目录。 */
  sharedDirs: [],
}

/** Minecraft 形态：实例、产物、起客户端。 */
export const mcProfile = {
  id: 'mc',
  label: 'Minecraft',
  supportsLaunch: true,
  instances: listInstances,
  artifact: newestJar,
  launch: launchClient,
  seedDirs: ['.gradle', path.join('build', 'neoForm')],
  sharedDirs: ['Deprecated&References'],
}

/** 这个仓库像不像 MC 工程。 */
export function looksLikeMinecraft(repoRoot) {
  if (typeof repoRoot !== 'string' || repoRoot === '') return false
  try {
    return fs.existsSync(path.join(repoRoot, 'gradlew.bat'))
      && fs.existsSync(path.join(repoRoot, 'build.gradle'))
  } catch {
    return false
  }
}

/** 形态：配置写死的优先，否则自动认。 */
export function resolveProfile(repoRoot, configured) {
  const wanted = String(configured ?? '').trim().toLowerCase()
  if (wanted === 'mc') return mcProfile
  if (wanted === 'generic') return genericProfile
  return looksLikeMinecraft(repoRoot) ? mcProfile : genericProfile
}

/** 私有文档目录名：每个检出各有一份、git 合并不了的那份。 */
export function privateDocsName(config) {
  const value = String(config?.privateDocs ?? '').trim()
  return value === '' ? DEFAULT_PRIVATE_DOCS : value.replace(/[\\/]/gu, '').slice(0, 40)
}

/** 私有文档的内层 git 仓库目录名。 */
export function storeDirName(config) {
  const value = String(config?.storeDir ?? '').trim()
  return value === '' ? DEFAULT_STORE_DIR : value.replace(/[\\/]/gu, '').slice(0, 40)
}

/** 一次算齐：形态 + 目录布局。 */
export function resolveLayout(repoRoot, config) {
  return {
    profile: resolveProfile(repoRoot, config?.profile),
    privateDocs: privateDocsName(config),
    storeDir: storeDirName(config),
  }
}
