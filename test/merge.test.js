/**
 * 合并策略的前置条件。
 *
 * 期望值是手写死的（不是从实现里算出来的），所以它真的在证明规则，
 * 而不是复述实现。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { planStrategies, MERGE_STRATEGIES } from '../src/merge.js'

const base = {
  contentSame: false,
  canFastForward: false,
  canRebase: false,
  conflicts: 0,
  designConflict: false,
  designConflictFiles: [],
  targetBranch: 'main',
  sourceBranch: 'agent/wt-1',
}

test('三种策略齐全', () => {
  assert.deepEqual([...MERGE_STRATEGIES], ['ff', 'merge', 'rebase'])
})

test('什么都能做时三种策略都可用', () => {
  const plan = planStrategies({ ...base, canFastForward: true, canRebase: true })
  assert.equal(plan.ff.available, true)
  assert.equal(plan.merge.available, true)
  assert.equal(plan.rebase.available, true)
  assert.equal(plan.ff.code, null)
  assert.equal(plan.merge.code, null)
  assert.equal(plan.rebase.code, null)
})

test('目标不是源的祖先 → 快进不可用，其余可用', () => {
  const plan = planStrategies({ ...base, canFastForward: false, canRebase: true })
  assert.equal(plan.ff.available, false)
  assert.equal(plan.ff.code, 'notAncestor')
  assert.equal(plan.merge.available, true)
  assert.equal(plan.rebase.available, true)
})

test('有代码冲突 → 只有合并提交不可用，快进与变基仍可选', () => {
  const plan = planStrategies({ ...base, canFastForward: true, canRebase: true, conflicts: 3 })
  assert.equal(plan.merge.available, false)
  assert.equal(plan.merge.code, 'conflicts')
  assert.equal(plan.ff.available, true)
  assert.equal(plan.rebase.available, true)
})

test('design 有冲突 → 合并与变基都不可用', () => {
  const plan = planStrategies({
    ...base, canFastForward: true, canRebase: true,
    designConflict: true, designConflictFiles: ['a.md', 'b.md'],
  })
  assert.equal(plan.merge.available, false)
  assert.equal(plan.rebase.available, false)
  assert.equal(plan.merge.code, 'designConflict')
  assert.equal(plan.rebase.code, 'designConflict')
})

test('源检出不干净 → 变基不可用', () => {
  const plan = planStrategies({ ...base, canFastForward: true, canRebase: false })
  assert.equal(plan.rebase.available, false)
  assert.equal(plan.rebase.code, 'dirtySource')
  assert.equal(plan.ff.available, true)
  assert.equal(plan.merge.available, true)
})

test('两边内容一样 → 三种策略全都不可用', () => {
  const plan = planStrategies({ ...base, contentSame: true, canFastForward: true, canRebase: true })
  for (const key of MERGE_STRATEGIES) {
    assert.equal(plan[key].available, false)
    assert.equal(plan[key].code, 'sameContent')
  }
})

test('不可用时一定给出理由；可用时没有理由', () => {
  const cases = [
    { ...base, canFastForward: true, canRebase: true },
    { ...base },
    { ...base, conflicts: 2 },
    { ...base, designConflict: true, designConflictFiles: ['x'] },
    { ...base, contentSame: true },
  ]
  for (const facts of cases) {
    const plan = planStrategies(facts)
    for (const key of MERGE_STRATEGIES) {
      if (plan[key].available) {
        assert.equal(plan[key].reason, null, `${key} 可用时不该有理由`)
      } else {
        assert.equal(typeof plan[key].reason, 'string')
        assert.ok(plan[key].reason.length > 0, `${key} 不可用时必须有理由`)
      }
    }
  }
})

test('冲突理由要带上冲突文件数', () => {
  const plan = planStrategies({ ...base, conflicts: 4 })
  assert.match(plan.merge.reason, /4/u)
})
