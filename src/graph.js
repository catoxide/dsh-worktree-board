/**
 * 泳道图计算。
 *
 * 一行 = 一份内容，不是一个提交。
 *
 * 理由（都来自 catoxides-battle-rebuild-241 的实测）：
 * · 「merge: main → agent/wt-3e460e」这类合并提交六个里有六个是同一棵树
 *   （tree 9cc3f08）—— 它们是分支之间的记账，不是六份内容。
 * · 被 revert 掉的那次改动，revert 之后的内容和被 revert 之前完全相同
 *   （e2a6ee5 与 64ae790 同为 tree c88176a）。
 *
 * 所以规则是：按 tree 哈希分组，一组一行；组合并提交不占行，
 * 只在泳道之间产生「互相拉取」的几何。
 */

/** 解析 git log 的输出。commits 是新→旧。 */
export function parseCommits(text) {
  const commits = []
  const lines = String(text ?? '').split('\n')
  for (const raw of lines) {
    if (raw.trim() === '') continue
    const [full, parentText, short, tree, subject, decoration] = raw.split('\u001f')
    if (!full) continue
    commits.push({
      full,
      short: short ?? '',
      tree: tree ?? '',
      subject: subject ?? '',
      parents: String(parentText ?? '').split(' ').filter(Boolean),
      refs: parseRefs(decoration ?? ''),
    })
  }
  return commits
}

function parseRefs(text) {
  if (typeof text !== 'string' || text.trim() === '') return []
  return text
    .replace(/^[\s(]+/u, '')
    .replace(/[\s)]+$/u, '')
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part !== '')
    .map((part) => (part.startsWith('HEAD -> ') ? part.slice(8).trim() : part))
}

/**
 * 把提交流变成行序列。
 *
 * 行的身份是「一份内容」，但只有同一条线上的同内容才并成一行。
 *
 * 为什么不是简单地按 tree 全局分组：同一棵树可能出现在互不相干的分支上
 * （比如主干早期的一次改动被 revert 掉，后来在别的分支上又做回了同样的内容）。
 * 全局分组会把两条线并成一行，那条分支的长边会横跨整张图，反而更看不懂。
 * 所以规则收窄为：沿第一父链往上找，找到最近的同内容祖先就并进那一行。
 *
 * 合并提交不占行：它们是分支之间的记账，内容已经被各自的行覆盖了。
 */
export function buildRows(commits, trunkChain = new Set()) {
  const list = commits ?? []
  const bySha = new Map()
  list.forEach((commit, index) => {
    commit.index = index
    bySha.set(commit.full, commit)
  })

  // ── 先从最老的一端往上算：祖先的归属先定下来
  const anchorOf = new Map() // sha → 所属行的代表（合并提交为 null）
  const oldestFirst = [...list].sort((a, b) => b.index - a.index)
  for (const commit of oldestFirst) {
    if (commit.parents.length > 1) {
      anchorOf.set(commit.full, null)
      continue
    }
    let found = null
    let parentSha = commit.parents[0]
    const seen = new Set()
    while (parentSha && !seen.has(parentSha)) {
      seen.add(parentSha)
      const parent = bySha.get(parentSha)
      if (!parent) break
      if (parent.parents.length <= 1 && parent.tree === commit.tree) { found = parent; break }
      parentSha = parent.parents[0]
    }
    anchorOf.set(commit.full, found ? (anchorOf.get(found.full) ?? found.full) : commit.full)
  }

  // ── 归行：每个代表一行，其余同内容提交挂在它下面
  const rowsByKey = new Map()
  for (const commit of list) {
    const key = anchorOf.get(commit.full)
    if (!key) continue // 合并提交不占行
    let row = rowsByKey.get(key)
    if (!row) {
      row = { key, tree: bySha.get(key).tree, members: [] }
      rowsByKey.set(key, row)
    }
    row.members.push(commit)
  }

  const rowKeyOf = new Map()
  for (const [sha, key] of anchorOf) if (key) rowKeyOf.set(sha, key)

  // ── 解析父行：穿过合并提交和被折叠掉的提交，落到真正占行的那些
  const resolve = (sha, seen) => {
    const commit = bySha.get(sha)
    if (!commit) return [] // 窗口之外
    if (commit.parents.length <= 1) {
      const key = rowKeyOf.get(sha)
      return key ? [key] : []
    }
    // 合并提交不占行：它的父行就是它的行
    const next = new Set(seen)
    next.add(sha)
    const out = []
    for (const parent of commit.parents) {
      for (const key of resolve(parent, next)) {
        if (!out.includes(key)) out.push(key)
      }
    }
    return out
  }

  // ── 生成行
  const rows = []
  for (const [key, group] of rowsByKey) {
    const anchor = bySha.get(key)
    const parents = anchor.parents.length === 0 ? [] : resolve(anchor.parents[0], new Set())
    const parentKeys = parents.filter((item) => item !== key)
    const members = [...group.members].sort((a, b) => a.index - b.index)
    rows.push({
      key,
      tree: group.tree,
      sha: anchor.short,
      full: anchor.full,
      subject: anchor.subject,
      refs: [...new Set(members.flatMap((item) => item.refs))],
      parents: parentKeys,
      members: members.map((item) => ({
        sha: item.short,
        full: item.full,
        subject: item.subject,
        merge: item.parents.length > 1,
        index: item.index,
      })),
      trunk: trunkChain.has(anchor.full),
      index: anchor.index,
    })
  }

  rows.sort((a, b) => a.index - b.index)
  assignLanes(rows, trunkChain)
  return { rows, laneCount: laneCountOf(rows) }
}

/**
 * 分泳道：主干固定占 0 号，其余从 1 号起找空位。
 * 分支遇到主干上的提交就并进去（画一条并入线），而不是把主干挤到右边 ——
 * 泳道序号决定颜色，主干一跳道就会换色。
 */
function assignLanes(rows, trunkChain = new Set()) {
  const lanes = []
  const joins = new Map() // sha → 需要在这一行并入的泳道
  const allocateBranchLane = (sha) => {
    // 0 号永远是主干的颜色：没有主干时就空着，不能让分支抢走
    if (lanes.length === 0) lanes.push(null)
    for (let index = 1; index < lanes.length; index += 1) {
      if (lanes[index] === null) { lanes[index] = sha; return index }
    }
    lanes.push(sha)
    return lanes.length - 1
  }

  for (const row of rows) {
    let lane = lanes.indexOf(row.full)
    if (lane === -1) {
      if (row.trunk && lanes[0] == null) {
        lane = 0
        lanes[0] = row.full
      } else {
        lane = allocateBranchLane(row.full)
      }
    }
    // 同一提交被多条泳道盯着：左边那条继续，其余在本行并入（画成 |/ 的收线）
    const incoming = []
    for (let index = lane + 1; index < lanes.length; index += 1) {
      if (lanes[index] === row.full) incoming.push(index)
    }
    const before = lanes.slice()
    for (const index of incoming) lanes[index] = null

    const edges = []
    if (row.parents.length === 0) {
      lanes[lane] = null
    } else {
      const first = row.parents[0]
      const existing = lanes.indexOf(first)
      if (existing === -1 && trunkChain.has(first) && lanes[0] == null) {
        // 父行在主干上、还没被任何泳道认领：主干占 0 号，本泳道从主干岔出去。
        // 不这么处理的话，主干那一行会被先到的分支泳道抢走（主干颜色也就没了）。
        lanes[0] = first
        lanes[lane] = null
        edges.push({ lane: 0 })
      } else if (existing !== -1 && existing !== lane) {
        if (existing > lane) {
          // 父行在右边：本泳道接管它（主干不跳道），右边那条稍后在父行那行并入
          lanes[lane] = first
          edges.push({ lane })
          const set = joins.get(first) ?? new Set()
          set.add(existing)
          joins.set(first, set)
        } else {
          // 父行在左边（多是主干）：本泳道到此为止，画一条斜线过去
          lanes[lane] = null
          edges.push({ lane: existing })
        }
      } else {
        lanes[lane] = first
        edges.push({ lane })
      }
      for (let index = 1; index < row.parents.length; index += 1) {
        const parent = row.parents[index]
        let target = lanes.indexOf(parent)
        if (target === -1) {
          // 只有真正在主干链上的父行才能占 0 号泳道
          if (trunkChain.has(parent) && lanes[0] == null) {
            target = 0
            lanes[0] = parent
          } else {
            target = allocateBranchLane(parent)
          }
        }
        edges.push({ lane: target })
      }
    }
    while (lanes.length > 0 && lanes[lanes.length - 1] === null) lanes.pop()
    const after = lanes.slice()

    const used = new Set([lane])
    const width = Math.max(before.length, after.length)
    for (let index = 0; index < width; index += 1) {
      if (before[index] != null) used.add(index)
      if (after[index] != null) used.add(index)
    }
    for (const edge of edges) used.add(edge.lane)
    const usedList = [...used].sort((a, b) => a - b)

    row.lane = lane
    row.above = before[lane] != null
    row.below = after[lane] != null
    row.used = usedList
    row.edges = edges
    row.incoming = [...(joins.get(row.full) ?? [])].filter((item) => item !== lane)
    joins.delete(row.full)
    // 有多条父行 = 这一行是几条泳道汇合的地方
    row.join = new Set(row.parents).size > 1
  }
}

function laneCountOf(rows) {
  let count = 0
  for (const row of rows) {
    const last = row.used[row.used.length - 1]
    if (last != null) count = Math.max(count, last + 1)
  }
  return count
}
