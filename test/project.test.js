/**
 * 工程形态与目录布局的判定。
 *
 * 这层是「同一个插件伺候两类仓库」的关节：认错了形态，通用仓库会冒出
 * MC 专属的按钮，MC 仓库会丢掉实例目录和构建缓存。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  genericProfile,
  looksLikeMinecraft,
  mcProfile,
  privateDocsName,
  resolveLayout,
  resolveProfile,
  storeDirName,
} from '../src/project.js'

function tempRepo(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wtb-profile-'))
  for (const [name, body] of Object.entries(files ?? {})) {
    const full = path.join(dir, name)
    fs.mkdirSync(path.dirname(full), { recursive: true })
    fs.writeFileSync(full, body)
  }
  return dir
}

test('没有 gradlew 的仓库是通用形态', () => {
  const dir = tempRepo({ 'README.md': '# hi' })
  assert.equal(looksLikeMinecraft(dir), false)
  assert.equal(resolveProfile(dir, undefined).id, 'generic')
  assert.equal(resolveProfile(dir, 'auto').id, 'generic')
})

test('有 gradlew.bat + build.gradle 的仓库是 MC 形态', () => {
  const dir = tempRepo({ 'gradlew.bat': '@echo off', 'build.gradle': '' })
  assert.equal(looksLikeMinecraft(dir), true)
  assert.equal(resolveProfile(dir, undefined).id, 'mc')
})

test('只写了一半不算 MC 工程', () => {
  const dir = tempRepo({ 'build.gradle': '' })
  assert.equal(looksLikeMinecraft(dir), false)
})

test('配置写死的形态压过自动判定', () => {
  const dir = tempRepo({ 'gradlew.bat': '@echo off', 'build.gradle': '' })
  assert.equal(resolveProfile(dir, 'generic').id, 'generic')
  assert.equal(resolveProfile(dir, 'generic').supportsLaunch, false)
  assert.equal(resolveProfile(dir, 'mc').id, 'mc')
  assert.equal(resolveProfile(dir, 'mc').supportsLaunch, true)
})

test('通用形态不提供实例、产物、启动，也不铺构建缓存', () => {
  assert.equal(genericProfile.instances('/nowhere'), null)
  assert.equal(genericProfile.artifact('/nowhere'), null)
  assert.equal(genericProfile.launch, null)
  assert.deepEqual(genericProfile.seedDirs, [])
  assert.deepEqual(genericProfile.sharedDirs, [])
})

test('MC 形态带实例、产物和构建缓存种子', () => {
  assert.equal(typeof mcProfile.instances, 'function')
  assert.equal(typeof mcProfile.artifact, 'function')
  assert.equal(typeof mcProfile.launch, 'function')
  assert.ok(mcProfile.seedDirs.includes('.gradle'))
})

test('私有文档与内层库目录名可配', () => {
  assert.equal(privateDocsName({}), 'design')
  assert.equal(privateDocsName({ privateDocs: 'notes' }), 'notes')
  assert.equal(storeDirName({}), '.design-store')
  assert.equal(storeDirName({ storeDir: '.docs-store' }), '.docs-store')
})

test('目录名里的路径分隔符被去掉，不许拼出目录外的路径', () => {
  assert.equal(privateDocsName({ privateDocs: '../escape' }), '..escape')
  assert.equal(storeDirName({ storeDir: 'a/b' }), 'ab')
})

test('resolveLayout 一次给齐形态和目录布局', () => {
  const dir = tempRepo({ 'gradlew.bat': '@echo off', 'build.gradle': '' })
  const layout = resolveLayout(dir, { privateDocs: 'notes', storeDir: '.store' })
  assert.equal(layout.profile.id, 'mc')
  assert.equal(layout.privateDocs, 'notes')
  assert.equal(layout.storeDir, '.store')

  const plain = resolveLayout(tempRepo({}), undefined)
  assert.equal(plain.profile.id, 'generic')
  assert.equal(plain.privateDocs, 'design')
  assert.equal(plain.storeDir, '.design-store')
})
