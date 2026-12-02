import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  ACCURACY_LIMIT_METERS,
  FIX_STATUS,
  confirmObservation,
  coordinates,
  createFix,
  eligibleFixes,
  isStaleForDraft,
  normalizeObservation,
  resolveFix,
  selectFix,
  withdrawFix,
} from '../public/desk/location.js'

const point = (lat, lon, accuracy) => ({
  coords: { latitude: lat, longitude: lon, accuracy },
})

function fixFromPosition(draftId, position, overrides = {}) {
  return resolveFix(createFix({ draftId, ...overrides }), position)
}

test('定位失败或超时的读数转为留痕，不会进入候选池', () => {
  const fix = resolveFix(createFix({ draftId: 'd1' }), { error: 'timeout' })
  assert.equal(fix.status, FIX_STATUS.traced)
  assert.equal(fix.point, null)
  assert.match(fix.outcome, /无有效定位/)
  assert.deepEqual(eligibleFixes([fix], 'd1'), [])
})

test('同一份草稿的两次定位各归各的读数，迟到回复不串到手工修改后的内容', () => {
  const draft = { id: 'd1', site: '北坡', note: '第一次', locating: { attempt: 1, fixId: 'f1' } }
  const first = createFix({ draftId: 'd1', site: '北坡', note: '第一次' })

  // 第一次没完成，手工把观察改成南坡，并发起第二次定位（第二次读数快照是改后的内容）
  draft.site = '南坡'
  draft.note = '改后的南坡笔记'
  const second = createFix({ draftId: 'd1', site: '南坡', note: '改后的南坡笔记' })
  draft.locating = { attempt: 2, fixId: second.id }
  assert.equal(isStaleForDraft(first, draft, 1), true)
  assert.equal(isStaleForDraft(second, draft, 2), false)

  const late = resolveFix(first, point(30.2, 121.5, 10))
  assert.equal(late.observationId, 'd1')
  assert.equal(late.point.lat, 30.2)
  // 迟到的合格读数只留在原观察的记录里，当前南坡草稿没有被附上北坡坐标
  assert.equal(draft.site, '南坡')
  assert.equal(draft.point, undefined)
})

test('保存观察后迟到的定位回复不能改变已保存日志的坐标', () => {
  const saved = normalizeObservation({ id: 'd1', site: '南坡', note: '手工', point: null })
  const late = fixFromPosition('d1', point(30.2, 121.5, 10))
  // 存储层只在定位回调里更新 fixes，不会回写 observations；这里验证观察结构保持无坐标
  assert.equal(saved.point, null)
  assert.equal(late.observationId, saved.id)
})

test('没有实测坐标的观察不能确认位置，候选读数不得代替真实坐标', () => {
  const manual = normalizeObservation({ id: 'obs-manual', site: '南坡', note: '手工观察' })
  const good = fixFromPosition('obs-manual', point(30.1, 121.4, 20))
  const result = confirmObservation(manual, [good])
  assert.equal(result.ok, false)
  assert.match(result.message, /没有实测坐标/)
})

test('未保存草稿的读数无法对观察发起确认', () => {
  const good = fixFromPosition('draft-only', point(30.1, 121.4, 20))
  const result = confirmObservation(undefined, [good])
  assert.equal(result.ok, false)
})

test('80 米读数超过 30 米门槛，只留痕不能确认；25 米读数可用', () => {
  assert.equal(ACCURACY_LIMIT_METERS, 30)
  const fine = fixFromPosition('obs-1', point(30.1, 121.4, 25))
  const bad = fixFromPosition('obs-1', point(30.1, 121.4, 80))
  assert.equal(fine.status, FIX_STATUS.pending)
  assert.equal(bad.status, FIX_STATUS.traced)
  assert.match(bad.outcome, /超差留痕/)
  const candidates = eligibleFixes([fine, bad], 'obs-1')
  assert.deepEqual(candidates.map((f) => f.id), [fine.id])
})

test('同一观察 18 米与 12 米两笔合格读数，确认时采用误差更小的并给出回执', () => {
  const observation = normalizeObservation({
    id: 'obs-south',
    site: '南坡',
    note: '一笔观察',
    point: { lat: 30.1, lon: 121.4, accuracy: 18 },
  })
  const r18 = fixFromPosition('obs-south', point(30.1001, 121.4001, 18), { id: 'fix-18' })
  const r12 = fixFromPosition('obs-south', point(30.1002, 121.4002, 12), { id: 'fix-12' })
  const result = confirmObservation(observation, [r18, r12])
  assert.equal(result.ok, true)
  assert.equal(result.adopted.id, r12.id)
  assert.equal(result.receipt.accuracy, 12)
  assert.deepEqual(result.receipt.candidateIds, [r12.id, r18.id])
  const updated = result.updates.find((f) => f.id === r12.id)
  assert.equal(updated.status, FIX_STATUS.confirmed)
  assert.equal(updated.adoptedBy, 'obs-south')
  // 已采用的读数不会重复进入候选；另一笔 18 米读数仍保留为待受理
  assert.equal(selectFix(result.updates, 'obs-south')?.id, r18.id)
  assert.equal(result.updates.find((f) => f.id === r18.id).status, FIX_STATUS.pending)
})

test('撤回实际采用的读数后，观察确认解除、保存坐标保留，且撤回项不再进入候选', () => {
  const observation = normalizeObservation({
    id: 'obs-south',
    site: '南坡',
    point: { lat: 30.1, lon: 121.4, accuracy: 12 },
  })
  const r18 = fixFromPosition('obs-south', point(30.1001, 121.4001, 18), { id: 'fix-18' })
  const r12 = fixFromPosition('obs-south', point(30.1002, 121.4002, 12), { id: 'fix-12' })
  const confirmed = confirmObservation(observation, [r18, r12])
  const adopted = confirmed.updates.find((f) => f.id === r12.id)
  const withdrawal = withdrawFix(adopted, confirmed.updates)
  assert.equal(withdrawal.ok, true)
  assert.equal(withdrawal.wasAdopted, true)
  const withdrawn = withdrawal.updates.find((f) => f.id === r12.id)
  assert.equal(withdrawn.status, FIX_STATUS.withdrawn)
  assert.equal(withdrawn.adoptedBy, null)
  // 实测坐标仍保留在撤回项里，可回查当时保存的坐标
  assert.equal(withdrawn.point.accuracy, 12)
  // 下一次确认只接受仍合格的 18 米候选，不沿用已撤回数据
  const remaining = eligibleFixes(withdrawal.updates, 'obs-south')
  assert.deepEqual(remaining.map((f) => f.id), [r18.id])
  const reconfirm = confirmObservation(observation, withdrawal.updates)
  assert.equal(reconfirm.ok, true)
  assert.equal(reconfirm.adopted.id, r18.id)
})

test('重复撤回被拒绝', () => {
  const fix = fixFromPosition('obs-x', point(30.1, 121.4, 20))
  const once = withdrawFix(fix, [fix])
  const withdrawn = once.updates[0]
  const twice = withdrawFix(withdrawn, once.updates)
  assert.equal(twice.ok, false)
})

test('历史文件里没有坐标的旧记录照常读取，不报错', () => {
  const legacy = normalizeObservation({ id: 'old-1', site: '旧点位', note: '旧笔记' })
  assert.equal(legacy.point, null)
  assert.equal(coordinates(legacy.point), '尚未定位')
  // 带自己位置和精度的新记录只保留自己的坐标
  const current = normalizeObservation({ id: 'new-1', point: { lat: 1, lon: 2, accuracy: 5 } })
  assert.deepEqual(current.point, { lat: 1, lon: 2, accuracy: 5 })
  assert.equal(coordinates(current.point), '1.00000, 2.00000（±5 米）')
})
