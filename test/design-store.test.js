/**
 * 私有文档的三方合并。
 *
 * base = 内层库里 HEAD（上次合并后的状态），ours = 主检出，theirs = 源检出。
 * 规矩只有一条：双方都改过同一个文件 ⇒ 冲突，先拦下来交给人。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  applyDesignPlan,
  commitDesignToStore,
  designMergePlan,
  designStoreDir,
  listFilesDeep,
} from '../src/design-store.js'

const layout = { privateDocs: 'design', storeDir: '.design-store' }

function makeDirs() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'wtb-docs-'))
  const primary = path.join(base, 'primary')
  const source = path.join(base, 'source')
  fs.mkdirSync(path.join(primary, 'design'), { recursive: true })
  fs.mkdirSync(path.join(source, 'design'), { recursive: true })
  return { base, primary, source }
}

function write(root, rel, body) {
  const full = path.join(root, 'design', rel)
  fs.mkdirSync(path.dirname(full), { recursive: true })
  fs.writeFileSync(full, body)
}

test('库里还没有基线时，源检出的文档就是要合入的内容', () => {
  const { primary, source } = makeDirs()
  write(source, 'a.md', 'from source')
  const plan = designMergePlan(primary, source, layout)
  assert.deepEqual(plan.update, ['a.md'])
  assert.deepEqual(plan.conflict, [])
})

test('主检出没动过这个文件 → 直接取源检出的版本', () => {
  const { primary, source } = makeDirs()
  write(primary, 'a.md', 'base')
  write(source, 'a.md', 'base')
  commitDesignToStore(primary, primary, 'base', layout)   // 库里记下 base
  write(source, 'a.md', 'changed by source')
  const plan = designMergePlan(primary, source, layout)
  assert.deepEqual(plan.update, ['a.md'])
  assert.deepEqual(plan.conflict, [])
})

test('两边都改过同一个文件 ⇒ 冲突', () => {
  const { primary, source } = makeDirs()
  write(primary, 'a.md', 'base')
  write(source, 'a.md', 'base')
  commitDesignToStore(primary, primary, 'base', layout)
  write(primary, 'a.md', 'changed by primary')
  write(source, 'a.md', 'changed by source')
  const plan = designMergePlan(primary, source, layout)
  assert.deepEqual(plan.conflict, ['a.md'])
  assert.deepEqual(plan.update, [])
})

test('源检出没动过 → 保留主检出的版本', () => {
  const { primary, source } = makeDirs()
  write(primary, 'a.md', 'base')
  write(source, 'a.md', 'base')
  commitDesignToStore(primary, primary, 'base', layout)
  write(primary, 'a.md', 'changed by primary')
  const plan = designMergePlan(primary, source, layout)
  assert.deepEqual(plan.conflict, [])
  assert.deepEqual(plan.update, [])
  assert.equal(plan.unchanged, 1)
})

test('源检出删了文件、主检出没动过 ⇒ 跟着删', () => {
  const { primary, source } = makeDirs()
  write(primary, 'a.md', 'base')
  write(source, 'a.md', 'base')
  commitDesignToStore(primary, primary, 'base', layout)
  fs.rmSync(path.join(source, 'design', 'a.md'))
  const plan = designMergePlan(primary, source, layout)
  assert.deepEqual(plan.remove, ['a.md'])
  assert.deepEqual(plan.conflict, [])
})

test('两边改的是不同文件 ⇒ 各归各，不算冲突', () => {
  const { primary, source } = makeDirs()
  write(primary, 'a.md', 'base a')
  write(primary, 'b.md', 'base b')
  write(source, 'a.md', 'base a')
  write(source, 'b.md', 'base b')
  commitDesignToStore(primary, primary, 'base', layout)
  write(primary, 'a.md', 'primary edits a')
  write(source, 'b.md', 'source edits b')
  const plan = designMergePlan(primary, source, layout)
  assert.deepEqual(plan.conflict, [])
  assert.deepEqual(plan.update, ['b.md'])
})

test('执行合并计划：改动落到主检出，删除也照做', () => {
  const { primary, source } = makeDirs()
  write(primary, 'keep.md', 'keep')
  write(source, 'new.md', 'new')
  const plan = designMergePlan(primary, source, layout)
  const applied = applyDesignPlan(primary, source, plan, layout)
  assert.equal(applied, 1)
  assert.equal(fs.readFileSync(path.join(primary, 'design', 'new.md'), 'utf8'), 'new')
})

test('文档目录名可配：换成 notes/ 也照样工作', () => {
  const { base, primary, source } = makeDirs()
  const notesLayout = { privateDocs: 'notes', storeDir: '.notes-store' }
  fs.mkdirSync(path.join(primary, 'notes'), { recursive: true })
  fs.mkdirSync(path.join(source, 'notes'), { recursive: true })
  fs.writeFileSync(path.join(source, 'notes', 'a.md'), 'hello')
  const plan = designMergePlan(primary, source, notesLayout)
  assert.deepEqual(plan.update, ['a.md'])
  assert.equal(designStoreDir(primary, '.notes-store'), path.join(primary, '.notes-store'))
  assert.deepEqual(listFilesDeep(path.join(source, 'notes')), ['a.md'])
  assert.ok(base)
})

test('写进库里：有变化才产生提交', () => {
  const { primary } = makeDirs()
  write(primary, 'a.md', 'one')
  const first = commitDesignToStore(primary, primary, 'first', layout)
  assert.equal(first.committed, true)
  assert.equal(first.files, 1)
  const second = commitDesignToStore(primary, primary, 'second', layout)
  assert.equal(second.committed, false)
})
