import test from 'node:test'
import assert from 'node:assert/strict'
import { buildRows, parseCommits } from '../src/graph.js'
import { fixtureCommits, fixtureTrunk, FIXTURE } from './fixture-241.js'

/** 窗口里所有合并提交（实测：这七个的标题都以 merge: 开头）。 */
const MERGE_SHAS = ['04314ec', 'b85ad1a', '25363eb', 'f914d96', 'd70dc49', 'eb1734f', '1750fe4']

const TREE_C88176A = 'c88176ad85e28fe075b4099d73018063876f702d'
const TREE_9CC3F08 = '9cc3f089208a250d258c4bf88207ca797343c0d4'

function rows() {
  return buildRows(fixtureCommits(), fixtureTrunk()).rows
}

test('合并提交不占行', () => {
  const built = rows()
  for (const sha of MERGE_SHAS) {
    assert.equal(built.find((row) => row.sha === sha), undefined, `${sha} 是合并提交，不该有行`)
  }
})

test('六个内容相同的合并提交不产生任何行', () => {
  const built = rows()
  assert.equal(built.find((row) => row.tree === TREE_9CC3F08), undefined,
    'tree 9cc3f08 只有合并提交达到过，不该有行')
})

test('内容相同的提交合成一行', () => {
  const built = rows()
  const row = built.find((item) => item.tree === TREE_C88176A)
  assert.ok(row, 'tree c88176a 该有一行')
  assert.deepEqual(row.members.map((item) => item.sha), ['64ae790', 'e2a6ee5'],
    'revert 与被 revert 之前的提交内容相同，应在同一行')
})

test('同内容折叠后行数确实变少', () => {
  const built = rows()
  const nonMerge = FIXTURE.length - MERGE_SHAS.length
  assert.equal(built.length, nonMerge - 1, '只该因 e2a6ee5/64ae790 折叠掉一行')
})

test('每行的父行都存在，且都在自己下面', () => {
  const built = rows()
  const indexOfSha = new Map(built.map((row, index) => [row.full, index]))
  for (const [index, row] of built.entries()) {
    for (const parent of row.parents) {
      assert.ok(indexOfSha.has(parent), `${row.sha} 的父行 ${parent} 不在行序列里`)
      assert.ok(indexOfSha.get(parent) > index,
        `${row.sha} 的父行跑到它上面去了（行 ${indexOfSha.get(parent)} < ${index}）`)
    }
  }
})

test('主干占 0 号泳道', () => {
  const built = rows()
  const trunk = built.find((row) => row.trunk)
  assert.ok(trunk, '窗口里有主干行')
  assert.equal(trunk.lane, 0, '主干必须在 0 号泳道')
  for (const row of built) {
    if (row.trunk) continue
    assert.notEqual(row.lane, 0, `${row.sha} 不是主干，不该占 0 号泳道`)
  }
})

test('泳道数不超过实际用到的最大编号', () => {
  const built = buildRows(fixtureCommits(), fixtureTrunk())
  let max = -1
  for (const row of built.rows) max = Math.max(max, ...row.used)
  assert.equal(built.laneCount, max + 1)
})

test('parseCommits 能读懂 git log 的分隔格式', () => {
  const line = ['full1', 'p1 p2', 'short1', 'tree1', '主题', '(HEAD -> main, origin/main)'].join('\u001f')
  const parsed = parseCommits(line)
  assert.equal(parsed.length, 1)
  assert.equal(parsed[0].full, 'full1')
  assert.equal(parsed[0].tree, 'tree1')
  assert.equal(parsed[0].subject, '主题')
  assert.deepEqual(parsed[0].parents, ['p1', 'p2'])
  assert.deepEqual(parsed[0].refs, ['main', 'origin/main'])
})
