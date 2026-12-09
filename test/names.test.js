/**
 * 检出的显示名与注册名。
 *
 * 显示名给人看（中文、空格都行），注册名要能当目录名和 git 分支名用。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  checkoutIdFor,
  displayForPath,
  displayNameOf,
  nameKey,
  readNames,
  writeNames,
} from '../src/names.js'

test('显示名可以是中文', () => {
  assert.equal(displayNameOf('背包重构'), '背包重构')
  assert.equal(displayNameOf('  背包   重构  '), '背包 重构')
})

test('显示名不许带路径分隔符和控制字符', () => {
  assert.throws(() => displayNameOf('a/b'), /不能有/u)
  assert.throws(() => displayNameOf('a\\b'), /不能有/u)
  assert.throws(() => displayNameOf('a\u0000b'), /控制字符/u)
})

test('显示名有长度上限', () => {
  assert.throws(() => displayNameOf('x'.repeat(41)), /最多 40/u)
  assert.equal(displayNameOf('x'.repeat(40)).length, 40)
})

test('注册名是 ASCII slug 加哈希，能过 git 的 ref 校验', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'wtb-names-'))
  const id = checkoutIdFor('背包重构', base)
  assert.match(id, /^wt-[0-9a-f]{6}$/u)
  assert.doesNotThrow(() => displayNameOf(id))
})

test('注册名在同一个目录里不重样', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'wtb-names-'))
  const a = checkoutIdFor('同名', base)
  fs.mkdirSync(path.join(base, a))
  const b = checkoutIdFor('同名', base)
  assert.notEqual(a, b)
})

test('显示名存在 _worktrees/.names.json 里，读回来还是它', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'wtb-names-'))
  const dir = path.join(base, 'wt-abc')
  fs.mkdirSync(dir)
  writeNames(base, { [nameKey(dir)]: '背包重构' })
  assert.deepEqual(readNames(base), { [nameKey(dir)]: '背包重构' })
  assert.equal(displayForPath(dir), '背包重构')
})

test('没登记过显示名就退回目录名', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'wtb-names-'))
  const dir = path.join(base, 'wt-xyz')
  fs.mkdirSync(dir)
  assert.equal(displayForPath(dir), 'wt-xyz')
})
