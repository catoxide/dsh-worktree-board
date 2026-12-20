/**
 * dsh-worktree-board — 浏览器半。
 *
 * 右侧栏「工作树」页面：上半是 SVG 提交图（圆点 + 泳道连线，悬停看分支细节），
 * 下半是检出行（进入 / 新建）。数据与副作用都在本包的主机半（§ index.js）。
 */
window.__ModuleLoader__.load({
  id: 'dsh-worktree-board',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useMemo, useState } = React

    const KIND = 'worktree-board'
    const TAB_ID = 'dsh-worktree-board'
    const NS = 'worktreeBoard'
    const BUILD = 'v32'
    const API_BASE = '/dsh-worktree/api'
    const GATE_HEADER = 'x-dsh-worktree-board'

    // 图的几何：一行 26px，一条泳道 14px
    const ROW_H = 26
    const LANE_W = 14
    const CX0 = 11
    const R = 4.5
    // 泳道配色：主题的 brand 色是「前景强调色」，当填充会在深色主题下糊成一片，
    // 所以这里用一组两套主题下都够对比的中间调。
    const LANE_COLORS = ['#4f8ff7', '#2fb344', '#e0913a', '#a06ff0', '#e05252', '#38b2ac', '#c9a227']
    const laneColor = (lane) => LANE_COLORS[((lane % LANE_COLORS.length) + LANE_COLORS.length) % LANE_COLORS.length]
    const laneX = (lane) => CX0 + lane * LANE_W

    // ─────────────────────────────────────────────────────── 数据面

    async function call(url, options) {
      let response
      try {
        response = await fetch(url, options)
      } catch (error) {
        throw new Error(`无法连接工作树面板后端：${error?.message ?? error}`)
      }
      let body = null
      try { body = await response.json() } catch { /* 落到下面的兜底 */ }
      if (!response.ok) throw new Error(body?.error?.message ?? `请求失败（HTTP ${response.status}）`)
      if (!body || body.ok !== true) throw new Error(body?.error?.message ?? '请求失败')
      return body.data
    }

    const fetchState = (sessionId) => call(
      `${API_BASE}/state?${new URLSearchParams({ session: sessionId || '' }).toString()}`,
      { headers: { [GATE_HEADER]: '1' }, cache: 'no-store' },
    )

    const postAction = (payload) => call(`${API_BASE}/action`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [GATE_HEADER]: '1' },
      body: JSON.stringify(payload),
      cache: 'no-store',
    })

    const fetchPending = () => call(`${API_BASE}/pending`, { headers: { [GATE_HEADER]: '1' }, cache: 'no-store' })

    // ─────────────────────────────────────────────────────── 文案

    const zh = {
      tab: '工作树',
      guideTitle: '工作树与分支',
      guideDesc: '提交图上直接点分支，把当前会话切进去',
      refresh: '刷新',
      current: '当前',
      enter: '进入',
      entering: '切换中…',
      base: '基线',
      ahead: '领先',
      behind: '落后',
      dirty: '未提交',
      clean: '干净',
      untracked: '未跟踪',
      notCounted: '个未统计行数',
      loading: '正在扫描仓库…',
      graphTitle: '提交图',
      graphCode: '代码',
      graphDesign: 'design',
      mergeDesign: 'design 改动',
      designUpdate: '更新',
      designRemove: '删除',
      commitDesign: '提交 design 到库',
      syncBranch: '跟上主线',
      undoDesign: '撤销最近一次',
      undoingDesign: '撤销中…',
      undoDesignTip: '把设计库退回上一条提交；各检出里的 design/ 不会被改动',
      syncingBranch: '跟进中…',
      syncBranchTip: '把主线的新提交合进这个检出的分支（先预演冲突）',
      committingDesign: '提交中…',
      checkoutsTitle: '检出',
      designTitle: '设计库（内层仓库）',
      designName: '设计库',
      designSync: '同步',
      designSyncing: '同步中…',
      designSyncTip: '把主检出的 design/ 和 AGENTS.md 快照进内层库；有变化才提交',
      designPending: '未同步',
      designEmpty: '还没有提交',
      designNoStore: '未建（建一次检出就会生成）',
      designSynced: '与库一致',
      designMissing: '未铺 design/',
      sharedTitle: '共享目录',
      pathLabel: '路径',
      headLabel: 'HEAD',
      instanceLabel: '实例',
      jarLabel: '产物',
      kindMc: 'Minecraft',
      kindGeneric: '通用',
      logLabel: '日志',
      detailTip: '展开这个检出的详细信息',
      seedDesign: '补铺 design/',
      seedDesigning: '补铺中…',
      seedDesignTip: '把这个检出的 design/ 从主检出补一份（含共享目录联接）',
      noGraph: '（没有可画的提交）',
      staleBackend: '后端没返回提交图（客户端/后端版本不一致），点「刷新」或重启 DSH 后再试',
      createTitle: '新建检出',
      createPlaceholder: '新检出名，可以写中文，例如 背包重构',
      create: '新建并进入',
      creating: '创建中…',
      noRepo: '当前目录不在 git 仓库里。把插件的 repository 配成主检出路径即可。',
      files: '文件',
      refs: '分支',
      checkout: '检出',
      noRefs: '没有分支标签',
      sameContent: '内容相同（同一份内容的多次提交）',
      converge: '几条泳道在这里汇合',
      runsTitle: '运行',
      noOutput: '（还没有输出）',
      alreadyHere: '已经在这个检出里了 —— 切到同一目录不会产生会话事件，也不会有提示词',
      discard: '丢弃',
      discarding: '丢弃中…',
      discardTitle: '丢弃检出',
      discardUnique: '会丢掉的提交',
      discardDirty: '未提交文件',
      discardWarn: '会删除检出目录并删掉这条分支；没推送的提交和未提交的改动都会一起没有。',
      merge: '合并',
      merging: '合并中…',
      mergeTip: '把这条分支整块合并进主线',
      mergeStrategy: '合并方式',
      mergeFf: '快进',
      mergeFfTip: '目标直接指到源，不产生合并提交（目标必须是源的祖先）',
      mergeMerge: '合并提交',
      mergeMergeTip: '生成一个合并提交，历史里看得见这次合并',
      mergeRebase: '变基',
      mergeRebaseTip: '把源的提交重放到目标上再快进，历史变直；源分支会被改写',
      mergeWhySameContent: '两边内容已经一样',
      mergeWhyNotAncestor: '目标不是源的祖先，快进不了',
      mergeWhyConflicts: '有代码冲突',
      mergeWhyDesignConflict: 'design 有冲突文件',
      mergeWhyDirtySource: '源检出有未提交改动，变基不了',
      mergeTitle: '合并确认',
      mergeFromAgent: '由 Agent 发起',
      mergeSource: '源分支',
      mergeTarget: '目标',
      mergeCommits: '提交',
      mergeFiles: '文件',
      mergeConflicts: '冲突',
      mergeDrift: '忽略文件（merge 带不回来）',
      mergeUntracked: '主检出还有 {n} 个未跟踪文件：合并不碰它们，只有在会被覆盖时 git 才会拒绝。',
      mergeNone: '无',
      mergeConfirm: '确认合并',
      mergeCancel: '取消',
      launch: '打开',
      launching: '启动中…',
      stop: '停止',
      stopping: '停止中…',
      building: '构建中',
      running: '运行中',
      launchFailed: '构建失败',
      exited: '已退出',
      launchTip: '打开这个检出的 MC 客户端（run/<实例>/）',
      launched: '已启动',
      createFrom: '从哪检出',
      createCustom: '其他提交…',
      createSha: '提交 sha 或 ref',
      createPickHint: '点提交图里的某一行、或检出行的分支，就能把它当作新检出的起点',
    }
    const en = {
      tab: 'Worktrees',
      guideTitle: 'Worktrees & branches',
      guideDesc: 'Click a branch on the commit graph to move this session into it',
      refresh: 'Refresh',
      current: 'current',
      enter: 'Enter',
      entering: 'Switching…',
      base: 'base',
      ahead: 'ahead',
      behind: 'behind',
      dirty: 'uncommitted',
      clean: 'clean',
      untracked: 'untracked',
      notCounted: 'not line-counted',
      loading: 'Scanning the repository…',
      graphTitle: 'Commit graph',
      graphCode: 'Code',
      graphDesign: 'design',
      mergeDesign: 'design changes',
      designUpdate: 'update',
      designRemove: 'delete',
      commitDesign: 'Commit design to store',
      syncBranch: 'Catch up main',
      undoDesign: 'Undo last',
      undoingDesign: 'Undoing…',
      undoDesignTip: 'Roll the design store back one commit; design/ inside checkouts is untouched',
      syncingBranch: 'Catching up…',
      syncBranchTip: 'Merge the mainline commits into this branch (conflicts are previewed first)',
      committingDesign: 'Committing…',
      checkoutsTitle: 'Checkouts',
      designTitle: 'Design store (inner repo)',
      designName: 'Design store',
      designSync: 'Sync',
      designSyncing: 'Syncing…',
      designSyncTip: 'Snapshot design/ and AGENTS.md from the primary checkout; commits only when something changed',
      designPending: 'unsynced',
      designEmpty: 'no commits yet',
      designNoStore: 'not created yet (appears after the first checkout)',
      designSynced: 'in sync with store',
      designMissing: 'no design/ seeded',
      sharedTitle: 'Shared dirs',
      pathLabel: 'Path',
      headLabel: 'HEAD',
      instanceLabel: 'Instances',
      jarLabel: 'Artifact',
      kindMc: 'Minecraft',
      kindGeneric: 'Generic',
      logLabel: 'Log',
      detailTip: 'Show details for this checkout',
      seedDesign: 'Seed design/',
      seedDesigning: 'Seeding…',
      seedDesignTip: 'Copy design/ from the primary checkout and link shared dirs',
      noGraph: '(no commits to draw)',
      staleBackend: 'The backend returned no commit graph (client and backend versions differ); press Refresh or restart DSH.',
      createTitle: 'New checkout',
      createPlaceholder: 'checkout name, e.g. agent-a',
      create: 'Create and enter',
      creating: 'Creating…',
      noRepo: 'The current directory is not inside a git repository. Set the plugin repository option to the primary checkout.',
      files: 'files',
      refs: 'branches',
      checkout: 'checkout',
      noRefs: 'no branch labels',
      sameContent: 'same content (several commits, one result)',
      converge: 'lanes converge here',
      runsTitle: 'Runs',
      noOutput: '(no output yet)',
      alreadyHere: 'Already in this checkout — switching to the same directory writes no session event and sends no notice.',
      discard: 'Discard',
      discarding: 'Discarding…',
      discardTitle: 'Discard checkout',
      discardUnique: 'Commits lost',
      discardDirty: 'Uncommitted files',
      discardWarn: 'Removes the checkout directory and deletes its branch; unpushed commits and uncommitted changes go with it.',
      merge: 'Merge',
      merging: 'Merging…',
      mergeTip: 'Merge this whole branch into the primary checkout',
      mergeStrategy: 'Strategy',
      mergeFf: 'Fast-forward',
      mergeFfTip: 'Move the target straight to the source; no merge commit (target must be an ancestor of the source)',
      mergeMerge: 'Merge commit',
      mergeMergeTip: 'Create a merge commit; the merge stays visible in history',
      mergeRebase: 'Rebase',
      mergeRebaseTip: 'Replay the source commits on top of the target, then fast-forward; history straightens but the source branch is rewritten',
      mergeWhySameContent: 'both sides have identical content',
      mergeWhyNotAncestor: 'target is not an ancestor of the source',
      mergeWhyConflicts: 'code conflicts',
      mergeWhyDesignConflict: 'design files conflict',
      mergeWhyDirtySource: 'source checkout has uncommitted changes',
      mergeTitle: 'Confirm merge',
      mergeFromAgent: 'Requested by the agent',
      mergeSource: 'Source',
      mergeTarget: 'Target',
      mergeCommits: 'Commits',
      mergeFiles: 'Files',
      mergeConflicts: 'Conflicts',
      mergeDrift: 'Ignored files (merge cannot carry them)',
      mergeUntracked: 'The main checkout has {n} untracked files: merge leaves them alone and only refuses if it would overwrite one.',
      mergeNone: 'none',
      mergeConfirm: 'Merge',
      mergeCancel: 'Cancel',
      launch: 'Open',
      launching: 'Starting…',
      stop: 'Stop',
      stopping: 'Stopping…',
      building: 'building',
      running: 'running',
      launchFailed: 'build failed',
      exited: 'exited',
      launchTip: 'Open the Minecraft client of this checkout (run/<instance>/)',
      launched: 'started',
      createFrom: 'Create from',
      createCustom: 'Other commit…',
      createSha: 'Commit sha or ref',
      createPickHint: 'Click a row in the graph or a branch in the checkout list to use it as the new checkout’s base',
    }
    const fallback = (key) => zh[key] ?? key

    // ─────────────────────────────────────────────────────── 样式

    const CSS = `
.wtb-root { position:relative; display:flex; flex-direction:column; height:100%; min-height:0; color:var(--dsw-alias-label-primary); font-size:13px; line-height:1.5; }
.wtb-head { display:flex; align-items:flex-start; gap:8px; padding:10px 12px 8px; border-bottom:1px solid var(--dsw-alias-border-l1); }
.wtb-head-main { flex:1; min-width:0; }
.wtb-title { font-size:13px; font-weight:600; display:flex; align-items:center; gap:6px; }
.wtb-pill { font-size:11px; font-weight:500; padding:0 6px; border-radius:999px; background:var(--dsw-alias-bg-layer-2); color:var(--dsw-alias-label-secondary); }
.wtb-ver { font-size:10px; font-weight:500; padding:0 4px; border-radius:4px; border:1px solid var(--dsw-alias-border-l1); color:var(--dsw-alias-label-secondary); }
.wtb-sub { margin-top:2px; font-size:11px; color:var(--dsw-alias-label-secondary); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.wtb-btn { font:inherit; font-size:12px; padding:3px 9px; border-radius:6px; border:1px solid var(--dsw-alias-border-l2); background:var(--dsw-alias-bg-layer-1); color:var(--dsw-alias-label-primary); cursor:pointer; }
.wtb-btn:hover:not(:disabled) { background:var(--dsw-alias-bg-layer-2); }
.wtb-btn:disabled { opacity:.5; cursor:default; }
.wtb-btn-icon { padding:3px 7px; line-height:1; font-size:11px; }
.wtb-btn-danger { color:var(--dsw-alias-state-error-primary); border-color:var(--dsw-alias-border-l2); padding:3px 7px; line-height:1; }
.wtb-btn-danger:hover:not(:disabled) { border-color:var(--dsw-alias-state-error-primary); }
.wtb-btn-open { flex:none; display:inline-flex; align-items:center; gap:4px; }
.wtb-icon { font-size:9px; line-height:1; }
.wtb-badge { width:9px; height:9px; flex:none; padding:0; border:none; border-radius:2px; background:var(--dsw-alias-label-primary); cursor:pointer; }
.wtb-badge-dirty { background:var(--dsw-alias-state-warn-primary); }
.wtb-mask { position:absolute; inset:0; background:rgba(0,0,0,.42); display:flex; align-items:center; justify-content:center; padding:12px; z-index:60; }
.wtb-modal { width:100%; max-width:340px; max-height:82%; overflow:auto; background:var(--dsw-alias-bg-layer-1); border:1px solid var(--dsw-alias-border-l2); border-radius:10px; box-shadow:0 10px 28px rgba(0,0,0,.35); display:flex; flex-direction:column; }
.wtb-modal-head { display:flex; align-items:center; gap:8px; padding:10px 12px 8px; border-bottom:1px solid var(--dsw-alias-border-l1); }
.wtb-modal-body { padding:8px 12px; display:flex; flex-direction:column; gap:5px; }
.wtb-modal-row { display:flex; gap:8px; font-size:11.5px; align-items:baseline; }
.wtb-modal-k { flex:none; width:96px; color:var(--dsw-alias-label-secondary); }
.wtb-modal-v { flex:1; min-width:0; word-break:break-word; }
.wtb-strategy-row { align-items:flex-start; margin-top:3px; }
.wtb-strategy-opts { flex:1; display:flex; flex-wrap:wrap; gap:6px; }
.wtb-strategy-opts .wtb-btn { font-size:11px; padding:3px 8px; }
.wtb-modal-foot { display:flex; justify-content:flex-end; gap:8px; padding:8px 12px 10px; border-top:1px solid var(--dsw-alias-border-l1); }
.wtb-btn-primary { border-color:transparent; background:var(--dsw-alias-label-primary); color:var(--dsw-alias-bg-base); font-weight:600; }
.wtb-btn-primary:hover:not(:disabled) { background:var(--dsw-alias-label-primary); opacity:.88; }
.wtb-body { flex:1; min-height:0; overflow:auto; padding:8px 10px 12px; display:flex; flex-direction:column; gap:10px; }
.wtb-current { font-size:11px; color:var(--dsw-alias-label-secondary); display:flex; gap:6px; align-items:baseline; padding:0 2px; }
.wtb-current code { font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace; font-size:11px; color:var(--dsw-alias-label-primary); word-break:break-all; }
.wtb-section { display:flex; align-items:center; gap:6px; font-size:11px; font-weight:600; color:var(--dsw-alias-label-secondary); padding:2px 2px 0; }
.wtb-section::after { content:""; flex:1; height:1px; background:var(--dsw-alias-border-l1); }
.wtb-graph { border:1px solid var(--dsw-alias-border-l1); border-radius:8px; background:var(--dsw-alias-bg-layer-1); padding:4px 6px; overflow-x:auto; }
.wtb-line { display:flex; align-items:center; gap:7px; height:${ROW_H}px; width:max-content; min-width:100%; }
.wtb-line:hover { background:var(--dsw-alias-bg-layer-2); border-radius:6px; }
.wtb-svg { flex:none; overflow:visible; }
.wtb-sha { font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace; font-size:11px; font-weight:600; flex:none; }
.wtb-fold { font-size:10px; font-weight:600; padding:0 4px; border-radius:4px; background:var(--dsw-alias-bg-layer-2); color:var(--dsw-alias-label-secondary); flex:none; cursor:default; }
.wtb-subj { font-size:11.5px; color:var(--dsw-alias-label-primary); white-space:nowrap; flex:none; }
.wtb-ref { font-size:10.5px; padding:0 5px; border-radius:4px; background:var(--dsw-alias-bg-layer-2); color:var(--dsw-alias-label-secondary); border:1px solid transparent; flex:none; font:inherit; }
.wtb-ref-btn { cursor:pointer; color:var(--dsw-alias-label-primary); border-color:var(--dsw-alias-border-l2); background:var(--dsw-alias-bg-base); font-size:10.5px; }
.wtb-ref-btn:hover { border-color:var(--dsw-alias-label-primary); }
.wtb-mark { font-size:10.5px; color:var(--dsw-alias-label-secondary); flex:none; white-space:nowrap; }
.wtb-mark-btn { font:inherit; background:none; border:1px solid transparent; border-radius:5px; padding:0 5px; cursor:pointer; }
.wtb-mark-btn:hover { border-color:var(--dsw-alias-border-l2); background:var(--dsw-alias-bg-layer-2); }
.wtb-mark-hit { color:var(--dsw-alias-label-primary); font-weight:600; }
.wtb-dirty { color:var(--dsw-alias-state-warn-primary); font-weight:600; }
.wtb-ok { color:var(--dsw-alias-label-secondary); }
.wtb-runs { display:flex; flex-direction:column; gap:6px; }
.wtb-runs-footer { border-top:1px solid var(--dsw-alias-border-l1); padding:8px 12px 10px; display:flex; flex-direction:column; gap:6px; max-height:42%; overflow:auto; flex:none; }
.wtb-run { border:1px solid var(--dsw-alias-border-l1); border-radius:8px; background:var(--dsw-alias-bg-layer-1); padding:6px 8px; display:flex; flex-direction:column; gap:4px; }
.wtb-run-head { display:flex; align-items:center; gap:6px; cursor:pointer; }
.wtb-run-dot { width:7px; height:7px; border-radius:50%; background:var(--dsw-alias-label-secondary); flex:none; }
.wtb-run[data-status="building"] .wtb-run-dot { background:var(--dsw-alias-state-warn-primary); }
.wtb-run[data-status="game"] .wtb-run-dot { background:var(--dsw-alias-state-success-primary); }
.wtb-run[data-status="failed"] .wtb-run-dot { background:var(--dsw-alias-state-error-primary); }
.wtb-run-name { flex:none; max-width:12ch; }
.wtb-run-status { font-size:11px; color:var(--dsw-alias-label-secondary); }
.wtb-run-caret { margin-left:auto; font-size:10px; color:var(--dsw-alias-label-secondary); }
.wtb-run-actions { display:flex; gap:6px; }
.wtb-run-error { font-size:11px; color:var(--dsw-alias-state-error-primary); word-break:break-word; }
.wtb-console { margin:0; max-height:170px; overflow:auto; font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace; font-size:10.5px; line-height:1.5; white-space:pre-wrap; word-break:break-word; color:var(--dsw-alias-label-secondary); background:var(--dsw-alias-bg-base); border-radius:6px; padding:6px; }
.wtb-item { display:flex; flex-direction:column; }
.wtb-detail { display:flex; flex-direction:column; gap:2px; padding:4px 12px 8px 14px; border-left:2px solid var(--dsw-alias-border-l1); margin:0 12px 4px 10px; max-height:240px; overflow:auto; }
.wtb-detail-row { display:flex; gap:8px; font-size:11px; line-height:1.5; }
.wtb-detail-k { flex:0 0 76px; color:var(--dsw-alias-label-secondary); }
.wtb-detail-v { flex:1; min-width:0; word-break:break-all; font-family:var(--dsw-alias-font-mono, monospace); color:var(--dsw-alias-label-primary); }.wtb-tabs { display:flex; gap:4px; margin-left:auto; }
.wtb-tab { font-size:10.5px; padding:1px 7px; border-radius:6px; border:1px solid var(--dsw-alias-border-l1); background:transparent; color:var(--dsw-alias-label-secondary); cursor:pointer; }
.wtb-tab-on { color:var(--dsw-alias-label-primary); border-color:var(--dsw-alias-label-primary); font-weight:600; }
.wtb-graph-design { display:flex; flex-direction:column; gap:3px; padding:6px 8px; }
.wtb-dnode { display:flex; gap:6px; align-items:baseline; font-size:11px; position:relative; padding-left:10px; }
.wtb-ddot { position:absolute; left:0; top:5px; width:5px; height:5px; border-radius:50%; background:var(--dsw-alias-label-primary); }
.wtb-dsha { font-family:ui-monospace,monospace; color:var(--dsw-alias-label-secondary); }
.wtb-dwhen { color:var(--dsw-alias-label-secondary); white-space:nowrap; }
.wtb-dsubject { flex:1; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }.wtb-rows { display:flex; flex-direction:column; gap:4px; }
.wtb-row { display:flex; align-items:center; gap:8px; padding:5px 8px; border-radius:6px; border:1px solid var(--dsw-alias-border-l1); background:var(--dsw-alias-bg-layer-1); }
.wtb-row[data-current="true"] { border-color:var(--dsw-alias-label-primary); }
.wtb-row-text { flex:1; min-width:0; display:flex; flex-direction:column; gap:1px; }
.wtb-row-line { display:flex; align-items:baseline; gap:6px; overflow:hidden; }
.wtb-name { font-weight:600; font-size:12px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; flex:none; max-width:13ch; }
.wtb-branch { font-size:11px; color:var(--dsw-alias-label-secondary); background:var(--dsw-alias-bg-layer-2); border-radius:4px; padding:0 5px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; flex:none; max-width:14ch; }
.wtb-stat { font-size:11px; color:var(--dsw-alias-label-secondary); white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
.wtb-stat b { font-weight:600; color:var(--dsw-alias-label-primary); }
.wtb-add { color:var(--dsw-alias-state-success-primary); }
.wtb-del { color:var(--dsw-alias-state-error-primary); }
.wtb-empty { font-size:12px; color:var(--dsw-alias-label-secondary); padding:6px 2px; }
.wtb-msg { font-size:12px; padding:6px 8px; border-radius:6px; white-space:pre-line; }
.wtb-msg-error { color:var(--dsw-alias-state-error-primary); background:var(--dsw-alias-bg-overlay); border:1px solid var(--dsw-alias-state-error-primary); }
.wtb-msg-ok { color:var(--dsw-alias-state-success-primary); background:var(--dsw-alias-bg-overlay); border:1px solid var(--dsw-alias-border-l1); }
.wtb-create { border-top:1px solid var(--dsw-alias-border-l1); padding:8px 12px 10px; display:flex; flex-direction:column; gap:6px; }
.wtb-create-title { font-size:11.5px; color:var(--dsw-alias-label-secondary); }
.wtb-create-row { display:flex; gap:6px; align-items:center; }
.wtb-create-note { font-size:10.5px; color:var(--dsw-alias-label-secondary); }
.wtb-pick { flex:1; min-width:0; font-size:11.5px; color:var(--dsw-alias-label-secondary); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.wtb-pick b { color:var(--dsw-alias-label-primary); font-weight:600; }
.wtb-line[data-selected="true"], .wtb-row[data-selected="true"] { background:var(--dsw-alias-bg-layer-2); box-shadow:0 0 0 1px var(--dsw-alias-border-l2) inset; }
.wtb-input { flex:1; min-width:0; font:inherit; font-size:12px; padding:4px 8px; border-radius:6px; border:1px solid var(--dsw-alias-border-l2); background:var(--dsw-alias-bg-base); color:var(--dsw-alias-label-primary); }
.wtb-input:focus { outline:none; border-color:var(--dsw-alias-label-primary); }
.wtb-chip { display:inline-flex; align-items:center; gap:5px; font-size:12px; font-weight:500; }
`

    // ─────────────────────────────────────────────────────── 小组件

    function delta(added, deleted) {
      return h('span', null,
        h('span', { className: 'wtb-add' }, `+${added}`),
        ' ',
        h('span', { className: 'wtb-del' }, `−${deleted}`))
    }

    /** 内容量的简写：文件数 + 增删行。领先/落后现在按内容算，不再按提交条数。 */
    function contentStat(stat, t) {
      const files = stat?.files ?? 0
      if (files === 0) return '—'
      return h('span', null,
        `${files} ${t('files')} `,
        delta(stat.added ?? 0, stat.deleted ?? 0))
    }

    /** contentStat 的纯文本版（tooltip 里用）。 */
    function contentStatText(stat, t) {
      const files = stat?.files ?? 0
      if (files === 0) return '—'
      return `${files} ${t('files')} +${stat.added ?? 0} −${stat.deleted ?? 0}`
    }

    function tooltipFor(node, checkout, t) {
      const lines = [`${node.sha}  ${node.subject}`]
      if (node.refs.length > 0) lines.push(`${t('refs')}: ${node.refs.join(', ')}`)
      else lines.push(t('noRefs'))
      const members = node.members ?? []
      if (members.length > 1) {
        lines.push(`${t('sameContent')} ×${members.length}:`)
        for (const member of members) lines.push(`  ${member.sha}  ${member.subject}`)
      }
      if (node.merge) lines.push(t('converge'))
      if (checkout) {
        const dirty = checkout.dirty.files > 0 || checkout.dirty.untracked > 0
        lines.push(`${t('checkout')}: ${checkout.name} (${checkout.branch})`)
        lines.push(`${t('ahead')} ${contentStatText(checkout.ahead, t)} · ${t('behind')} ${contentStatText(checkout.behind, t)}${dirty ? ' · ' + t('dirty') : ''}`)
        lines.push(checkout.path)
      }
      return lines.join('\n')
    }

    /** 一行提交：左边 SVG 泳道图（圆点 / 竖线 / 合流曲线），右边 sha + 标题 + 分支标签。 */
    function GraphRow(props) {
      const { node, laneCount, guideLanes, t, bySha, byBranch, onEnter, onSelect, selected } = props
      const checkout = node.sha ? bySha.get(node.sha) : undefined
      const dirty = checkout && (checkout.dirty.files > 0 || checkout.dirty.untracked > 0)
      const color = laneColor(node.lane)
      const width = CX0 * 2 + Math.max(0, laneCount - 1) * LANE_W
      const cy = ROW_H / 2

      const shapes = []
      // 泳道轨道：每条用到的泳道在整张图上都留一条极淡的竖线，
      // 眼睛才能一路跟下去 —— 断断续续的线看着像几条互不相干的线。
      for (const lane of guideLanes ?? []) {
        if (lane === node.lane) continue
        shapes.push(h('line', {
          key: `guide${lane}`,
          x1: laneX(lane), y1: 0, x2: laneX(lane), y2: ROW_H,
          stroke: 'var(--dsw-alias-border-l1)', strokeWidth: 1,
        }))
      }
      const incoming = node.incoming ?? []
      // 贯穿本行的其它泳道（并进来的那几条改成在本行收线）
      for (const lane of node.used) {
        if (lane === node.lane) continue
        if (incoming.includes(lane)) continue
        shapes.push(h('line', {
          key: `v${lane}`,
          x1: laneX(lane), y1: 0, x2: laneX(lane), y2: ROW_H,
          stroke: laneColor(lane), strokeWidth: 1.5, opacity: 0.55,
        }))
      }
      // 并入本行的泳道：从上方弯进圆点（git 的 |/）
      for (const lane of incoming) {
        shapes.push(h('path', {
          key: `in${lane}`,
          d: `M ${laneX(lane)} 0 C ${laneX(lane)} ${cy * 0.7}, ${laneX(node.lane)} ${cy * 0.3}, ${laneX(node.lane)} ${cy}`,
          fill: 'none', stroke: laneColor(lane), strokeWidth: 1.5, opacity: 0.8,
        }))
      }
      // 本泳道：圆点上方 / 下方
      if (node.above) {
        shapes.push(h('line', { key: 'vn-top', x1: laneX(node.lane), y1: 0, x2: laneX(node.lane), y2: cy, stroke: color, strokeWidth: 1.5, opacity: 0.75 }))
      }
      if (node.below) {
        shapes.push(h('line', { key: 'vn-bottom', x1: laneX(node.lane), y1: cy, x2: laneX(node.lane), y2: ROW_H, stroke: color, strokeWidth: 1.5, opacity: 0.75 }))
      }
      // 走向每个父提交：同泳道就是竖线，换泳道画一条曲线
      for (const edge of node.edges ?? []) {
        if (edge.lane === node.lane) continue
        shapes.push(h('path', {
          key: `e${edge.lane}`,
          d: `M ${laneX(node.lane)} ${cy} C ${laneX(node.lane)} ${ROW_H * 0.72}, ${laneX(edge.lane)} ${ROW_H * 0.34}, ${laneX(edge.lane)} ${ROW_H}`,
          fill: 'none', stroke: laneColor(edge.lane), strokeWidth: 1.5, opacity: 0.8,
        }))
      }
      // 内容点：几条泳道在这里汇合画成空心圈，普通行实心
      shapes.push(h('circle', {
        key: 'node',
        cx: laneX(node.lane), cy, r: R,
        fill: node.merge ? 'var(--dsw-alias-bg-layer-1)' : color,
        stroke: node.merge ? color : 'var(--dsw-alias-bg-layer-1)',
        strokeWidth: node.merge ? 2 : 1.5,
      }, h('title', null, tooltipFor(node, checkout, t))))

      return h('div', {
        className: 'wtb-line',
        'data-selected': selected ? 'true' : 'false',
        title: `${node.sha} ${node.subject}`,
        onClick: () => onSelect(node.sha),
      },
        h('svg', { className: 'wtb-svg', width, height: ROW_H, viewBox: `0 0 ${width} ${ROW_H}` }, shapes),
        h('span', { className: 'wtb-sha', style: { color } }, node.sha),
        (node.members ?? []).length > 1
          ? h('span', {
            className: 'wtb-fold',
            title: tooltipFor(node, checkout, t),
          }, `×${node.members.length}`)
          : null,
        h('span', { className: 'wtb-subj', title: node.subject }, node.subject),
        (node.refs ?? []).map((ref) => {
          const owner = byBranch.get(ref)
          if (!owner) return h('span', { key: ref, className: 'wtb-ref' }, ref)
          return h('button', {
            key: ref,
            type: 'button',
            className: 'wtb-ref wtb-ref-btn',
            title: `${t('enter')} ${owner.name}`,
            onClick: (event) => { event.stopPropagation(); onEnter(owner.path) },
          }, ref)
        }),
        checkout
          ? h('button', {
            type: 'button',
            className: 'wtb-badge' + (dirty ? ' wtb-badge-dirty' : ''),
            title: `${checkout.name}（${checkout.branch}）${dirty ? ' · 有未提交改动' : ''} — 点一下切过去`,
            onClick: (event) => { event.stopPropagation(); onEnter(checkout.path) },
          })
          : null)
    }

    function CheckoutRow(props) {
      const { item, t, busy, launch, kind, onEnter, onMerge, onLaunch, onStop, onDiscard, onSeedCheckout, onCommitDesign, onSyncBranch, onSelect, selected } = props
      const running = Boolean(launch) && (launch.status === 'building' || launch.status === 'game')
      // 「打开客户端」只有 MC 工程有：通用形态的仓库没有可启动的东西，藏起来比留个坏按钮强
      const canLaunch = kind === 'mc'
      const disabled = busy !== '' || item.current
      const detail = []
      // 「已提交」和「领先」是同一个数（都按真实内容算），行里只留一份，
      // 另一份放到展开的详情里，免得两个数字并排看着像两回事。
      if (item.dirty.files > 0) {
        detail.push(h('span', { key: 'd', className: 'wtb-dirty' }, `${t('dirty')} ${item.dirty.files} ${t('files')} `, delta(item.dirty.added, item.dirty.deleted)))
      }
      if (item.dirty.untracked > 0) {
        // 未跟踪也要给出行数：只报「有 N 个文件」看不出到底写了多少
        const lines = item.dirty.newAdded > 0 ? ` +${item.dirty.newAdded}` : ''
        const skipped = item.dirty.newSkipped > 0 ? `（${item.dirty.newSkipped} ${t('notCounted')}）` : ''
        detail.push(h('span', { key: 'u', className: 'wtb-dirty' },
          `${t('untracked')} ${item.dirty.untracked} ${t('files')}${lines}${skipped}`))
      }
      if (launch) {
        const label = launch.status === 'building' ? t('building')
          : launch.status === 'game' ? t('running')
            : launch.status === 'failed' ? t('launchFailed')
              : t('exited')
        detail.push(h('span', {
          key: 'l',
          className: launch.status === 'failed' ? 'wtb-dirty' : 'wtb-ok',
          title: launch.message || launch.logFile || '',
        }, label))
      }
      const [open, setOpen] = useState(false)
      const rows = []
      rows.push([t('pathLabel'), item.path])
      rows.push([t('headLabel'), `${item.headFull ?? ''} ${item.when ?? ''} ${item.subject ?? ''}`.trim()])
      // 行里已经写着领先/落后（都按真实内容算），详情里补的是工作树本身的状态。
      // 「已提交」和「领先」是同一个数，换个标签再写一遍只会让人以为两回事。
      rows.push([t('dirty'), contentStatText(item.dirty, t)])
      if (item.dirty.untracked > 0) {
        rows.push([t('untracked'), `${item.dirty.untracked} ${t('files')}${item.dirty.newAdded > 0 ? ` +${item.dirty.newAdded}` : ''}`])
      }
      if (item.design) {
        rows.push([t('designName'), item.design.present
          ? `${item.design.files} ${t('files')} · ${item.design.pending > 0 ? `${t('designPending')} ${item.design.pending}` : t('designSynced')}`
          : t('designMissing')])
      }
      if (!item.primary && Array.isArray(item.shared) && item.shared.length > 0) {
        rows.push([t('sharedTitle'), item.shared.map((entry) => `${entry.name}${entry.linked ? ' ✓' : ' ✗'}`).join('、')])
      }
      if (item.instances?.note) rows.push([t('instanceLabel'), item.instances.note])
      if (item.jar) rows.push([t('jarLabel'), item.jar.latest ?? ''])
      if (launch?.logFile) rows.push([t('logLabel'), launch.logFile])
      return h('div', { className: 'wtb-item' },
        h('div', {
          className: 'wtb-row',
          'data-current': item.current ? 'true' : 'false',
          'data-selected': selected ? 'true' : 'false',
          title: item.branch && item.branch !== '(detached)' ? `点一下用 ${item.branch} 作为新检出起点` : '',
          onClick: () => { if (item.branch && item.branch !== '(detached)') onSelect(item.branch) },
        },
          !canLaunch
            ? null
            : running
              ? h('button', {
                type: 'button',
                className: 'wtb-btn wtb-btn-open',
                title: `停止客户端（pid ${launch.pid}）`,
                disabled: busy !== '',
                onClick: (event) => { event.stopPropagation(); onStop(item.path) },
              }, busy === 'stop:' + item.path ? t('stopping') : t('stop'))
              : h('button', {
                type: 'button',
                className: 'wtb-btn wtb-btn-open',
                title: t('launchTip'),
                disabled: busy !== '',
                onClick: (event) => { event.stopPropagation(); onLaunch(item.path) },
              }, busy === 'launch:' + item.path ? t('launching') : h('span', null, h('span', { className: 'wtb-icon' }, '▶'), ' ', t('launch'))),
          h('div', { className: 'wtb-row-text' },
            h('div', { className: 'wtb-row-line' },
              h('span', { className: 'wtb-name', title: item.path }, item.name),
              h('span', { className: 'wtb-branch', title: item.branch }, item.branch),
              h('span', { className: 'wtb-stat' },
                `${t('ahead')} `, contentStat(item.ahead, t),
                ` · ${t('behind')} `, contentStat(item.behind, t))),
            detail.length > 0
              ? h('div', { className: 'wtb-row-line wtb-stat' }, detail)
              : h('div', { className: 'wtb-row-line wtb-stat wtb-ok' }, t('clean'))),
          // 没什么可合的时候不摆这个按钮：摆一个永远点不动的按钮只会让人以为坏了
          item.primary || (item.ahead?.files ?? 0) === 0
            ? null
            : h('button', {
              type: 'button',
              className: 'wtb-btn',
              title: t('mergeTip'),
              disabled: busy !== '',
              onClick: (event) => { event.stopPropagation(); onMerge(item.path) },
            }, busy === 'merge:' + item.path ? t('merging') : t('merge')),
          h('button', {
            type: 'button',
            className: 'wtb-btn' + (item.current ? '' : ' wtb-btn-primary'),
            disabled,
            onClick: (event) => { event.stopPropagation(); onEnter(item.path) },
          }, item.current ? t('current') : (busy === item.path ? t('entering') : t('enter'))),
          item.primary
            ? null
            : h('button', {
              type: 'button',
              className: 'wtb-btn wtb-btn-danger',
              title: t('discardWarn'),
              disabled: busy !== '',
              onClick: (event) => { event.stopPropagation(); onDiscard(item.path) },
            }, '✕'),
          h('button', {
            type: 'button',
            className: 'wtb-btn wtb-btn-icon',
            title: t('detailTip'),
            onClick: (event) => { event.stopPropagation(); setOpen((value) => !value) },
          }, open ? '▾' : '▸')),
        open
          ? h('div', { className: 'wtb-detail' }, rows.map(([key, value], index) => h('div', {
            key: `${index}`,
            className: 'wtb-detail-row',
          },
            h('span', { className: 'wtb-detail-k' }, key),
            h('span', { className: 'wtb-detail-v', title: String(value) }, String(value)))),
          item.design && !item.design.present && !item.primary
            ? h('button', {
              key: 'seed',
              type: 'button',
              className: 'wtb-btn',
              disabled: busy !== '',
              title: t('seedDesignTip'),
              onClick: (event) => { event.stopPropagation(); onSeedCheckout(item.path) },
            }, busy === 'seed:' + item.path ? t('seedDesigning') : t('seedDesign'))
            : null,
          item.design && item.design.present && item.design.pending > 0
            ? h('button', {
              key: 'commit-design',
              type: 'button',
              className: 'wtb-btn',
              disabled: busy !== '',
              onClick: (event) => { event.stopPropagation(); onCommitDesign(item.path) },
            }, busy === 'design:' + item.path ? t('committingDesign') : t('commitDesign'))
            : null,
          !item.primary && (item.behind?.files ?? 0) > 0
            ? h('button', {
              key: 'sync-branch',
              type: 'button',
              className: 'wtb-btn',
              disabled: busy !== '',
              title: t('syncBranchTip'),
              onClick: (event) => { event.stopPropagation(); onSyncBranch(item.path) },
            }, busy === 'sync:' + item.path ? t('syncingBranch') : `${t('syncBranch')}（${item.behind.files}）`)
            : null)
          : null)
    }

    /** 合并确认弹窗：手工点、Agent 发起，走的都是这一个。 */
    function MergeModal(props) {
      const { modal, t, busy, onConfirm, onCancel } = props
      const preview = modal.preview
      const files = preview.files ?? { files: 0, added: 0, deleted: 0 }
      // 老预演没有 strategies 字段时按能算出来的退：ff 看祖先，rebase 看源检出是否干净
      const strategies = preview.strategies ?? {
        ff: { available: preview.canFastForward === true, code: null, reason: null },
        merge: { available: true, code: null, reason: null },
        rebase: { available: preview.canRebase === true, code: null, reason: null },
      }
      const ORDER = ['ff', 'merge', 'rebase']
      const LABEL = { ff: 'mergeFf', merge: 'mergeMerge', rebase: 'mergeRebase' }
      const TIP = { ff: 'mergeFfTip', merge: 'mergeMergeTip', rebase: 'mergeRebaseTip' }
      const WHY = {
        sameContent: 'mergeWhySameContent',
        notAncestor: 'mergeWhyNotAncestor',
        conflicts: 'mergeWhyConflicts',
        designConflict: 'mergeWhyDesignConflict',
        dirtySource: 'mergeWhyDirtySource',
      }
      const firstAvailable = ORDER.find((key) => strategies[key]?.available) ?? 'merge'
      const [strategy, setStrategy] = useState(firstAvailable)
      const chosen = strategies[strategy] ?? { available: false, code: null, reason: null }
      const allBlocked = ORDER.every((key) => !strategies[key]?.available)
      const whyOf = (info) => (info?.code ? t(WHY[info.code] ?? '') : null) ?? info?.reason ?? null
      const rows = [
        [t('mergeSource'), preview.sourceBranch],
        [t('mergeTarget'), preview.targetBranch],
        [t('mergeFiles'), `${files.files} ${t('files')}  +${files.added} −${files.deleted}`],
        [t('mergeConflicts'), (preview.conflicts ?? []).length > 0 ? preview.conflicts.join('、') : t('mergeNone')],
        [t('mergeDrift'), (preview.ignoredDrift ?? []).length > 0 ? preview.ignoredDrift.slice(0, 8).join('、') : t('mergeNone')],
        [t('mergeDesign'), preview.design
          ? `${t('designUpdate')} ${preview.design.update} · ${t('designRemove')} ${preview.design.remove} · ${t('mergeConflicts')} ${(preview.design.conflict ?? []).length}`
          : t('mergeNone')],
      ]
      return h('div', { className: 'wtb-mask' },
        h('div', { className: 'wtb-modal', role: 'dialog', 'aria-modal': 'true' },
          h('div', { className: 'wtb-modal-head' },
            h('span', { className: 'wtb-name', style: { maxWidth: 'none' } }, t('mergeTitle')),
            modal.id ? h('span', { className: 'wtb-pill' }, t('mergeFromAgent')) : null),
          h('div', { className: 'wtb-modal-body' },
            rows.map(([key, value], index) => h('div', { key: index, className: 'wtb-modal-row' },
              h('span', { className: 'wtb-modal-k' }, key),
              h('span', { className: 'wtb-modal-v' }, value))),
            h('div', { className: 'wtb-modal-row wtb-strategy-row' },
              h('span', { className: 'wtb-modal-k' }, t('mergeStrategy')),
              h('div', { className: 'wtb-strategy-opts' },
                ORDER.map((key) => {
                  const info = strategies[key] ?? {}
                  const why = whyOf(info)
                  return h('button', {
                    key,
                    type: 'button',
                    className: 'wtb-btn' + (strategy === key ? ' wtb-btn-primary' : ''),
                    disabled: info.available !== true,
                    title: why ?? t(TIP[key]),
                    onClick: () => setStrategy(key),
                  }, t(LABEL[key]))
                }))),
            allBlocked && preview.blocked
              ? h('div', { className: 'wtb-msg wtb-msg-error' }, preview.blocked)
              : null,
            !chosen.available && whyOf(chosen)
              ? h('div', { className: 'wtb-msg wtb-msg-error' }, whyOf(chosen))
              : null,
            !preview.blocked && preview.targetUntracked > 0
              ? h('div', { className: 'wtb-msg' }, t('mergeUntracked').replace('{n}', String(preview.targetUntracked)))
              : null,
            !preview.blocked && preview.dirtyNote
              ? h('div', { className: 'wtb-msg' }, preview.dirtyNote)
              : null),
          h('div', { className: 'wtb-modal-foot' },
            h('button', { type: 'button', className: 'wtb-btn', onClick: onCancel, disabled: busy === 'merge' }, t('mergeCancel')),
            h('button', {
              type: 'button',
              className: 'wtb-btn wtb-btn-primary',
              onClick: () => onConfirm(strategy),
              disabled: busy === 'merge' || chosen.available !== true,
            }, busy === 'merge' ? t('merging') : t('mergeConfirm')))))
    }

    /** 一栏「运行」：像 IDE 的运行窗口，列出当前启动、状态、耗时和控制台尾巴。 */
    function RunRow(props) {
      const { entryKey, launch, name, t, expanded, onToggle, onStop, busy } = props
      const statusLabel = launch.status === 'building' ? t('building')
        : launch.status === 'game' ? t('running')
          : launch.status === 'failed' ? t('launchFailed')
            : t('exited')
      const seconds = launch.elapsedMs ? Math.round(launch.elapsedMs / 1000) : null
      const elapsed = seconds === null ? ''
        : seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m${String(seconds % 60).padStart(2, '0')}s`
      const lines = launch.status === 'game' && (launch.gameTail ?? []).length > 0 ? launch.gameTail : (launch.tail ?? [])
      const active = launch.status === 'building' || launch.status === 'game'
      return h('div', { className: 'wtb-run', 'data-status': launch.status },
        h('div', {
          className: 'wtb-run-head',
          onClick: () => onToggle(expanded ? null : entryKey),
        },
        h('span', { className: 'wtb-run-dot' }),
        h('span', { className: 'wtb-name wtb-run-name', title: launch.logFile }, name),
        h('span', { className: 'wtb-run-status' }, statusLabel),
        elapsed ? h('span', { className: 'wtb-stat' }, elapsed) : null,
        h('span', { className: 'wtb-stat' }, `pid ${launch.pid}`),
        h('span', { className: 'wtb-run-caret' }, expanded ? '▾' : '▸')),
        active
          ? h('div', { className: 'wtb-run-actions' },
            h('button', {
              type: 'button', className: 'wtb-btn', disabled: busy !== '',
              onClick: (event) => { event.stopPropagation(); onStop(entryKey) },
            }, t('stop')))
          : null,
        launch.status === 'failed' && launch.message
          ? h('div', { className: 'wtb-run-error' }, launch.message)
          : null,
        expanded
          ? h('pre', { className: 'wtb-console' }, lines.length > 0 ? lines.join('\n') : t('noOutput'))
          : null)
    }

    /** 丢弃确认：删目录 + 删分支，先把要丢的说清楚。 */
    function DiscardModal(props) {
      const { preview, t, busy, onConfirm, onCancel } = props
      const rows = [
        ['分支', preview.branch],
        ['路径', preview.path],
        [t('discardUnique'), String(preview.commits)],
        [t('discardDirty'), String(preview.dirty)],
      ]
      return h('div', { className: 'wtb-mask' },
        h('div', { className: 'wtb-modal', role: 'dialog', 'aria-modal': 'true' },
          h('div', { className: 'wtb-modal-head' }, h('span', { className: 'wtb-name', style: { maxWidth: 'none' } }, t('discardTitle'))),
          h('div', { className: 'wtb-modal-body' },
            rows.map(([key, value], index) => h('div', { key: index, className: 'wtb-modal-row' },
              h('span', { className: 'wtb-modal-k' }, key),
              h('span', { className: 'wtb-modal-v' }, value))),
            h('div', { className: 'wtb-msg wtb-msg-error' }, t('discardWarn'))),
          h('div', { className: 'wtb-modal-foot' },
            h('button', { type: 'button', className: 'wtb-btn', onClick: onCancel, disabled: busy === 'discard' }, t('mergeCancel')),
            h('button', {
              type: 'button',
              className: 'wtb-btn wtb-btn-primary',
              onClick: onConfirm,
              disabled: busy === 'discard',
            }, busy === 'discard' ? t('discarding') : t('discard')))))
    }

    // ─────────────────────────────────────────────────────── 页面

    function Board(props) {
      const sessionId = props.sessionId
      const [state, setState] = useState(null)
      const [error, setError] = useState(null)
      const [notice, setNotice] = useState(null)
      const [busy, setBusy] = useState('')
      const [graphTab, setGraphTab] = useState('code')
      const [name, setName] = useState('')
      const [base, setBase] = useState(null)
      const [modal, setModal] = useState(null)
      const [discardModal, setDiscardModal] = useState(null)
      const [openRun, setOpenRun] = useState(null)
      const t = typeof props.t === 'function' ? props.t : fallback

      const reload = useCallback(async (quiet) => {
        if (!quiet) setError(null)
        try {
          const next = await fetchState(sessionId)
          setState(next)
          return next
        } catch (failure) {
          setError(String(failure?.message ?? failure))
          return null
        }
      }, [sessionId])

      useEffect(() => { void reload(false) }, [reload])

      const onEnter = useCallback(async (target) => {
        if (!target) return
        const item = (state?.checkouts ?? []).find((entry) => entry.path === target)
        if (item?.current) {
          // 宿主的 workingDirectory.set 对同一目录直接 return，不写事件、不发通知，
          // 所以这里必须自己给一句反馈，否则点了像没反应。
          setNotice(t('alreadyHere'))
          setError(null)
          return
        }
        setBusy(target)
        setNotice(null)
        setError(null)
        try {
          await postAction({ session: sessionId, op: 'enter', path: target })
          setNotice(`已切到 ${target}`)
          await reload(true)
        } catch (failure) {
          setError(String(failure?.message ?? failure))
        } finally {
          setBusy('')
        }
      }, [sessionId, reload, state, t])

      const onCreate = useCallback(async () => {
        const trimmed = name.trim()
        if (trimmed === '') return
        setBusy('__create__')
        setNotice(null)
        setError(null)
        try {
          const picked = base?.value ?? ''
          const result = await postAction({
            session: sessionId, op: 'create', name: trimmed, from: picked === '' ? undefined : picked,
          })
          setNotice(`已新建 ${result?.display ?? trimmed}${result?.branch ? `（${result.branch}）` : ''}，并切到 ${result?.path ?? ''}`)
          setName('')
          await reload(true)
        } catch (failure) {
          setError(String(failure?.message ?? failure))
        } finally {
          setBusy('')
        }
      }, [name, base, sessionId, reload])

      const onMerge = useCallback(async (target) => {
        if (!target) return
        setError(null)
        setNotice(null)
        try {
          const preview = await postAction({ session: sessionId, op: 'preview-merge', path: target })
          setModal({ preview, path: target })
        } catch (failure) {
          setError(String(failure?.message ?? failure))
        }
      }, [sessionId])

      const confirmMerge = useCallback(async (strategy) => {
        if (!modal) return
        setBusy('merge')
        setError(null)
        try {
          const result = modal.id
            ? await postAction({ session: sessionId, op: 'confirm-merge', id: modal.id, strategy })
            : await postAction({ session: sessionId, op: 'merge', path: modal.path, strategy })
          let text = `已把 ${result.branch} 整块合并进 ${result.targetBranch}（${result.commits} 个提交，${result.strategy ?? 'merge'}）`
          const drift = result.ignoredDrift ?? []
          if (drift.length > 0) {
            text += `\n另有 ${drift.length} 个被 ignore 的文件没跟着合并：${drift.slice(0, 6).join('、')}${drift.length > 6 ? ' …' : ''}`
          }
          setNotice(text)
          setModal(null)
          await reload(true)
        } catch (failure) {
          setError(String(failure?.message ?? failure))
        } finally {
          setBusy('')
        }
      }, [modal, sessionId, reload])

      const cancelMerge = useCallback(async () => {
        if (modal?.id) {
          try { await postAction({ session: sessionId, op: 'cancel-merge', id: modal.id }) } catch { /* 忽略 */ }
        }
        setModal(null)
      }, [modal, sessionId])

      const onLaunch = useCallback(async (target) => {
        if (!target) return
        setBusy('launch:' + target)
        setError(null)
        setNotice(null)
        let result
        try {
          result = await postAction({ session: sessionId, op: 'launch', path: target })
        } catch (failure) {
          setError(String(failure?.message ?? failure))
          setBusy('')
          return
        }
        // 关键：busy 到此为止。等构建是几十秒到几分钟的事，如果一直占着 busy，
        // 整块面板所有按钮都会灰着不动（之前就是这样，只能刷新才活过来）。
        setBusy('')
        setNotice(`已启动构建（pid ${result?.pid ?? '?'}），等它编译…`)
        const key = target.toLowerCase()
        // 后台盯着构建结果：只改提示文字，不占 busy
        void (async () => {
          for (let i = 0; i < 60; i += 1) {
            await new Promise((resolve) => setTimeout(resolve, 3000))
            let payload = null
            try { payload = await reload(true) } catch { /* 面板刷新失败就下一轮 */ }
            const status = payload?.launches?.[key]
            if (!status) return
            if (status.status === 'failed') {
              setNotice(null)
              setError(`启动失败：${status.message}\n日志：${status.logFile}`)
              return
            }
            if (status.status === 'game') {
              setNotice(`${result?.runConfigName ?? target} 客户端已起来（pid ${status.pid}）`)
              return
            }
            if (status.status === 'exited') {
              setNotice(null)
              setError(`客户端进程退出了（pid ${status.pid}），日志：${status.logFile}`)
              return
            }
          }
          setNotice('构建还在跑（超过 3 分钟），看下面「运行」栏的日志尾巴')
        })()
      }, [sessionId, reload])

      const onStop = useCallback(async (target) => {
        setBusy('stop:' + target)
        setError(null)
        try {
          await postAction({ session: sessionId, op: 'stop', path: target })
          setNotice('已停止')
          await reload(true)
        } catch (failure) {
          setError(String(failure?.message ?? failure))
        } finally {
          setBusy('')
        }
      }, [sessionId, reload])

      const onDiscard = useCallback(async (target) => {
        if (!target) return
        setError(null)
        setNotice(null)
        try {
          setDiscardModal(await postAction({ session: sessionId, op: 'discard-preview', path: target }))
        } catch (failure) {
          setError(String(failure?.message ?? failure))
        }
      }, [sessionId])

      const confirmDiscard = useCallback(async () => {
        if (!discardModal) return
        setBusy('discard')
        setError(null)
        try {
          const result = await postAction({ session: sessionId, op: 'discard', path: discardModal.path })
          // 半成功（目录没了、分支或残留目录还留着）也要收窗，并把残局说清楚
          const extra = []
          if (result?.killed) extra.push(`收掉 ${result.killed} 个占用进程`)
          if (result?.movedOut) extra.push('会话目录已切回主检出')
          if (result?.warning) extra.push(result.warning)
          // 慢就说出慢在哪一步：删几个 G 的检出时，人需要知道它是「在删」而不是「卡死了」
          const steps = Array.isArray(result?.steps) ? result.steps : []
          const total = steps.reduce((sum, item) => sum + (item?.ms ?? 0), 0)
          if (total >= 3000) {
            const slowest = steps.reduce((a, b) => ((b?.ms ?? 0) > (a?.ms ?? 0) ? b : a), steps[0])
            extra.push(`耗时 ${(total / 1000).toFixed(1)}s（最慢：${slowest.step} ${(slowest.ms / 1000).toFixed(1)}s）`)
          }
          const suffix = extra.length > 0 ? `｜${extra.join('；')}` : ''
          setNotice(`已丢弃 ${result?.branch ?? discardModal.path}${suffix}`)
          setDiscardModal(null)
          await reload(true)
        } catch (failure) {
          const message = String(failure?.message ?? failure)
          setError(message)
          // 目录已经没了还卡着弹窗只会让人重复点；关掉，状态刷一遍看残局
          if (message.includes('检出已移除') || message.includes('cannot change to')) {
            setDiscardModal(null)
            await reload(true).catch(() => {})
          }
        } finally {
          setBusy('')
        }
      }, [discardModal, sessionId, reload])

      const onSeedCheckout = useCallback(async (target) => {
        if (!target) return
        setBusy('seed:' + target)
        setError(null)
        setNotice(null)
        try {
          const result = await postAction({ session: sessionId, op: 'seed-checkout', path: target })
          setNotice(`已补铺 design（${result?.design ?? 0} 个文件）${result?.linked ? `，挂了 ${result.linked} 个共享目录` : ''}`)
          await reload(true)
        } catch (failure) {
          setError(String(failure?.message ?? failure))
        } finally {
          setBusy('')
        }
      }, [sessionId, reload])

      const onUndoDesign = useCallback(async () => {
        setBusy('undo-design')
        setError(null)
        setNotice(null)
        try {
          const result = await postAction({ session: sessionId, op: 'undo-design' })
          setNotice(`已撤销设计库提交 ${result?.undone}，现在 HEAD=${result?.head}（${result?.files} 个文件）；各检出里的 design/ 没动`)
          await reload(true)
        } catch (failure) {
          setError(String(failure?.message ?? failure))
        } finally {
          setBusy('')
        }
      }, [sessionId, reload])

      const onSyncBranch = useCallback(async (target) => {
        if (!target) return
        setBusy('sync:' + target)
        setError(null)
        setNotice(null)
        try {
          const result = await postAction({ session: sessionId, op: 'sync-branch', path: target })
          const design = result?.design
          const extra = design
            ? (design.conflict?.length > 0
              ? `；design 有 ${design.conflict.length} 个冲突没动`
              : `；design 跟上 ${design.applied ?? 0} 个文件`)
            : ''
          const behind = result?.behind
          const behindText = behind?.files > 0
            ? `${behind.files} ${t('files')} +${behind.added} −${behind.deleted}`
            : `${result?.behindCommits ?? 0} ${t('mergeCommits')}`
          setNotice(`已把 ${result?.upstream ?? 'main'} 合进 ${result?.branch ?? ''}（${behindText}）${extra}`)
          await reload(true)
        } catch (failure) {
          setError(String(failure?.message ?? failure))
        } finally {
          setBusy('')
        }
      }, [sessionId, reload, t])

      const onCommitDesign = useCallback(async (target) => {
        if (!target) return
        setBusy('design:' + target)
        setError(null)
        setNotice(null)
        try {
          const result = await postAction({ session: sessionId, op: 'commit-design', path: target })
          setNotice(result?.committed
            ? `design 已写进设计库（${result.files} 个文件）`
            : 'design 没有变化，无需提交')
          await reload(true)
        } catch (failure) {
          setError(String(failure?.message ?? failure))
        } finally {
          setBusy('')
        }
      }, [sessionId, reload])

      // 有构建/运行在跑时，面板自己跟着刷新（像 IDE 的运行窗口）
      // 注意：这里不能引用渲染期才声明的 const（会踩 TDZ 把整个面板搞崩），
      // 所以从 state 现算。
      useEffect(() => {
        const runs = Object.values(state?.launches ?? {})
        const active = runs.some((entry) => entry.status === 'building' || entry.status === 'game')
        if (!active) return undefined
        const timer = setInterval(() => { void reload(true) }, 3000)
        return () => clearInterval(timer)
      }, [state, reload])

      // Agent 发起的合并请求：轮询到这里，由面板弹窗兜住
      useEffect(() => {
        let alive = true
        const tick = async () => {
          try {
            const data = await fetchPending()
            const first = (data?.items ?? [])[0]
            if (alive && first) setModal((current) => current ?? { preview: first.preview, id: first.id })
          } catch { /* 面板关着或后端重启时静默 */ }
        }
        void tick()
        const timer = setInterval(tick, 2500)
        return () => { alive = false; clearInterval(timer) }
      }, [])

      const selectBase = useCallback((value) => {
        if (!value) return
        setBase((current) => (current?.value === value ? null : { value, label: value }))
      }, [])

      const checkouts = state?.checkouts ?? []
      const launches = state?.launches ?? {}
      const launchEntries = Object.entries(launches)
      const nameOfPath = (pathKey) => {
        const hit = checkouts.find((item) => String(item.path).toLowerCase() === pathKey)
        return hit?.name ?? pathKey.split(/[\\/]/u).pop()
      }
      const refs = state?.refs ?? []
      const nodes = state?.graph?.nodes ?? []
      const laneCount = Math.max(1, state?.graph?.laneCount ?? 1)
      // 全图用到的泳道序号：每条都在整张图上留一条淡轨道，方便一路跟下去
      const guideLanes = useMemo(() => {
        const used = new Set()
        for (const node of nodes) {
          for (const lane of node.used ?? []) used.add(lane)
          for (const edge of node.edges ?? []) used.add(edge.lane)
          for (const lane of node.incoming ?? []) used.add(lane)
        }
        return [...used].sort((a, b) => a - b)
      }, [nodes])
      const bySha = useMemo(() => {
        const map = new Map()
        for (const item of checkouts) if (item.head) map.set(item.head, item)
        // 一行可能折了好几个提交；检出落在其中任意一个上都算数，
        // 所以这一行代表的 sha（最老那个）也要指向同一个检出。
        for (const node of nodes) {
          const owner = (node.members ?? []).map((member) => map.get(member.sha)).find(Boolean)
          if (!owner) continue
          for (const member of node.members ?? []) {
            if (member.sha && !map.has(member.sha)) map.set(member.sha, owner)
          }
          if (node.sha && !map.has(node.sha)) map.set(node.sha, owner)
        }
        return map
      }, [checkouts, nodes])
      const byBranch = useMemo(() => {
        const map = new Map()
        for (const item of checkouts) if (item.branch) map.set(item.branch, item)
        return map
      }, [checkouts])
      const subtitle = state?.repo?.root
        ? `${state.repo.root} · ${t(state?.kind === 'mc' ? 'kindMc' : 'kindGeneric')} · ${t('base')} ${state.repo.base ?? '—'} @ ${state.repo.baseHead ?? '—'}`
        : ''

      return h('div', { className: 'wtb-root' },
        h('style', { dangerouslySetInnerHTML: { __html: CSS } }),
        h('div', { className: 'wtb-head' },
          h('div', { className: 'wtb-head-main' },
            h('div', { className: 'wtb-title' }, t('tab'), h('span', { className: 'wtb-pill' }, String(checkouts.length))),
            h('div', { className: 'wtb-sub', title: subtitle }, subtitle)),
          h('span', { className: 'wtb-ver', title: 'client build' }, BUILD),
          h('button', { type: 'button', className: 'wtb-btn', onClick: () => { void reload(false) }, disabled: busy !== '' }, t('refresh'))),
        h('div', { className: 'wtb-body' },
          error ? h('div', { className: 'wtb-msg wtb-msg-error' }, error) : null,
          notice ? h('div', { className: 'wtb-msg wtb-msg-ok' }, notice) : null,
          state?.session?.cwd ? h('div', { className: 'wtb-current' }, 'cwd', h('code', null, state.session.cwd)) : null,
          !state && !error ? h('div', { className: 'wtb-empty' }, t('loading')) : null,
          state && !state.repo?.root ? h('div', { className: 'wtb-empty' }, state.repo?.error ?? t('noRepo')) : null,
          state?.repo?.root
            ? h('div', { className: 'wtb-section' },
              h('span', null, t('graphTitle')),
              h('span', { className: 'wtb-tabs' },
                h('button', {
                  type: 'button',
                  className: 'wtb-tab' + (graphTab === 'code' ? ' wtb-tab-on' : ''),
                  onClick: () => setGraphTab('code'),
                }, t('graphCode')),
                h('button', {
                  type: 'button',
                  className: 'wtb-tab' + (graphTab === 'design' ? ' wtb-tab-on' : ''),
                  onClick: () => setGraphTab('design'),
                }, t('graphDesign'))),
              graphTab === 'design'
                ? h('button', {
                  type: 'button',
                  className: 'wtb-tab',
                  disabled: busy !== '',
                  title: t('undoDesignTip'),
                  onClick: () => { void onUndoDesign() },
                }, busy === 'undo-design' ? t('undoingDesign') : t('undoDesign'))
                : null)
            : null,
          state?.repo?.root && graphTab === 'code'
            ? h('div', { className: 'wtb-graph' },
              nodes.length === 0
                ? h('div', { className: 'wtb-empty' }, t(Array.isArray(state?.graph?.nodes) ? 'noGraph' : 'staleBackend'))
                : nodes.map((node, index) => h(GraphRow, {
                  key: `${node.sha}-${index}`,
                  node, laneCount, guideLanes, t, bySha, byBranch, onEnter,
                  onSelect: selectBase,
                  selected: base?.value === node.sha,
                })))
            : null,
          state?.repo?.root && graphTab === 'design'
            ? h('div', { className: 'wtb-graph wtb-graph-design' },
              (state?.design?.commits ?? []).length === 0
                ? h('div', { className: 'wtb-empty' }, t('designEmpty'))
                : (state?.design?.commits ?? []).map((commit, index) => h('div', {
                  key: `${commit.sha}-${index}`,
                  className: 'wtb-dnode',
                },
                  h('span', { className: 'wtb-ddot' }),
                  h('span', { className: 'wtb-dsha' }, commit.sha),
                  h('span', { className: 'wtb-dwhen' }, commit.when),
                  h('span', { className: 'wtb-dsubject', title: commit.subject }, commit.subject))))
            : null,
          state?.repo?.root && checkouts.length > 1
            ? h('div', { className: 'wtb-section' }, t('checkoutsTitle'))
            : null,
          state?.repo?.root && checkouts.length > 1
            ? h('div', { className: 'wtb-rows' }, checkouts.map((item) => h(CheckoutRow, {
              key: item.path, item, t, busy, onEnter, onMerge, onLaunch, onStop, onDiscard, onSeedCheckout, onCommitDesign, onSyncBranch,
              kind: state?.kind ?? 'generic',
              launch: launches[String(item.path).toLowerCase()] ?? null,
              onSelect: selectBase,
              selected: base?.value === item.branch,
            })))
            : null),
        h('div', { className: 'wtb-create' },
          h('div', { className: 'wtb-create-title' }, t('createTitle')),
          h('div', { className: 'wtb-create-row' },
            h('span', { className: 'wtb-pick', title: base?.value ?? '' },
              `${t('createFrom')} `,
              h('b', null, base?.label ?? (state?.repo?.base ?? 'main'))),
            base
              ? h('button', {
                type: 'button',
                className: 'wtb-btn wtb-btn-icon',
                title: '清除选择，回到基线',
                onClick: () => setBase(null),
              }, '×')
              : null),
          h('div', { className: 'wtb-create-note' }, t('createPickHint')),
          h('div', { className: 'wtb-create-row' },
            h('input', {
              className: 'wtb-input',
              type: 'text',
              value: name,
              placeholder: t('createPlaceholder'),
              spellCheck: false,
              disabled: busy !== '',
              onChange: (event) => setName(event.target.value),
              onKeyDown: (event) => { if (event.key === 'Enter') { void onCreate() } },
            }),
            h('button', {
              type: 'button',
              className: 'wtb-btn wtb-btn-primary',
              disabled: busy !== '' || name.trim() === '',
              onClick: () => { void onCreate() },
            }, busy === '__create__' ? t('creating') : t('create')))),
        launchEntries.length > 0
          ? h('div', { className: 'wtb-runs-footer' },
            h('div', { className: 'wtb-section' }, t('runsTitle')),
            h('div', { className: 'wtb-runs' }, launchEntries.map(([key, launch]) => h(RunRow, {
              key,
              entryKey: key,
              launch,
              name: nameOfPath(key),
              t,
              busy,
              expanded: openRun === key,
              onToggle: setOpenRun,
              onStop: (target) => { void onStop(target) },
            }))))
          : null,
        modal
          ? h(MergeModal, {
            modal, t, busy,
            onConfirm: (strategy) => { void confirmMerge(strategy) },
            onCancel: () => { void cancelMerge() },
          })
          : null,
        discardModal
          ? h(DiscardModal, {
            preview: discardModal, t, busy,
            onConfirm: () => { void confirmDiscard() },
            onCancel: () => setDiscardModal(null),
          })
          : null)
    }

    function TabTitle(props) {
      const t = typeof props?.t === 'function' ? props.t : fallback
      return h('span', { className: 'wtb-chip' }, t('tab'))
    }

    function GuideEntry(props) {
      const t = typeof props?.t === 'function' ? props.t : fallback
      return h('button', {
        type: 'button',
        className: 'wtb-btn',
        style: { display: 'flex', alignItems: 'center', gap: 8, width: '100%', padding: '8px 10px', textAlign: 'left' },
        onClick: () => {
          try { props.openTab?.() } catch (error) { console.error('[dsh-worktree-board] cannot open:', error) }
        },
      },
      h('span', { className: 'wtb-name', style: { maxWidth: 'none' } }, t('guideTitle')),
      h('span', { className: 'wtb-stat', style: { flex: 1 } }, t('guideDesc')))
    }

    // ─────────────────────────────────────────────────────── 注册

    return {
      inject: ['slots', 'locale', 'sidebarRightTabs', 'sidebarRight'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'worktree-board: locale')
        const t = ctx.locale.bind(NS)

        const openPanel = (sessionId) => {
          try {
            if (typeof ctx.sidebarRight.openTabIn === 'function') ctx.sidebarRight.openTabIn(sessionId, KIND)
            else ctx.sidebarRight.openTab(KIND)
          } catch (error) {
            console.error('[dsh-worktree-board] cannot open panel:', error)
          }
        }

        ctx.effect(() => ctx.sidebarRightTabs.register({
          id: TAB_ID,
          kind: KIND,
          priority: 'extension',
          title: () => t('tab'),
          guide: [{
            id: 'worktrees',
            order: 20,
            title: () => t('guideTitle'),
            description: () => t('guideDesc'),
          }],
        }), 'worktree-board: tab type')

        ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
          name: 'sidebar.right.pane.tab', key: TAB_ID, locale: NS,
        }, (props) => h(Board, { ...props, t }))), 'worktree-board: tab body')

        ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab.title', () => ctx.slots.register({
          name: 'sidebar.right.pane.tab.title', key: TAB_ID, locale: NS,
        }, (props) => h(TabTitle, { ...props, t }))), 'worktree-board: tab title')

        ctx.effect(() => ctx.slots.inject('sidebar.right.tab.guide.entry', () => ctx.slots.register({
          name: 'sidebar.right.tab.guide.entry', key: TAB_ID, locale: NS,
        }, (props) => h(GuideEntry, { ...props, t, openTab: () => openPanel(props?.sessionId) }))), 'worktree-board: guide entry')
      },
    }
  },
})
