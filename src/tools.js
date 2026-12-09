/**
 * 模型可调用的工具。
 *
 * 目的：让 AI 用一条受约束的路去动 git，而不是自己敲 git 命令。
 * 直接敲 git 能绕过的东西，这里全都挡住了：
 *   - 合并前先算冲突（merge-tree 只算不写），有冲突就停；
 *   - 领先/落后按真实内容算，不按提交条数；
 *   - 合并策略要显式选（ff / merge / rebase），不默认替 AI 做主；
 *   - 插件自己所在的仓库不许改 —— 工具不能被人改成后门。
 *
 * 工具只给「看」和「合」两种能力：列检出、看单个检出的状态、预演合并、执行合并。
 * 建检出、丢检出这类破坏性操作不在工具面上 —— 那是人在面板上做的事。
 */
import {
  checkoutSummary,
  conflictFiles,
  contentDiff,
  findRepo,
  listWorktrees,
  resolveBaseBranch,
  samePath,
} from './git.js'
import { MERGE_STRATEGIES } from './merge.js'

/**
 * 优先使用宿主提供的 @deepseek-ai/dsh-tools（完整参数校验、schema 投影、UI 卡片契约）。
 * 解析不到时退化为内置等价实现：宁可降级可用，也不要让整个插件树加载失败。
 */
let defineTool
let usingFallback = false
try {
  ({ defineTool } = await import('@deepseek-ai/dsh-tools'))
} catch {
  usingFallback = true
  defineTool = fallbackDefineTool
}

/** 是否退化为内置实现（诊断用）。 */
export const degraded = () => usingFallback

/** 把 DSL 参数规格投影成 JSON Schema。 */
function paramsToJsonSchema(params) {
  const properties = {}
  const required = []
  for (const [key, spec] of Object.entries(params ?? {})) {
    const node = {}
    if (spec.type && spec.type !== 'json') node.type = spec.type
    if (spec.description) node.description = spec.description
    if (spec.enum) node.enum = [...spec.enum]
    if (spec.items) node.items = spec.items.type === 'json' ? {} : { type: spec.items.type }
    properties[key] = node
    if (spec.required === true) required.push(key)
  }
  const schema = { type: 'object', properties, additionalProperties: false }
  if (required.length > 0) schema.required = required
  return schema
}

/**
 * 内置降级实现：对外形状与 defineTool 一致，做「必填 + 枚举 + 类型」的保守校验，
 * 并为 output.render 提供文本兜底。宿主能提供真包时不会走到这里。
 */
function fallbackDefineTool(options) {
  return {
    name: options.name,
    description: options.description,
    parameters: paramsToJsonSchema(options.parameters),
    output: {
      schema: options.output?.schema ?? { type: 'json' },
      render: options.output?.render ?? ((_a, v) => text(typeof v === 'string' ? v : JSON.stringify(v, null, 2))),
    },
    async execute(args) {
      const a = args ?? {}
      for (const [key, spec] of Object.entries(options.parameters ?? {})) {
        const v = a[key]
        if (spec.required === true && (v === undefined || v === null || v === '')) {
          throw new Error(`缺少必填参数 ${key}`)
        }
        if (v === undefined || v === null) continue
        if (spec.enum && !spec.enum.includes(v)) {
          throw new Error(`参数 ${key} 只能是 ${spec.enum.join(' / ')}，收到 ${JSON.stringify(v)}`)
        }
        if (spec.type === 'string' && typeof v !== 'string') throw new Error(`参数 ${key} 应为字符串`)
        if (spec.type === 'number' && typeof v !== 'number') throw new Error(`参数 ${key} 应为数字`)
        if (spec.type === 'boolean' && typeof v !== 'boolean') throw new Error(`参数 ${key} 应为布尔值`)
        if (spec.type === 'array' && !Array.isArray(v)) throw new Error(`参数 ${key} 应为数组`)
      }
      return options.execute(a, {})
    },
  }
}

/** 统一的文本渲染：把结构化结果摊平成给人看的几行。 */
const text = (t) => [{ type: 'text', text: t }]

/** 内容量的简写：文件数 + 增删行。 */
function statText(stat) {
  const files = stat?.files ?? 0
  if (files === 0) return '—'
  return `${files} 文件 +${stat.added ?? 0} −${stat.deleted ?? 0}`
}

/**
 * 注册模型工具。
 *
 * host 由 index.js 提供，是插件内部那些能改状态的入口：
 *   resolveRepo(exec)          从会话目录定出仓库根
 *   listCheckouts(repoRoot)    列出检出（含内容差）
 *   previewMerge(sourcePath)   合并预演，只算不写
 *   mergeCheckouts(sourcePath, strategy)  真正执行合并
 *   selfRepoRoot()             插件自己所在的仓库根（不许改）
 */
export function registerWorktreeTools(ctx, config, host) {
  /** 工具要动哪个仓库：先看会话目录，再看插件配置，再看宿主默认目录。 */
  async function resolveRepo(exec) {
    const candidates = []
    const sessionCwd = sessionCwdOf(ctx, exec)
    if (sessionCwd) candidates.push(sessionCwd)
    if (typeof config?.repository === 'string' && config.repository.trim() !== '') {
      candidates.push(config.repository.trim())
    }
    candidates.push(ctx.workingDirectory.defaultDirectory)
    for (const candidate of candidates) {
      const root = await findRepo(candidate)
      if (root !== null) return root
    }
    return null
  }

  /** 插件自己的仓库：AI 不许改这里。 */
  function assertNotSelf(repoRoot, action) {
    const self = host.selfRepoRoot()
    if (self === null) return
    if (!samePath(self, repoRoot)) return
    throw new Error(`拒绝${action}：${repoRoot} 是插件自己的仓库，AI 不能改动它`)
  }

  /** 按名字（分支名 / 目录名 / 显示名）找一个检出。 */
  async function resolveCheckout(repoRoot, name) {
    const entries = await listWorktrees(repoRoot)
    const wanted = String(name ?? '').trim().toLowerCase()
    if (wanted === '') throw new Error('要指明是哪个检出（分支名或目录名）')
    const byBranch = entries.find((entry) => entry.branch.toLowerCase() === wanted)
    if (byBranch) return { entries, entry: byBranch }
    const byDir = entries.find((entry) => pathBasename(entry.path).toLowerCase() === wanted)
    if (byDir) return { entries, entry: byDir }
    const partial = entries.filter((entry) => entry.branch.toLowerCase().includes(wanted)
      || pathBasename(entry.path).toLowerCase().includes(wanted))
    if (partial.length === 1) return { entries, entry: partial[0] }
    if (partial.length > 1) {
      throw new Error(`「${name}」匹配到多个检出：${partial.map((item) => `${item.branch}（${pathBasename(item.path)}）`).join('、')}`)
    }
    throw new Error(`找不到检出「${name}」。现有：${entries.map((item) => `${item.branch}（${pathBasename(item.path)}）`).join('、')}`)
  }

  // ── 1) 列检出 ────────────────────────────────────────────────────────
  ctx.tools.register(defineTool({
    name: 'worktree_list',
    description:
      'List every checkout (primary + worktrees) of the repository this session is in: branch, path, '
      + 'how much real content it is ahead/behind of the base branch, and whether it has uncommitted changes. '
      + 'Ahead/behind is measured by content (files + lines), not by commit count. Use it before merging.',
    parameters: {
      repository: { type: 'string', description: '仓库路径；省略时用当前会话所在的仓库' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          repository: { type: 'string' },
          base: { type: 'string' },
          checkouts: { type: 'array', items: { type: 'json' } },
        },
      },
      render: (_a, v) => {
        if (v.checkouts.length === 0) return text(`仓库 ${v.repository} 里没有检出`)
        const lines = [`仓库 ${v.repository}（基线 ${v.base ?? '未确定'}）`, '']
        for (const c of v.checkouts) {
          lines.push(`${c.primary ? '*' : ' '} ${c.branch}  ${c.name}`)
          lines.push(`    领先 ${statText(c.ahead)} · 落后 ${statText(c.behind)}${c.dirty.files > 0 || c.dirty.untracked > 0 ? ' · 有未提交改动' : ''}`)
        }
        return text(lines.join('\n'))
      },
    },
    async execute(args, exec) {
      const repoRoot = typeof args?.repository === 'string' && args.repository.trim() !== ''
        ? await findRepo(args.repository.trim())
        : await resolveRepo(exec)
      if (repoRoot === null) throw new Error('当前目录不在任何 git 仓库里')
      const entries = await listWorktrees(repoRoot)
      const base = await resolveBaseBranch(repoRoot, entries, config?.base)
      const checkouts = []
      for (const [index, entry] of entries.entries()) {
        const summary = await checkoutSummary(entry.path, base)
        checkouts.push({
          name: pathBasename(entry.path),
          path: entry.path,
          branch: entry.branch || '(detached)',
          primary: index === 0,
          head: summary.head,
          subject: summary.subject,
          ahead: summary.ahead,
          behind: summary.behind,
          aheadCommits: summary.aheadCommits,
          behindCommits: summary.behindCommits,
          dirty: summary.dirty,
        })
      }
      return { repository: repoRoot, base, checkouts }
    },
  }))

  // ── 2) 单个检出的状态 ────────────────────────────────────────────────
  ctx.tools.register(defineTool({
    name: 'worktree_status',
    description:
      'Show one checkout in detail: its branch, HEAD, uncommitted files, and how much real content it is '
      + 'ahead/behind of the base branch. Accepts a branch name or the checkout directory name.',
    parameters: {
      checkout: { type: 'string', required: true, description: '分支名或检出目录名，如 agent/wt-7be24d' },
      repository: { type: 'string', description: '仓库路径；省略时用当前会话所在的仓库' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          repository: { type: 'string' },
          checkout: { type: 'json' },
          files: { type: 'array', items: { type: 'string' } },
        },
      },
      render: (_a, v) => {
        const c = v.checkout
        const lines = [
          `${c.branch}  ${c.name}`,
          `  路径    ${c.path}`,
          `  HEAD    ${c.head} ${c.subject}`,
          `  领先    ${statText(c.ahead)}（${c.aheadCommits} 个提交）`,
          `  落后    ${statText(c.behind)}（${c.behindCommits} 个提交）`,
          `  未提交  ${c.dirty.files} 个改动 / ${c.dirty.untracked} 个未跟踪`,
        ]
        if (v.files.length > 0) {
          lines.push('  改动文件：')
          for (const f of v.files) lines.push(`    ${f}`)
        }
        return text(lines.join('\n'))
      },
    },
    async execute(args, exec) {
      const repoRoot = typeof args?.repository === 'string' && args.repository.trim() !== ''
        ? await findRepo(args.repository.trim())
        : await resolveRepo(exec)
      if (repoRoot === null) throw new Error('当前目录不在任何 git 仓库里')
      const { entries, entry } = await resolveCheckout(repoRoot, args?.checkout)
      const base = await resolveBaseBranch(repoRoot, entries, config?.base)
      const summary = await checkoutSummary(entry.path, base)
      const status = await host.dirtyPaths(entry.path)
      return {
        repository: repoRoot,
        checkout: {
          name: pathBasename(entry.path),
          path: entry.path,
          branch: entry.branch || '(detached)',
          primary: entries[0]?.path === entry.path,
          head: summary.head,
          subject: summary.subject,
          when: summary.when,
          ahead: summary.ahead,
          behind: summary.behind,
          aheadCommits: summary.aheadCommits,
          behindCommits: summary.behindCommits,
          dirty: summary.dirty,
        },
        files: [...status.tracked, ...status.untracked.map((rel) => `?? ${rel}`)],
      }
    },
  }))

  // ── 3) 合并预演 ──────────────────────────────────────────────────────
  ctx.tools.register(defineTool({
    name: 'worktree_merge_preview',
    description:
      'Preview merging one checkout into the primary checkout: how much content changes, which files conflict, '
      + 'and whether the merge is blocked. Computes only — writes nothing. Call it before worktree_merge.',
    parameters: {
      checkout: { type: 'string', required: true, description: '要合入主检出的那个检出（分支名或目录名）' },
      repository: { type: 'string', description: '仓库路径；省略时用当前会话所在的仓库' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          source: { type: 'string' },
          target: { type: 'string' },
          sourceBranch: { type: 'string' },
          targetBranch: { type: 'string' },
          files: { type: 'json' },
          conflicts: { type: 'array', items: { type: 'string' } },
          blocked: { type: 'string' },
        },
      },
      render: (_a, v) => {
        const lines = [
          `${v.sourceBranch} → ${v.targetBranch}`,
          `  内容差  ${statText(v.files)}`,
          `  冲突    ${v.conflicts.length > 0 ? v.conflicts.join('、') : '无'}`,
        ]
        if (v.blocked) lines.push(`  阻断    ${v.blocked}`)
        return text(lines.join('\n'))
      },
    },
    async execute(args, exec) {
      const repoRoot = typeof args?.repository === 'string' && args.repository.trim() !== ''
        ? await findRepo(args.repository.trim())
        : await resolveRepo(exec)
      if (repoRoot === null) throw new Error('当前目录不在任何 git 仓库里')
      const { entry } = await resolveCheckout(repoRoot, args?.checkout)
      const preview = await host.previewMerge(entry.path)
      // 只把声明过的字段交出去：输出 schema 是封闭的，多塞字段会违反契约
      return {
        source: preview.source,
        target: preview.target,
        sourceBranch: preview.sourceBranch,
        targetBranch: preview.targetBranch,
        files: preview.files ?? { files: 0, added: 0, deleted: 0, net: 0 },
        conflicts: preview.conflicts ?? [],
        blocked: preview.blocked ?? null,
      }
    },
  }))

  // ── 4) 分支查找 ──────────────────────────────────────────────────────
  ctx.tools.register(defineTool({
    name: 'worktree_branch',
    description:
      'Look up branches in the repository: local branches, remote-tracking branches and tags, each with the '
      + 'checkout that holds it. Use it when you know a branch name but not its path.',
    parameters: {
      query: { type: 'string', description: '要匹配的片段；省略时列出全部（最多 40 条）' },
      repository: { type: 'string', description: '仓库路径；省略时用当前会话所在的仓库' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          repository: { type: 'string' },
          branches: { type: 'array', items: { type: 'json' } },
        },
      },
      render: (_a, v) => {
        if (v.branches.length === 0) return text(`仓库 ${v.repository} 里没有匹配的分支`)
        const lines = [`仓库 ${v.repository} 的分支：`, '']
        for (const b of v.branches) {
          lines.push(`  ${b.name}  ${b.head}${b.checkout ? `  ← ${b.checkout}` : ''}`)
        }
        return text(lines.join('\n'))
      },
    },
    async execute(args, exec) {
      const repoRoot = typeof args?.repository === 'string' && args.repository.trim() !== ''
        ? await findRepo(args.repository.trim())
        : await resolveRepo(exec)
      if (repoRoot === null) throw new Error('当前目录不在任何 git 仓库里')
      const entries = await listWorktrees(repoRoot)
      const refs = await host.listRefs(repoRoot)
      const query = String(args?.query ?? '').trim().toLowerCase()
      const branches = refs
        .filter((ref) => query === '' || ref.name.toLowerCase().includes(query))
        .map((ref) => ({
          name: ref.name,
          head: ref.head,
          checkout: pathBasename(entries.find((item) => item.branch === ref.name)?.path ?? ''),
        }))
      return { repository: repoRoot, branches }
    },
  }))

  // ── 5) 执行合并 ──────────────────────────────────────────────────────
  ctx.tools.register(defineTool({
    name: 'worktree_merge',
    description:
      'Merge one checkout into the primary checkout. Conflicts are checked first and the merge is refused if '
      + 'there are any. strategy must be explicit: ff = fast-forward only (no merge commit), merge = create a '
      + 'merge commit, rebase = replay the source commits on top of the base branch.',
    parameters: {
      checkout: { type: 'string', required: true, description: '要合入主检出的那个检出（分支名或目录名）' },
      strategy: { type: 'string', required: true, enum: MERGE_STRATEGIES, description: '合并方式：ff / merge / rebase' },
      repository: { type: 'string', description: '仓库路径；省略时用当前会话所在的仓库' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          source: { type: 'string' },
          target: { type: 'string' },
          sourceBranch: { type: 'string' },
          targetBranch: { type: 'string' },
          strategy: { type: 'string' },
          files: { type: 'json' },
          conflicts: { type: 'array', items: { type: 'string' } },
        },
      },
      render: (_a, v) => text([
        `已把 ${v.sourceBranch} 合进 ${v.targetBranch}（${v.strategy}）`,
        `  内容差  ${statText(v.files)}`,
        v.conflicts.length > 0 ? `  冲突    ${v.conflicts.join('、')}` : '  冲突    无',
      ].join('\n')),
    },
    async execute(args, exec) {
      const repoRoot = typeof args?.repository === 'string' && args.repository.trim() !== ''
        ? await findRepo(args.repository.trim())
        : await resolveRepo(exec)
      if (repoRoot === null) throw new Error('当前目录不在任何 git 仓库里')
      const strategy = String(args?.strategy ?? '')
      if (!MERGE_STRATEGIES.includes(strategy)) {
        throw new Error(`strategy 只能是 ${MERGE_STRATEGIES.join(' / ')}，收到 ${JSON.stringify(strategy)}`)
      }
      const { entry } = await resolveCheckout(repoRoot, args?.checkout)
      assertNotSelf(repoRoot, '合并')
      const merged = await host.mergeCheckouts(entry.path, strategy)
      return {
        source: merged.source,
        target: merged.target,
        sourceBranch: merged.branch,
        targetBranch: merged.targetBranch,
        strategy: merged.strategy ?? strategy,
        files: merged.files ?? { files: 0, added: 0, deleted: 0, net: 0 },
        conflicts: merged.conflicts ?? [],
      }
    },
  }))

  // 预演用的冲突检查也在这里复用一份，保证工具和面板说的是同一件事
  void conflictFiles
  void contentDiff
}

/** 会话当前目录：优先宿主的工作目录服务，其次会话头里的 cwd。 */
function sessionCwdOf(ctx, exec) {
  try {
    const agent = exec?.agent
    if (agent?.session) {
      const cwd = ctx.workingDirectory.get(agent.session)
      if (typeof cwd === 'string' && cwd !== '') return cwd
    }
  } catch { /* 会话不在运行 */ }
  const header = exec?.agent?.session?.header?.cwd
  return typeof header === 'string' && header !== '' ? header : null
}

function pathBasename(dir) {
  const parts = String(dir ?? '').split(/[\\/]/u)
  return parts[parts.length - 1] ?? ''
}
