/**
 * 宿主路由准入的行为。
 *
 * 面板的三个 HTTP 路由都先过 connection.requestRejection（Host/Origin 栅栏 +
 * 浏览器登录态），这里钉住准入辅助函数的三种形态：
 *   - 组合里没有 connection 服务 → 返回 undefined，落回回环门禁（老组合的原有模型）；
 *   - connection 在但还没有 requestRejection（旧宿主）→ 同样落回回环门禁；
 *   - 两者都在 → 原样透传裁决结果（401/403 拒绝，undefined 放行）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { admissionRejection } from '../index.js'

/** 假宿主：只提供 ctx.get，返回指定的服务表。 */
function makeCtx(services) {
  return {
    get(name) {
      return Object.hasOwn(services, name) ? services[name] : undefined
    },
  }
}

test('没有 connection 服务时落回回环门禁', () => {
  const ctx = makeCtx({})
  assert.equal(admissionRejection(ctx, { headers: {} }), undefined)
})

test('旧宿主：connection 在但还没有 requestRejection', () => {
  const ctx = makeCtx({ connection: { admit() {} } })
  assert.equal(admissionRejection(ctx, { headers: {} }), undefined)
})

test('准入拒绝时原样透传状态码', () => {
  const request = { headers: { host: 'evil.example' } }
  let seen = null
  const ctx = makeCtx({
    connection: {
      requestRejection(req) {
        seen = req
        return 403
      },
    },
  })
  assert.equal(admissionRejection(ctx, request), 403)
  assert.equal(seen, request, '裁决必须拿到原始请求头')
})

test('401 也原样透传', () => {
  const ctx = makeCtx({ connection: { requestRejection: () => 401 } })
  assert.equal(admissionRejection(ctx, { headers: {} }), 401)
})

test('放行时返回 undefined', () => {
  const ctx = makeCtx({ connection: { requestRejection: () => undefined } })
  assert.equal(admissionRejection(ctx, { headers: {} }), undefined)
})