import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'

import {
  ACCURACY_LIMIT_METERS,
  eligibleCandidates,
  isWithinLimit,
  parseAccuracy,
  parseCoordinate,
  planAction,
} from '../src/domain/location.ts'
import { createEntry, listEntries, runAction } from '../src/api/local-service.ts'
import { resetRows, saveRows } from '../src/data/local-store.ts'
import type { EntryRow } from '../src/data/types.ts'

const OBS = 'OBS-SOUTH-01'

function row(over: Partial<EntryRow> & Pick<EntryRow, 'id'>): EntryRow {
  return {
    status: '待确认',
    pending: true,
    abnormal: false,
    定位时刻: '2026-11-28T09:00:00.000Z',
    观察编号: OBS,
    经纬坐标: '30.12345, 121.45678',
    定位精度: '20 米',
    实测坐标: '',
    实测精度: '',
    采用编号: '',
    确认回执: '',
    登记编号: `LOCA-${String(over.id).padStart(4, '0')}`,
    负责人: '甲',
    生效版本: 'v1',
    附注: '',
    ...over,
  }
}

beforeEach(() => resetRows('location'))

test('精度门槛为 30 米：80 米读数不合格，25 米读数合格', () => {
  assert.equal(ACCURACY_LIMIT_METERS, 30)
  assert.equal(isWithinLimit(row({ id: 1, 定位精度: '25 米' })), true)
  assert.equal(isWithinLimit(row({ id: 2, 定位精度: '80 米' })), false)
  assert.equal(parseAccuracy('±80 米'), 80)
  assert.deepEqual(parseCoordinate('30.12345, 121.45678')?.lat, 30.12345)
})

test('合格候选按误差升序、持平时按定位时刻排序，撤回项被排除', () => {
  const rows = [
    row({ id: 1, 定位精度: '18 米', 定位时刻: '2026-11-28T09:12:00.000Z' }),
    row({ id: 2, 定位精度: '12 米', 定位时刻: '2026-11-28T09:20:00.000Z' }),
    row({ id: 3, 定位精度: '80 米', abnormal: true }),
    row({ id: 4, 定位精度: '10 米', status: '已撤回', abnormal: true }),
  ]
  const candidates = eligibleCandidates(rows, OBS)
  assert.deepEqual(candidates.map((r) => Number(r.id)), [2, 1])
})

test('确认位置采用最小误差读数，回执可核对实际坐标与误差', () => {
  const rows = [
    row({ id: 1, 定位精度: '18 米', 定位时刻: '2026-11-28T09:12:00.000Z' }),
    row({ id: 2, 定位精度: '12 米', 定位时刻: '2026-11-28T09:20:00.000Z' }),
    row({ id: 3, 定位精度: '80 米', abnormal: true }),
  ]
  saveRows('location', rows)
  const result = runAction('location', 1, '确认位置')
  assert.equal(result.ok, true)
  const stored = listEntries('location').items
  const adopted = stored.find((r) => Number(r.id) === 2)
  const untouched18 = stored.find((r) => Number(r.id) === 1)
  assert.equal(adopted.status, '已确认')
  assert.equal(adopted['采用编号'], OBS)
  assert.equal(adopted['实测精度'], '12 米')
  const receipt = JSON.parse(String(adopted['确认回执']))
  assert.equal(receipt.adoptedId, 2)
  assert.equal(receipt.accuracy, 12)
  assert.deepEqual(receipt.candidateIds, [2, 1])
  // 18 米候选仍在待受理，80 米留痕读数未参与
  assert.equal(untouched18.status, '待确认')
  assert.match(result.message, /采用读数 #2/)
})

test('没有实测坐标的读数无法确认，未定位观察不得代替真实坐标', () => {
  const rows = [
    row({ id: 1, 经纬坐标: '', 定位精度: '', abnormal: true, 附注: '定位失败留痕' }),
  ]
  saveRows('location', rows)
  const result = runAction('location', 1, '确认位置')
  assert.equal(result.ok, false)
  assert.match(result.message, /没有已保存的实测坐标/)
  assert.equal(listEntries('location').items[0].status, '待确认')
})

test('只存在超差读数时确认被拒绝，80 米读数只能留痕', () => {
  saveRows('location', [row({ id: 1, 定位精度: '80 米', abnormal: true })])
  const result = runAction('location', 1, '确认位置')
  assert.equal(result.ok, false)
  assert.match(result.message, /30 米/)
})

test('撤回实际采用的读数后可用其余合格候选重新确认，且不再接受已撤回项', () => {
  saveRows('location', [
    row({ id: 1, 定位精度: '12 米', 定位时刻: '2026-11-28T09:20:00.000Z' }),
    row({ id: 2, 定位精度: '18 米', 定位时刻: '2026-11-28T09:12:00.000Z' }),
  ])
  runAction('location', 1, '确认位置')
  const withdraw = runAction('location', 1, '撤回记录')
  assert.equal(withdraw.ok, true)
  const withdrawn = listEntries('location').items.find((r) => Number(r.id) === 1)
  assert.equal(withdrawn.status, '已撤回')
  assert.equal(withdrawn.abnormal, true)
  // 实测坐标保留可回查，但确认关系已解除
  assert.equal(withdrawn['经纬坐标'], '30.12345, 121.45678')
  assert.equal(withdrawn['采用编号'], '')
  assert.equal(withdrawn['确认回执'], '')

  const reconfirm = runAction('location', 2, '确认位置')
  assert.equal(reconfirm.ok, true)
  const adopted = listEntries('location').items.find((r) => Number(r.id) === 2)
  assert.equal(adopted.status, '已确认')
  assert.equal(adopted['实测精度'], '18 米')

  // 已撤回项不允许再次确认
  const again = runAction('location', 1, '确认位置')
  assert.equal(again.ok, false)
  const doubleWithdraw = runAction('location', 1, '撤回记录')
  assert.equal(doubleWithdraw.ok, false)
})

test('撤回未采用的待受理读数后，它退出候选池', () => {
  const rows = [
    row({ id: 1, 定位精度: '18 米' }),
    row({ id: 2, 定位精度: '12 米' }),
  ]
  saveRows('location', rows)
  const withdraw = runAction('location', 2, '撤回记录')
  assert.equal(withdraw.ok, true)
  const candidates = eligibleCandidates(listEntries('location').items, OBS)
  assert.deepEqual(candidates.map((r) => Number(r.id)), [1])
})

test('planAction 对未登记动作返回通用流转，未知动作交给服务层拦截', () => {
  const pending = row({ id: 1 })
  const outcome = planAction('提交确认', pending, [pending])
  assert.equal(outcome.ok, true)
  assert.equal(outcome.updated?.status, '待确认')
})

test('登记时仅要求定位时刻，无坐标的留痕记录可以正常登记', () => {
  const created = createEntry('location', {
    定位时刻: '2026-11-28T10:00:00.000Z',
    观察编号: OBS,
    经纬坐标: '',
    定位精度: '',
  } as Record<string, string>)
  assert.equal(created.ok, true)
})
