// 移动工作台定位流程的纯逻辑：精度门槛、读数候选、确认/撤回规则。
// 不依赖 DOM 与存储，便于单元测试与页面复用。

// 本次工作的定位精度门槛：实测误差不超过 30 米才能参与确认，超过的读数只在日志留痕。
export const ACCURACY_LIMIT_METERS = 30;

// 定位读数状态：
// 待受理：有合格实测坐标、等待观察确认；留痕：超差或定位失败，仅保留记录；
// 已确认：被某次确认位置采用；已撤回：人工撤回，永远不得再次参与确认。
export const FIX_STATUS = {
  pending: "待受理",
  traced: "留痕",
  confirmed: "已确认",
  withdrawn: "已撤回",
};

export function isValidPoint(point) {
  return (
    Boolean(point) &&
    Number.isFinite(point.lat) &&
    Number.isFinite(point.lon) &&
    Number.isFinite(point.accuracy) &&
    point.accuracy >= 0 &&
    point.lat >= -90 &&
    point.lat <= 90 &&
    point.lon >= -180 &&
    point.lon <= 180
  );
}

export function withinAccuracyLimit(point, limit = ACCURACY_LIMIT_METERS) {
  return isValidPoint(point) && point.accuracy <= limit;
}

// 与页面展示保持一致的坐标文案；没有可用坐标时明确提示「尚未定位」。
export function coordinates(point) {
  if (!isValidPoint(point)) return "尚未定位";
  return `${point.lat.toFixed(5)}, ${point.lon.toFixed(5)}（±${Math.round(point.accuracy)} 米）`;
}

// 发起一次定位即生成一条读数，归属当时草稿（后来的观察）编号。
// 读数在定位返回前就落库，定位失败/超时也能留下痕迹。
export function createFix({ draftId, site = "", note = "", requestedAt, id }) {
  if (!draftId) throw new Error("定位读数必须关联发起它的草稿");
  return {
    id: id ?? `fix-${crypto.randomUUID()}`,
    observationId: draftId,
    draftId,
    // 发起时的内容快照：定位返回晚于手工修改时，用来识别「同一份草稿已被改写」。
    site,
    note,
    point: null,
    measuredAt: null,
    requestedAt: requestedAt ?? new Date().toISOString(),
    status: FIX_STATUS.pending,
    outcome: "等待受理",
    error: null,
    adoptedBy: null,
    receipt: null,
  };
}

// 迟到回复判据：草稿已保存（换了编号）、发起了更新一轮定位（attempt 前进），
// 或点位/笔记已被手工修改，都不能再把坐标附到当前草稿上。
export function isStaleForDraft(fix, draft, attempt) {
  if (draft.id !== fix.draftId) return true;
  if (attempt !== undefined && draft.locating?.attempt !== attempt) return true;
  if (draft.site !== fix.site || draft.note !== fix.note) return true;
  return false;
}

// 定位返回后结算读数：合格进入待受理；超差或失败转为留痕，不进候选池。
export function resolveFix(fix, position, { measuredAt, limit = ACCURACY_LIMIT_METERS } = {}) {
  const next = { ...fix };
  if (position && position.coords) {
    const point = {
      lat: position.coords.latitude,
      lon: position.coords.longitude,
      accuracy: position.coords.accuracy,
    };
    next.measuredAt = measuredAt ?? new Date().toISOString();
    if (!isValidPoint(point)) {
      Object.assign(next, {
        point: null,
        status: FIX_STATUS.traced,
        outcome: "无有效定位",
        error: "设备返回的坐标无效",
      });
    } else if (!withinAccuracyLimit(point, limit)) {
      Object.assign(next, {
        point,
        status: FIX_STATUS.traced,
        outcome: `超差留痕（±${Math.round(point.accuracy)} 米，门槛 ${limit} 米）`,
        error: null,
      });
    } else {
      Object.assign(next, {
        point,
        status: FIX_STATUS.pending,
        outcome: "合格",
        error: null,
      });
    }
    return next;
  }
  Object.assign(next, {
    point: null,
    measuredAt: null,
    status: FIX_STATUS.traced,
    outcome: "无有效定位",
    error: position?.error ? String(position.error) : "定位失败",
  });
  return next;
}

export function isWithdrawn(fix) {
  return fix.status === FIX_STATUS.withdrawn;
}

// 同一观察的合格候选：同观察编号、未撤回、带实测坐标且精度达标。
// 排序：误差小的优先；持平时先测到的优先，保证确认结果可复核。
export function eligibleFixes(fixes, observationId, limit = ACCURACY_LIMIT_METERS) {
  return fixes
    .filter((fix) => fix.observationId === observationId)
    .filter((fix) => !isWithdrawn(fix))
    .filter((fix) => fix.status === FIX_STATUS.pending)
    .filter((fix) => withinAccuracyLimit(fix.point, limit))
    .sort((a, b) => {
      const byAccuracy = a.point.accuracy - b.point.accuracy;
      if (byAccuracy !== 0) return byAccuracy;
      return String(a.measuredAt).localeCompare(String(b.measuredAt));
    });
}

export function selectFix(fixes, observationId, limit = ACCURACY_LIMIT_METERS) {
  return eligibleFixes(fixes, observationId, limit)[0] ?? null;
}

// 确认位置的业务请求（本机数据层执行）：
// 只接受已保存且带实测坐标的观察，从其合格候选中挑误差最小的一笔采用。
export function confirmObservation(observation, fixes, { confirmedAt, limit = ACCURACY_LIMIT_METERS } = {}) {
  if (!observation || !observation.id) {
    return { ok: false, message: "观察不存在，无法确认位置" };
  }
  if (!isValidPoint(observation.point)) {
    return { ok: false, message: "该观察没有实测坐标，尚未定位的记录不能代替真实坐标" };
  }
  const candidates = eligibleFixes(fixes, observation.id, limit);
  if (candidates.length === 0) {
    return {
      ok: false,
      message: `观察 ${observation.id} 没有精度不超过 ${limit} 米的待受理读数，无法确认位置`,
    };
  }
  const adopted = candidates[0];
  const receipt = {
    observationId: observation.id,
    adoptedFixId: adopted.id,
    lat: adopted.point.lat,
    lon: adopted.point.lon,
    accuracy: adopted.point.accuracy,
    candidateIds: candidates.map((fix) => fix.id),
    confirmedAt: confirmedAt ?? new Date().toISOString(),
  };
  const updates = fixes.map((fix) => {
    if (fix.id !== adopted.id) return fix;
    return {
      ...fix,
      status: FIX_STATUS.confirmed,
      adoptedBy: observation.id,
      receipt,
    };
  });
  return {
    ok: true,
    message: `位置已确认：采用读数 ${adopted.id}，坐标 ${coordinates(adopted.point)}`,
    adopted,
    receipt,
    updates,
  };
}

// 撤回一条读数：已被采用的，解除观察上的确认关系（观察保存时的坐标原样保留）；
// 撤回后的读数永久退出候选池，下一次确认不会再接受它。
export function withdrawFix(fix, fixes, { withdrawnAt = new Date().toISOString() } = {}) {
  if (fix.status === FIX_STATUS.withdrawn) {
    return { ok: false, message: "该读数已经撤回，无需重复操作" };
  }
  const wasAdopted = fix.status === FIX_STATUS.confirmed && Boolean(fix.adoptedBy);
  const updates = fixes.map((item) =>
    item.id === fix.id
      ? {
          ...item,
          status: FIX_STATUS.withdrawn,
          adoptedBy: null,
          receipt: null,
          withdrawnAt,
        }
      : item,
  );
  return {
    ok: true,
    wasAdopted,
    observationId: wasAdopted ? fix.adoptedBy : null,
    updates,
    message: wasAdopted
      ? `已撤回采用过的读数 ${fix.id}，观察的位置确认已解除，可改用其他合格读数重新确认；观察保存时的坐标仍保留`
      : `读数 ${fix.id} 已撤回，后续确认不会再采用该数据`,
  };
}

// 历史记录归一化：早期文件里的观察没有 point 字段，按「尚未定位」照常读取，不报错。
export function normalizeObservation(row) {
  const fallbackId = row?.id ?? `obs-${crypto.randomUUID()}`;
  return {
    id: fallbackId,
    site: row?.site ?? "",
    note: row?.note ?? "",
    point: isValidPoint(row?.point) ? row.point : null,
    created: row?.created ?? new Date(0).toISOString(),
    confirmed: row?.confirmed ?? null,
  };
}
