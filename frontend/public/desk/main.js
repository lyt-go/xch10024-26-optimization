import { $, action, notify } from "./client.js";
import {
  ACCURACY_LIMIT_METERS,
  FIX_STATUS,
  confirmObservation,
  coordinates,
  createFix,
  eligibleFixes,
  isStaleForDraft,
  isValidPoint,
  normalizeObservation,
  resolveFix,
  withdrawFix,
  withinAccuracyLimit,
} from "./location.js";
import {
  getFix,
  listFixes,
  listObservations,
  saveFix,
  saveFixes,
  saveObservation,
  updateObservation,
} from "./storage.js";

const draftKey = "field-notebook-draft";

function freshDraft() {
  return { id: crypto.randomUUID(), site: "", note: "", point: null, locating: null };
}

// 重新打开页面时恢复未保存草稿：连同「是否有可用定位」一起还原，现场人员能接着填。
function loadDraft() {
  const fallback = freshDraft();
  let raw = null;
  try {
    raw = JSON.parse(localStorage.getItem(draftKey) || "null");
  } catch {
    notify("未能恢复上次草稿", true);
    return fallback;
  }
  if (!raw || typeof raw !== "object") return fallback;
  return {
    id: typeof raw.id === "string" && raw.id ? raw.id : fallback.id,
    site: typeof raw.site === "string" ? raw.site : "",
    note: typeof raw.note === "string" ? raw.note : "",
    point: isValidPoint(raw.point) ? raw.point : null,
    locating:
      raw.locating && typeof raw.locating === "object" && Number.isFinite(raw.locating.attempt)
        ? { attempt: raw.locating.attempt, fixId: String(raw.locating.fixId ?? "") }
        : null,
  };
}

let draft = loadDraft();

function saveDraft() {
  draft.site = $("site").value;
  draft.note = $("note").value;
  try {
    localStorage.setItem(draftKey, JSON.stringify(draft));
  } catch {
    notify("草稿写入失败，请检查本机可用空间", true);
  }
}

function fmt(when) {
  return when ? new Date(when).toLocaleString() : "—";
}

// 草稿定位状态行：分清「定位进行中 / 有可用定位 / 超差不可用 / 尚未定位」。
function draftLocationLine() {
  if (draft.locating) {
    return { text: `第 ${draft.locating.attempt} 次定位进行中，等待设备回复…`, warn: false };
  }
  if (isValidPoint(draft.point)) {
    if (withinAccuracyLimit(draft.point)) {
      return { text: `${coordinates(draft.point)}（可用，保存时随观察一并记录）`, warn: false };
    }
    return {
      text: `${coordinates(draft.point)}（误差超过 ${ACCURACY_LIMIT_METERS} 米门槛，不能用于确认位置）`,
      warn: true,
    };
  }
  return { text: "尚未定位，可手工填写点位和笔记后直接保存", warn: false };
}

function syncForm() {
  $("site").value = draft.site;
  $("note").value = draft.note;
  const line = draftLocationLine();
  $("location").textContent = line.text;
  $("location").classList.toggle("warn", line.warn);
  $("locate").textContent = draft.locating
    ? `定位中…（第 ${draft.locating.attempt} 次，可再按一次重试）`
    : "记录当前位置";
}

$("form").addEventListener("input", saveDraft);
window.addEventListener("pagehide", saveDraft);

action($("locate"), "click", async () => {
  if (!navigator.geolocation) {
    throw new Error("此设备无法定位，可以手工填写点位");
  }
  const draftId = draft.id;
  const attempt = (draft.locating?.attempt ?? 0) + 1;
  // 读数先落库再发起定位：即使失败、超时或回复迟到，定位记录里都有这一笔。
  const fix = createFix({ draftId, site: draft.site, note: draft.note });
  await saveFix(fix);
  draft.locating = { attempt, fixId: fix.id };
  saveDraft();
  syncForm();
  await renderFixes();

  let pos;
  try {
    pos = await new Promise((resolve, reject) =>
      navigator.geolocation.getCurrentPosition(resolve, reject, {
        timeout: 10000,
        enableHighAccuracy: true,
      }),
    );
  } catch (error) {
    await saveFix(resolveFix(fix, { error: error?.message ?? "定位失败" }));
    if (isStaleForDraft(fix, draft, attempt)) {
      notify("迟到的定位失败回复已记入原观察的定位记录，未改动当前内容", true);
    } else {
      draft.locating = null;
      saveDraft();
      syncForm();
      notify("定位未完成，失败读数已在定位记录留痕；可重试或直接保存手工观察", true);
    }
    await renderFixes();
    return;
  }

  const resolved = resolveFix(fix, pos);
  await saveFix(resolved);
  // 草稿已保存、被手工改成新内容或已发起更新一轮定位时，迟到回复只进定位记录，
  // 绝不能反向改写当前草稿或已保存的观察。
  if (isStaleForDraft(fix, draft, attempt)) {
    notify("定位回复晚于草稿变更，已保留在原观察的定位记录中，未改动当前内容", true);
  } else {
    draft.locating = null;
    if (withinAccuracyLimit(resolved.point)) {
      draft.point = resolved.point;
      notify("定位已加入草稿");
    } else if (isValidPoint(resolved.point)) {
      notify(
        `定位误差 ${Math.round(resolved.point.accuracy)} 米，超过 ${ACCURACY_LIMIT_METERS} 米门槛，仅在定位记录留痕`,
        true,
      );
    } else {
      notify("本次定位无有效坐标，读数已留痕，可重试定位或直接保存手工观察", true);
    }
    saveDraft();
    syncForm();
  }
  await renderFixes();
});

async function renderObservations() {
  const rows = await listObservations();
  const container = $("items");
  container.replaceChildren();
  if (!rows.length) {
    container.append("本机尚无观察记录。");
    return;
  }
  for (const row of rows) {
    const el = document.createElement("article");
    const title = document.createElement("strong");
    const text = document.createElement("p");
    const meta = document.createElement("small");
    const receipt = document.createElement("small");
    title.textContent = row.site;
    text.textContent = row.note;
    meta.textContent = `${fmt(row.created)} · ${coordinates(row.point)}`;
    if (row.confirmed?.adoptedFixId) {
      receipt.className = "receipt";
      receipt.textContent = `位置已确认：采用读数 ${row.confirmed.adoptedFixId}，坐标 ${coordinates({
        lat: row.confirmed.lat,
        lon: row.confirmed.lon,
        accuracy: row.confirmed.accuracy,
      })}，确认于 ${fmt(row.confirmed.confirmedAt)}`;
    }
    el.append(title, text, meta, receipt);
    container.append(el);
  }
}

function groupByObservation(fixes, observations) {
  const groups = new Map();
  for (const fix of fixes) {
    const group = groups.get(fix.observationId) ?? {
      observationId: fix.observationId,
      items: [],
      observation: observations.find((row) => row.id === fix.observationId) ?? null,
    };
    group.items.push(fix);
    groups.set(fix.observationId, group);
  }
  return [...groups.values()];
}

async function renderFixes() {
  const [fixes, observations] = await Promise.all([listFixes(), listObservations()]);
  const container = $("fix-items");
  container.replaceChildren();
  if (!fixes.length) {
    container.append("尚无定位读数。");
    return;
  }
  for (const group of groupByObservation(fixes, observations)) {
    const block = document.createElement("article");
    const head = document.createElement("div");
    head.className = "controls";
    const heading = document.createElement("strong");
    heading.textContent = group.observation
      ? `观察：${group.observation.site || "（未命名点位）"} · ${fmt(group.observation.created)}`
      : `未保存草稿的定位（编号 ${group.observationId}）`;
    head.append(heading);

    const candidates = eligibleFixes(group.items, group.observationId);
    if (group.observation && isValidPoint(group.observation.point) && candidates.length) {
      const confirmBtn = document.createElement("button");
      confirmBtn.type = "button";
      confirmBtn.className = "secondary";
      confirmBtn.textContent = `确认位置（合格读数 ${candidates.length} 笔）`;
      action(confirmBtn, "click", () => confirmFor(group.observationId));
      head.append(confirmBtn);
    } else {
      const hint = document.createElement("small");
      if (!group.observation) {
        hint.textContent = "观察尚未保存，不能确认位置";
      } else if (!isValidPoint(group.observation.point)) {
        hint.textContent = "该观察没有实测坐标，不能以定位读数代替真实坐标";
      } else if (!candidates.length) {
        hint.textContent = `没有精度不超过 ${ACCURACY_LIMIT_METERS} 米的待受理读数`;
      }
      head.append(hint);
    }
    block.append(head);

    for (const fix of group.items) {
      const card = document.createElement("div");
      card.className = "fix-card";
      const meta = document.createElement("small");
      const badge = document.createElement("span");
      badge.className = `badge status-${fix.status}`;
      badge.textContent = fix.status;
      meta.append(
        badge,
        ` 读数 ${fix.id.slice(-8)} · 发起 ${fmt(fix.requestedAt)} · 实测 ${fmt(fix.measuredAt)} · ${coordinates(fix.point)}`,
      );
      card.append(meta);

      const outcome = document.createElement("small");
      outcome.textContent = fix.error ? `${fix.outcome}：${fix.error}` : fix.outcome;
      card.append(outcome);

      if (fix.receipt) {
        const receipt = document.createElement("small");
        receipt.className = "receipt";
        receipt.textContent = `本次确认实际采用：坐标 ${fix.receipt.lat.toFixed(5)}, ${fix.receipt.lon.toFixed(5)}，误差 ${Math.round(fix.receipt.accuracy)} 米（候选 ${fix.receipt.candidateIds.length} 笔）`;
        card.append(receipt);
      }

      if (fix.status === FIX_STATUS.pending || fix.status === FIX_STATUS.confirmed) {
        const withdrawBtn = document.createElement("button");
        withdrawBtn.type = "button";
        withdrawBtn.className = "secondary";
        withdrawBtn.textContent = "撤回记录";
        action(withdrawBtn, "click", () => withdraw(fix.id));
        card.append(withdrawBtn);
      }
      block.append(card);
    }
    container.append(block);
  }
}

async function confirmFor(observationId) {
  const observations = await listObservations();
  const observation = observations.find((row) => row.id === observationId);
  const result = confirmObservation(observation, await listFixes());
  if (!result.ok) throw new Error(result.message);
  await saveFixes(result.updates);
  await updateObservation({ id: observation.id, confirmed: result.receipt });
  notify(result.message);
  await renderAll();
}

async function withdraw(fixId) {
  const fixes = await listFixes();
  const fix = await getFix(fixId);
  if (!fix) throw new Error("没有找到这条定位读数");
  const result = withdrawFix(fix, fixes);
  if (!result.ok) throw new Error(result.message);
  await saveFixes(result.updates);
  // 撤回的是实际采用过的读数：解除观察上的确认，但保存时的坐标原样保留可回查。
  if (result.wasAdopted && result.observationId) {
    await updateObservation({ id: result.observationId, confirmed: null });
  }
  notify(result.message);
  await renderAll();
}

async function renderAll() {
  await Promise.all([renderObservations(), renderFixes()]);
}

function download(filename, content) {
  const url = URL.createObjectURL(new Blob([content], { type: "application/json" }));
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

action($("form"), "submit", async () => {
  saveDraft();
  if (!draft.site.trim() || !draft.note.trim()) throw new Error("请填写点位和笔记");
  // 允许没有有效定位直接保存：point 为 null 即手工观察，保存后坐标冻结，
  // 之后任何迟到的定位回复都不会改动这条日志。
  const observation = normalizeObservation({
    id: draft.id,
    site: draft.site.trim(),
    note: draft.note.trim(),
    point: draft.point,
    created: new Date().toISOString(),
    confirmed: null,
  });
  await saveObservation(observation);
  draft = freshDraft();
  $("form").reset();
  saveDraft();
  syncForm();
  await renderAll();
  notify(
    observation.point
      ? "已保存在这台设备"
      : "手工观察已保存（无实测坐标）；之后的定位回复不会再改动这条日志",
  );
});

action($("export"), "click", async () => {
  download("field-notebook.json", JSON.stringify(await listObservations(), null, 2));
});

action($("export-fixes"), "click", async () => {
  download("field-notebook-fixes.json", JSON.stringify(await listFixes(), null, 2));
});

syncForm();
renderAll().catch((error) => notify(error.message, true));
if ("serviceWorker" in navigator) {
  navigator.serviceWorker
    .register("./sw.js")
    .catch(() => notify("离线启动未就绪，请联网重开一次", true));
}
