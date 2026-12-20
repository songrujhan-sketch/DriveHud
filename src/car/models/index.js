// DriveHUD V1.6 — 車模清單（名稱僅為標籤；幾何皆為原創）
// 改為動態載入：啟動時只載入目前選用的車款模組，其餘於切換時按需載入。

export const MODELS = [
  { id: 'valkyrie', displayName: '女武神', load: () => import('./valkyrie.js?v=1.10.1') },
  { id: 'darkknight', displayName: '黑騎士', load: () => import('./darkknight.js?v=1.10.1') },
  { id: 'asurada', displayName: '阿斯拉', load: () => import('./asurada.js?v=1.10.1') },
  { id: 'rover', displayName: '豹勇士', load: () => import('./rover.js?v=1.10.1') },
  { id: 'tumbler', displayName: '重騎兵', load: () => import('./tumbler.js?v=1.10.1') },
  { id: 'daystar', displayName: '明日之星', load: () => import('./daystar.js?v=1.10.1') },
  { id: 'carriage', displayName: '馬車', load: () => import('./carriage.js?v=1.10.1') },
  { id: 'family', displayName: '休旅車', load: () => import('./family.js?v=1.10.1') },
  { id: 'motorcycle', displayName: '重型機車', load: () => import('./motorcycle.js?v=1.10.1') },
];

export function getModel(id) {
  return MODELS.find((m) => m.id === id) || MODELS[0];
}

const moduleCache = new Map();

/**
 * 按需載入車款模組並快取 Promise；若載入失敗會清除快取以便重試。
 * @param {string} id
 * @returns {Promise<{ build: Function }>}
 */
export function loadModelModule(id) {
  const def = getModel(id);
  let p = moduleCache.get(def.id);
  if (!p) {
    p = Promise.resolve().then(() => def.load()).catch((err) => {
      moduleCache.delete(def.id);
      throw err;
    });
    moduleCache.set(def.id, p);
  }
  return p;
}
