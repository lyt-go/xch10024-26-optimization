// 本机持久化：观察日志与定位读数分别存放在两个对象仓库。
// 数据库从 v1（只有 observations）升级到 v2 时保留历史观察，不做任何迁移改写。
import { normalizeObservation } from "./location.js";

const DB_NAME = "field-notebook-v1";
const DB_VERSION = 2;
const OBSERVATION_STORE = "observations";
const FIX_STORE = "fixes";

// 惰性打开数据库：不支持 IndexedDB 的环境在真正读写时才得到明确报错，
// 不会让整个页面脚本在加载阶段直接崩溃。
let databasePromise = null;
function database() {
  if (!databasePromise) {
    databasePromise = new Promise((resolve, reject) => {
      if (typeof indexedDB === "undefined") {
        reject(new Error("此环境不支持本机存储（IndexedDB），请换用支持的浏览器"));
        return;
      }
      const request = indexedDB.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(OBSERVATION_STORE)) {
          db.createObjectStore(OBSERVATION_STORE, { keyPath: "id" });
        }
        if (!db.objectStoreNames.contains(FIX_STORE)) {
          db.createObjectStore(FIX_STORE, { keyPath: "id" });
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }
  return databasePromise;
}

function requestToPromise(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function txToPromise(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error || new Error("本机存储不可用"));
  });
}

export async function listObservations() {
  const db = await database;
  const rows = await requestToPromise(
    db.transaction(OBSERVATION_STORE).objectStore(OBSERVATION_STORE).getAll(),
  );
  return rows.map(normalizeObservation).sort((a, b) => b.created.localeCompare(a.created));
}

export async function saveObservation(row) {
  const db = await database;
  const tx = db.transaction(OBSERVATION_STORE, "readwrite");
  tx.objectStore(OBSERVATION_STORE).put(normalizeObservation(row));
  await txToPromise(tx);
}

export async function updateObservation(patch) {
  const db = await database;
  const tx = db.transaction(OBSERVATION_STORE, "readwrite");
  const store = tx.objectStore(OBSERVATION_STORE);
  const current = await requestToPromise(store.get(patch.id));
  if (!current) throw new Error(`没有找到编号为 ${patch.id} 的本机观察`);
  store.put(normalizeObservation({ ...current, ...patch }));
  await txToPromise(tx);
}

export async function listFixes() {
  const db = await database;
  const rows = await requestToPromise(db.transaction(FIX_STORE).objectStore(FIX_STORE).getAll());
  return rows.sort((a, b) => String(b.requestedAt).localeCompare(String(a.requestedAt)));
}

export async function getFix(id) {
  const db = await database;
  const row = await requestToPromise(db.transaction(FIX_STORE).objectStore(FIX_STORE).get(id));
  return row ?? null;
}

export async function saveFix(fix) {
  const db = await database;
  const tx = db.transaction(FIX_STORE, "readwrite");
  tx.objectStore(FIX_STORE).put(fix);
  await txToPromise(tx);
}

export async function saveFixes(fixes) {
  const db = await database;
  const tx = db.transaction(FIX_STORE, "readwrite");
  const store = tx.objectStore(FIX_STORE);
  for (const fix of fixes) store.put(fix);
  await txToPromise(tx);
}
