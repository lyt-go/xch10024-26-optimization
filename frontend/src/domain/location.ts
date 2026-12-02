import type { EntryRow } from '@/data/types'

export const MODULE = 'location'
export const ENTITY = '定位记录'
export const NAME = '定位记录'
export const OPERATION_TERM = '确认位置'

// 本次工作的定位精度门槛：实测误差不超过 30 米的读数才能参与确认。
export const ACCURACY_LIMIT_METERS = 30

// 定位读数状态：待受理候选、已被确认采用、已撤回（永久退出候选池）、草稿与留痕。
export const FIX_STATUSES = ['草稿', '待确认', '已确认', '已撤回'] as const
export const STATUS_PENDING = '待确认'
export const STATUS_CONFIRMED = '已确认'
export const STATUS_WITHDRAWN = '已撤回'
export const STATUS_DRAFT = '草稿'

export const FIELDS = [
  '定位时刻',
  '观察编号',
  '经纬坐标',
  '定位精度',
  '实测坐标',
  '实测精度',
  '采用编号',
  '确认回执',
  '登记编号',
  '负责人',
  '生效版本',
  '附注',
]
// 经纬坐标允许为空：定位失败、没有实测坐标的读数仍需登记留痕，但不能参与确认。
export const REQUIRED_FIELDS = ['定位时刻']
export const STATUS_ORDER = FIX_STATUSES as unknown as string[]
export const ACTION_RULES: Record<string, string> = {
  确认位置: STATUS_CONFIRMED,
  提交确认: STATUS_PENDING,
  撤回记录: STATUS_WITHDRAWN,
}

type FixPoint = { lat: number; lon: number; accuracy: number }

export type ConfirmReceipt = {
  observationId: string
  adoptedId: number
  lat: number
  lon: number
  accuracy: number
  candidateIds: number[]
  confirmedAt: string
}

export type PlanOutcome = {
  ok: boolean
  message: string
  updated?: EntryRow
  // 当动作实际改写的不是被点击的那一行（如确认时采用同观察下误差更小的候选），
  // 返回整组行，由服务层整体落盘。
  updatedRows?: EntryRow[]
}

export function actionTarget(action: string): string | undefined {
  return ACTION_RULES[action]
}

export function validate(values: Record<string, string>): string[] {
  return REQUIRED_FIELDS.filter((field) => !values[field]?.trim())
}

// 经纬坐标统一为「纬度, 经度」，与移动页导出格式一致；无法解析即视为无有效坐标。
export function parseCoordinate(raw: unknown): FixPoint | null {
  if (typeof raw !== 'string') return null
  const match = raw.match(/(-?\d+(?:\.\d+)?)\s*[,，]\s*(-?\d+(?:\.\d+)?)/)
  if (!match) return null
  const lat = Number(match[1])
  const lon = Number(match[2])
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null
  if (lat < -90 || lat > 90 || lon < -180 || lon > 180) return null
  return { lat, lon, accuracy: NaN }
}

export function parseAccuracy(raw: unknown): number | null {
  if (typeof raw !== 'string') return null
  const match = raw.match(/-?\d+(?:\.\d+)?/)
  if (!match) return null
  const value = Number(match[0])
  return Number.isFinite(value) && value >= 0 ? value : null
}

export function hasMeasuredPoint(row: EntryRow): boolean {
  return parseCoordinate(row['经纬坐标']) !== null
}

export function isWithinLimit(row: EntryRow, limit: number = ACCURACY_LIMIT_METERS): boolean {
  const accuracy = parseAccuracy(row['定位精度'])
  return accuracy !== null && accuracy <= limit && hasMeasuredPoint(row)
}

export function measuredPoint(row: EntryRow): FixPoint | null {
  const point = parseCoordinate(row['经纬坐标'])
  const accuracy = parseAccuracy(row['定位精度'])
  if (!point || accuracy === null) return null
  return { ...point, accuracy }
}

// 同一观察的合格候选：观察编号一致、待受理、有实测坐标且精度达标。
// 撤回项永远不进候选；已确认项也不会被重复采用。
export function eligibleCandidates(
  rows: EntryRow[],
  observationId: string,
  limit: number = ACCURACY_LIMIT_METERS,
): EntryRow[] {
  return rows
    .filter((row) => String(row['观察编号'] ?? '') === observationId)
    .filter((row) => row.status === STATUS_PENDING)
    .filter((row) => isWithinLimit(row, limit))
    .sort((a, b) => {
      const byAccuracy = (parseAccuracy(a['定位精度']) ?? Number.POSITIVE_INFINITY)
        - (parseAccuracy(b['定位精度']) ?? Number.POSITIVE_INFINITY)
      if (byAccuracy !== 0) return byAccuracy
      return String(a['定位时刻']).localeCompare(String(b['定位时刻']))
    })
}

function findObservation(rows: EntryRow[], observationId: string): EntryRow | undefined {
  // 工作台中观察以「观察编号」关联：同编号下有一条已受理（非草稿、非撤回）
  // 且带实测坐标的记录，才代表这条观察确实定位并保存过。
  return rows.find(
    (row) =>
      String(row['观察编号'] ?? '') === observationId
      && row.status !== STATUS_DRAFT
      && row.status !== STATUS_WITHDRAWN
      && hasMeasuredPoint(row),
  )
}

// 工作台动作规则入口：由 local-service 在通用状态流转前调用，
// 定位模块自行决定确认/撤回的校验与附带字段。
export function planAction(action: string, row: EntryRow, rows: EntryRow[]): PlanOutcome {
  if (action === '确认位置') {
    return planConfirm(row, rows)
  }
  if (action === '撤回记录') {
    return planWithdraw(row)
  }
  return { ok: true, message: '', updated: { ...row, status: ACTION_RULES[action] } }
}

function planConfirm(row: EntryRow, rows: EntryRow[]): PlanOutcome {
  const observationId = String(row['观察编号'] ?? '').trim()
  if (!observationId) {
    return { ok: false, message: '该定位读数没有关联观察编号，不能确认位置' }
  }
  const observation = findObservation(rows, observationId)
  if (!observation || !hasMeasuredPoint(observation)) {
    return {
      ok: false,
      message: `观察 ${observationId} 没有已保存的实测坐标，尚未定位的观察不能代替真实坐标`,
    }
  }
  const candidates = eligibleCandidates(rows, observationId)
  if (candidates.length === 0) {
    return {
      ok: false,
      message: `观察 ${observationId} 没有精度不超过 ${ACCURACY_LIMIT_METERS} 米的待受理读数，无法确认位置`,
    }
  }
  const adopted = candidates[0]
  const point = measuredPoint(adopted) as FixPoint
  const receipt: ConfirmReceipt = {
    observationId,
    adoptedId: Number(adopted.id),
    lat: point.lat,
    lon: point.lon,
    accuracy: point.accuracy,
    candidateIds: candidates.map((candidate) => Number(candidate.id)),
    confirmedAt: new Date().toISOString(),
  }
  const updated: EntryRow = {
    ...adopted,
    status: STATUS_CONFIRMED,
    pending: false,
    abnormal: false,
    采用编号: observationId,
    实测坐标: `${point.lat.toFixed(5)}, ${point.lon.toFixed(5)}`,
    实测精度: `${Math.round(point.accuracy)} 米`,
    确认回执: JSON.stringify(receipt),
  }
  return {
    ok: true,
    message: `位置已确认：采用读数 #${adopted.id}，实测坐标 ${updated['实测坐标']}，误差 ${updated['实测精度']}（候选 ${candidates.length} 笔）`,
    updated,
    updatedRows: rows.map((item) => (Number(item.id) === Number(adopted.id) ? updated : item)),
  }
}

function planWithdraw(row: EntryRow): PlanOutcome {
  if (row.status === STATUS_WITHDRAWN) {
    return { ok: false, message: '该定位记录已经撤回，下一次确认位置不会再接受这项数据' }
  }
  const wasAdopted = row.status === STATUS_CONFIRMED && Boolean(String(row['采用编号'] ?? '').trim())
  const updated: EntryRow = {
    ...row,
    status: STATUS_WITHDRAWN,
    pending: false,
    abnormal: true,
    // 撤回的是实际采用过的读数：解除确认关系，但实测坐标原样保留，供原观察回查。
    采用编号: '',
    确认回执: '',
  }
  return {
    ok: true,
    message: wasAdopted
      ? '已撤回实际采用的读数：原观察保存时的坐标仍可回查，可用其余合格候选重新确认位置'
      : '定位记录已撤回，后续确认位置不会再采用这项数据',
    updated,
  }
}

export function domainSnapshot(rows: EntryRow[]) {
  return {
    module: MODULE,
    entity: ENTITY,
    artifact: `${ENTITY}状态记录`,
    count: rows.length,
    abnormal: rows.filter((row) => row.abnormal).length,
    byStatus: Object.fromEntries(
      STATUS_ORDER.map((status) => [status, rows.filter((row) => row.status === status).length]),
    ),
  }
}
