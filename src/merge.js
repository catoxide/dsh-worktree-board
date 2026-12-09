/**
 * 合并策略。
 *
 * ff / merge / rebase 合进去的内容是同一份，区别只在「历史长什么样」：
 *   ff     目标快进到源 —— 不产生新提交；前提是目标已经是源的祖先
 *   merge  生成一个合并提交 —— 历史里看得见这次合并
 *   rebase 把源的提交重放到目标上再快进 —— 历史变直，代价是源分支被改写
 *
 * 「能不能用」由同一组事实决定：面板据此把按钮点亮或点灰，
 * AI 工具据此拒绝不合法的合并。两边必须一致，所以判断写成纯函数。
 */

export const MERGE_STRATEGIES = ['ff', 'merge', 'rebase']

/**
 * 三种策略各自的前置条件。
 *
 * @param {object} facts
 * @param {boolean} facts.contentSame        两边内容已经一样（那就没什么可合）
 * @param {boolean} facts.canFastForward     目标已经是源的祖先
 * @param {boolean} facts.canRebase          源检出干净、且有提交可重放
 * @param {number}  facts.conflicts          代码冲突文件数
 * @param {boolean} facts.designConflict     design 有两边都改过的文件
 * @param {string[]} facts.designConflictFiles  design 冲突文件名
 * @param {string}  facts.targetBranch
 * @param {string}  facts.sourceBranch
 * @returns {Record<string, {available: boolean, code: string|null, reason: string|null}>}
 */
export function planStrategies(facts) {
  const {
    contentSame = false,
    canFastForward = false,
    canRebase = false,
    conflicts = 0,
    designConflict = false,
    designConflictFiles = [],
    targetBranch = '',
    sourceBranch = '',
  } = facts ?? {}

  const sameReason = `分支 ${sourceBranch} 和 ${targetBranch} 的内容已经一样，没有待合入的改动`
  const designReason = designConflict
    ? `design 有 ${designConflictFiles.length} 个冲突文件：${designConflictFiles.slice(0, 4).join('、')}`
    : null

  return {
    ff: {
      available: !contentSame && canFastForward,
      code: contentSame ? 'sameContent' : (canFastForward ? null : 'notAncestor'),
      reason: contentSame ? sameReason : (canFastForward ? null : `${targetBranch} 不是 ${sourceBranch} 的祖先，快进不了`),
    },
    merge: {
      available: !contentSame && conflicts === 0 && !designConflict,
      code: contentSame ? 'sameContent' : (conflicts > 0 ? 'conflicts' : (designConflict ? 'designConflict' : null)),
      reason: contentSame
        ? sameReason
        : (conflicts > 0 ? `预演发现 ${conflicts} 个代码冲突文件` : designReason),
    },
    rebase: {
      available: !contentSame && canRebase && !designConflict,
      code: contentSame ? 'sameContent' : (!canRebase ? 'dirtySource' : (designConflict ? 'designConflict' : null)),
      reason: contentSame
        ? sameReason
        : (!canRebase ? '源检出有未提交改动，变基不了' : designReason),
    },
  }
}
