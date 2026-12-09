/**
 * 面板渲染的冒烟测试。
 *
 * client.js 是塞进 DSH 页面里跑的脚本，拿不到 React、也没有测试框架。
 * 这里用一套最小的假 React 把组件树跑一遍：注册进 slots 的渲染函数是唯一的入口，
 * 从那儿进去就能把整棵树渲染成文本，检查「该出现的出现了、不该出现的没出现」。
 *
 * 目的不是测样式，是测「渲染时不炸、层次对」—— 面板改版最容易坏在这两件事上。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const clientSource = fs.readFileSync(path.join(here, '..', 'client.js'), 'utf8')

// ─────────────────────────────────────────────────────── 最小 React

let hooks = null
let seed = []
let seedIndex = 0

function makeReact() {
  const h = (type, props, ...children) => ({
    type,
    props: { ...(props ?? {}), children: children.flat(Infinity) },
  })

  const useState = (init) => {
    const index = hooks.length
    if (hooks.length === index) {
      hooks.push(seedIndex < seed.length ? seed[seedIndex++] : init)
    }
    return [
      hooks[index],
      (next) => { hooks[index] = typeof next === 'function' ? next(hooks[index]) : next },
    ]
  }
  const useEffect = () => {}
  const useCallback = (fn) => fn
  const useMemo = (fn) => fn()

  return {
    react: { createElement: h, useState, useEffect, useCallback, useMemo },
  }
}

/** 走一遍组件树：函数组件就地渲染，visit 看到的是渲染后的节点。 */
function walkTree(node, visit) {
  if (node === null || node === undefined || typeof node === 'boolean') return
  if (typeof node === 'string' || typeof node === 'number') { visit(node); return }
  if (Array.isArray(node)) { node.forEach((item) => walkTree(item, visit)); return }
  if (typeof node.type === 'function') {
    const saved = hooks
    hooks = []
    let rendered
    try { rendered = node.type(node.props) } finally { hooks = saved }
    walkTree(rendered, visit)
    return
  }
  visit(node)
  walkTree(node.props?.children, visit)
}

/** 把组件树渲染成一行文本，顺带把所有字符串收集起来。 */
function renderText(node) {
  const parts = []
  seedIndex = 0
  walkTree(node, (current) => {
    if (typeof current === 'string') parts.push(current)
  })
  return parts.join(' ')
}

/** 找出树里所有 <button> 的文字，用来断言某个按钮在不在。 */
function buttonLabels(node) {
  const out = []
  seedIndex = 0
  walkTree(node, (current) => {
    if (current?.type !== 'button') return
    const saved = hooks
    hooks = []
    const inner = renderText(current.props?.children ?? null)
    hooks = saved
    out.push(inner.trim())
  })
  return out
}

// ─────────────────────────────────────────────────────── 装载插件

function loadPlugin() {
  let definition = null
  const sandbox = {
    window: { __ModuleLoader__: { load: (value) => { definition = value } } },
    console,
  }
  sandbox.globalThis = sandbox
  vm.createContext(sandbox)
  vm.runInContext(clientSource, sandbox)
  assert.ok(definition, 'client.js 应该向 __ModuleLoader__ 注册自己')
  return definition
}

/** 跑一遍 apply，拿到面板的渲染函数。 */
function mountPanel({ react, state }) {
  const definition = loadPlugin()
  const slots = new Map()
  const localeMap = {}

  const ctx = {
    effect: (fn) => { fn(); return () => {} },
    locale: {
      register: (_ns, map) => { Object.assign(localeMap, map) },
      bind: () => (key) => localeMap.zh?.[key] ?? key,
    },
    sidebarRightTabs: { register: () => {} },
    sidebarRight: { openTab: () => {}, openTabIn: () => {} },
    slots: {
      inject: (_name, fn) => fn(),
      register: (meta, render) => {
        slots.set(`${meta.name}::${meta.key}`, render)
        return () => {}
      },
    },
  }

  // Board 的 useState 顺序：state / error / notice / busy / graphTab / name / base / modal / discard / openRun
  seed = [state, null, null, '', 'code', '', null, null, null, null]
  seedIndex = 0
  definition.factory(() => react).apply(ctx)
  const render = slots.get('sidebar.right.pane.tab::dsh-worktree-board')
  assert.ok(render, '面板应该注册到 sidebar.right.pane.tab')
  return render({ sessionId: 'session-1' })
}

// ─────────────────────────────────────────────────────── 造数据

function checkout(overrides = {}) {
  return {
    name: '背包重构',
    path: 'D:/repo/_worktrees/wt-abc',
    primary: false,
    branch: 'agent/wt-abc',
    head: 'abc1234',
    headFull: 'abc1234567890',
    subject: '背包重构：第一步',
    when: '12-09 10:00',
    ahead: { files: 3, added: 120, deleted: 4, net: 116 },
    behind: { files: 0, added: 0, deleted: 0, net: 0 },
    committed: { files: 3, added: 120, deleted: 4, net: 116 },
    dirty: { files: 2, added: 30, deleted: 1, net: 29, untracked: 0, newAdded: 0, newSkipped: 0 },
    instances: null,
    artifact: null,
    design: { present: true, files: 12, pending: 0, storeFiles: 12, source: 'primary' },
    shared: [],
    current: false,
    ...overrides,
  }
}

function payload(overrides = {}) {
  return {
    session: { id: 'session-1', cwd: 'D:/repo', live: true },
    repo: { root: 'D:/repo', base: 'main', baseHead: 'main9999', primary: 'D:/repo' },
    kind: 'generic',
    checkouts: [
      checkout({ name: '主检出', path: 'D:/repo', primary: true, branch: 'main', head: 'main9999' }),
      checkout(),
    ],
    graph: { nodes: [], laneCount: 1 },
    refs: [],
    launches: {},
    scannedAt: '2026-12-09T00:00:00.000Z',
    ...overrides,
  }
}

// ─────────────────────────────────────────────────────── 用例

test('面板能渲染出来：检出名、分支、领先落后都在', () => {
  const { react } = makeReact()
  const tree = mountPanel({ react, state: payload() })
  const text = renderText(tree)
  assert.match(text, /背包重构/u)
  assert.match(text, /agent\/wt-abc/u)
  assert.match(text, /领先/u)
  assert.match(text, /3 文件/u)
})

test('没有东西可合的时候不摆「合并」按钮', () => {
  const { react } = makeReact()
  const tree = mountPanel({ react, state: payload() })
  const labels = buttonLabels(tree)
  assert.ok(labels.includes('合并'), '有内容要合时应该有合并按钮')

  const { react: react2 } = makeReact()
  const nothing = payload()
  nothing.checkouts[1] = checkout({ ahead: { files: 0, added: 0, deleted: 0, net: 0 } })
  const tree2 = mountPanel({ react: react2, state: nothing })
  assert.ok(!buttonLabels(tree2).includes('合并'), '没有内容可合时不该有合并按钮')
})

test('「已提交」不再和「领先」并排出现 —— 那是同一个数', () => {
  const { react } = makeReact()
  const tree = mountPanel({ react, state: payload() })
  const text = renderText(tree)
  assert.ok(!text.includes('已提交'), '已提交与领先是同一个数，不该并排出现')
})

test('通用形态不显示「打开」客户端的按钮', () => {
  const { react } = makeReact()
  const tree = mountPanel({ react, state: payload({ kind: 'generic' }) })
  assert.ok(!buttonLabels(tree).some((label) => label.includes('打开')), '通用形态不该有起客户端的按钮')

  const { react: react2 } = makeReact()
  const tree2 = mountPanel({ react: react2, state: payload({ kind: 'mc' }) })
  assert.ok(buttonLabels(tree2).some((label) => label.includes('打开')), 'MC 形态应该有起客户端的按钮')
})

test('标题上标出当前工程形态', () => {
  const { react } = makeReact()
  const text = renderText(mountPanel({ react, state: payload({ kind: 'mc' }) }))
  assert.match(text, /Minecraft/u)

  const { react: react2 } = makeReact()
  const text2 = renderText(mountPanel({ react: react2, state: payload({ kind: 'generic' }) }))
  assert.match(text2, /通用/u)
})

test('泳道轨道：每条用到的泳道都留一条淡线', () => {
  const { react } = makeReact()
  const state = payload({
    graph: {
      laneCount: 2,
      nodes: [{
        sha: 'abc1234',
        full: 'abc1234567890',
        subject: '背包重构：第一步',
        refs: [],
        parents: [],
        lane: 0,
        above: true,
        below: true,
        used: [0, 1],
        edges: [],
        incoming: [],
        merge: false,
        members: [{ sha: 'abc1234', subject: '背包重构：第一步' }],
      }],
    },
  })
  const tree = mountPanel({ react, state })
  let guides = 0
  seedIndex = 0
  walkTree(tree, (current) => {
    if (current?.type !== 'line') return
    if (String(current.props?.key ?? '').startsWith('guide')) guides += 1
  })
  assert.equal(guides, 1, '1 号泳道应该有一条淡轨道')
})

test('干净的工作树不再显示「已提交 — · 未提交 干净」这种占位行', () => {
  const { react } = makeReact()
  const state = payload()
  const clean = { files: 0, added: 0, deleted: 0, net: 0, untracked: 0, newAdded: 0, newSkipped: 0 }
  state.checkouts[0] = checkout({ name: '主检出', path: 'D:/repo', primary: true, branch: 'main', head: 'main9999', dirty: clean })
  state.checkouts[1] = checkout({ dirty: clean })
  const text = renderText(mountPanel({ react, state }))
  assert.ok(text.includes('干净'), '干净的工作树要写明是干净的')
  assert.ok(!text.includes('未提交'), '干净时不该再摆「未提交」占位')
  assert.ok(!text.includes('已提交'), '「已提交」和「领先」是同一个数，不该并排出现')
})
