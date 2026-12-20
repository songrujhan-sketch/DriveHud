// 整合點：app.js / main.js / settings.js 只從這裡 import 引擎、車模、資料。
export { createAlertEngine } from '../engine/alertEngine.js?v=1.10.1';
export { pickSpeechEvent } from '../engine/speech-text.js?v=1.10.1';
export { createCarView } from '../car/carView.js?v=1.10.1';
export { mountSettingsData } from './settings-data.js?v=1.10.1';
export { CONFIG } from '../../config.js?v=1.10.1';

import { CONFIG } from '../../config.js?v=1.10.1';
import { createStore } from '../data/store.js?v=1.10.1';
import { updateOnline, importFromFile } from '../data/update.js?v=1.10.1';
import { refineFreewayCameras, makeStakeIndex } from '../data/freeway.js?v=1.10.1';

// 國道校正需要里程樁資料（data/snapshots/freeway-stakes.json，約 250 KB）。
// 匯入或先前存在 IndexedDB 的資料都在讀出時校正（重複做結果相同）；里程樁讀不到或逾時時維持原樣。
let stakesIndex = null;
let stakesPromise = null;
function loadStakes({ fresh = false, timeoutMs = 5000 } = {}) {
  if (stakesIndex) return Promise.resolve(stakesIndex);
  if (!fresh && stakesPromise) return stakesPromise;
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = controller && timeoutMs > 0 ? setTimeout(() => controller.abort(), timeoutMs) : null;
  const p = fetch(
    new URL('../../data/snapshots/freeway-stakes.json?v=1.10.1', import.meta.url),
    controller ? { signal: controller.signal } : undefined,
  )
    .then((r) => (r.ok ? r.json() : null))
    .then((j) => {
      if (!j) return null;
      stakesIndex = makeStakeIndex(j);
      return stakesIndex;
    })
    .catch((err) => {
      console.warn('讀取國道里程樁失敗', err);
      if (!fresh) stakesPromise = null;
      return null;
    })
    .finally(() => { if (timer != null) clearTimeout(timer); });
  if (!fresh) stakesPromise = p;
  return p;
}
const refined = async (list, opts) => refineFreewayCameras(list, await loadStakes(opts)).cameras;

/** 資料服務：IndexedDB store + 更新／匯入；更新成功後通知訂閱者（main.js → engine.setCameras）。 */
const store = createStore({ config: CONFIG });
const camerasListeners = [];

let notifyGen = 0;
async function notifyCamerasUpdated() {
  const g = ++notifyGen;
  try {
    const ds = await store.loadDataset();
    if (g !== notifyGen) return; // 之後又有更新：讓最新的那次通知
    if (ds && Array.isArray(ds.cameras)) {
      const list = await refined(ds.cameras, { fresh: true });
      if (g !== notifyGen) return;
      for (const cb of camerasListeners) cb(list, ds);
    }
  } catch (err) { console.warn('重新載入測速資料失敗', err); }
}

export const dataServices = {
  store,
  update: {
    async updateOnline(opts = {}) {
      const r = await updateOnline({ ...opts, store, config: CONFIG });
      if (r.ok) await notifyCamerasUpdated();
      return r;
    },
    async importFromFile(file, opts = {}) {
      const r = await importFromFile(file, { ...opts, store, config: CONFIG });
      if (r.ok) await notifyCamerasUpdated();
      return r;
    },
  },
  onCamerasUpdated(cb) { camerasListeners.push(cb); return () => camerasListeners.splice(camerasListeners.indexOf(cb) >>> 0, 1); },
};

/** 取得測速資料：先試 IndexedDB（使用者更新過的資料），再退回內建快照。回傳 { cameras, fetchedAt, origin }。 */
export async function loadCameraDataset() {
  loadStakes(); // 與讀取測速資料同時下載里程樁
  let ds = null;
  try { ds = await store.loadDataset(); } catch (err) { console.warn('讀取 IndexedDB 失敗', err); }
  if (!ds || !Array.isArray(ds.cameras) || ds.cameras.length === 0) {
    ds = await store.loadBundledSnapshot();
  }
  return { cameras: await refined((ds && ds.cameras) || []), fetchedAt: ds?.fetchedAt ?? null, origin: ds?.origin ?? null };
}

/** 取得相機清單（相容舊介面）。 */
export async function loadCameras() {
  return (await loadCameraDataset()).cameras;
}
