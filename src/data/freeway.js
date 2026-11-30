// 國道測速點校正：用高公局「國道百公尺里程樁」（每 100 公尺一個 WGS84 座標）補正官方測速資料。
//
// 1. 方向：國道 direct 的「往南／往北」是車道名稱，不是羅盤方位；路段走向常偏離正南北
//    50～90 度，甚至彎過 90 度以上。台灣國道里程往南、往東遞增，所以南向／東向＝里程增加的方向，
//    北向／西向＝里程減少的方向。方位取測速點里程前後 150 公尺兩點連線，只看這一小段。
// 2. 座標：測速點座標與里程樁位置相差超過 RELOCATE_KM（官方資料正常點中位數約 80 公尺、
//    最大約 0.6 公里；錯誤點都在 11 公里以上），就改用里程樁位置。
//
// 高架道路（汐五、五楊）沿用國1 主線里程，用主線里程樁算方位與檢查位置。
// 不改 id（冷卻與去重狀態沿用）。原始值留在 rawLat／rawLon／labelBearings，重複呼叫結果相同。
// 沒有里程樁資料、或里程超出範圍、或該處里程重複（如國4 豐潭延伸段）時，該點維持原樣。

export const RELOCATE_KM = 2;
const TANGENT_HALF_M = 150;
const MAX_STAKE_GAP_M = 300;

const toRad = (d) => (d * Math.PI) / 180;
function distKm(a, b) {
  const dLat = toRad(b.lat - a.lat), dLon = toRad(b.lon - a.lon);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(h));
}
function bearing(a, b) {
  const φ1 = toRad(a.lat), φ2 = toRad(b.lat), Δλ = toRad(b.lon - a.lon);
  const y = Math.sin(Δλ) * Math.cos(φ2);
  const x = Math.cos(φ1) * Math.sin(φ2) - Math.sin(φ1) * Math.cos(φ2) * Math.cos(Δλ);
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}

// 官方 CityName → 里程樁資料的路名
const ROAD = {
  國道一號: '國1', 國道二號: '國2', 國道三號: '國3', 國道四號: '國4', 國道五號: '國5',
  國道六號: '國6', 國道八號: '國8', 國道十號: '國10', 國道三甲: '國3甲', 國道二甲: '國2甲',
  國道3甲: '國3甲', 國道2甲: '國2甲', // 官方資料這兩條用阿拉伯數字
};
// 「國道三號南向218.9公里」「國道一號汐五高架北向16公里」「國道五號南向18.3公里(雪山隧道科技執法)」
const KM_RE = /^(.*?)([東西南北])向\s*([\d.]+)\s*(?:公里|K)/;

/** 解析國道里程；不是國道主線（或高架）的測速點回傳 null。 */
export function parseFreewayKm(camera) {
  const road = ROAD[camera.city || ''];
  if (!road) return null;
  const m = String(camera.address || '').match(KM_RE);
  if (!m) return null;
  const km = Number(m[3]);
  if (!Number.isFinite(km)) return null;
  return { road, km, side: m[2], viaduct: /高架/.test(m[1]) };
}

/** 把 freeway-stakes.json 轉成查詢用的索引。 */
export function makeStakeIndex(json) {
  const idx = new Map();
  for (const [road, r] of Object.entries(json?.roads || {})) {
    if (!Array.isArray(r.m) || r.m.length < 2) continue;
    const dup = new Set();
    for (let i = 1; i < r.m.length; i++) if (r.m[i] === r.m[i - 1]) dup.add(r.m[i]);
    idx.set(road, { m: r.m, lat: r.lat.map((v) => v / 1e6), lon: r.lon.map((v) => v / 1e6), dup: [...dup] });
  }
  return idx;
}

/** 某條路在 meter 處的位置（相鄰里程樁內插）；找不到或該處里程重複回傳 null。 */
export function stakeAt(idx, road, meter) {
  const r = idx.get(road);
  if (!r || !Number.isFinite(meter)) return null;
  if (r.dup.some((d) => Math.abs(d - meter) <= MAX_STAKE_GAP_M)) return null;
  let lo = 0, hi = r.m.length - 1;
  if (meter < r.m[lo] || meter > r.m[hi]) return null;
  while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (r.m[mid] <= meter) lo = mid; else hi = mid; }
  const gap = r.m[hi] - r.m[lo];
  if (gap <= 0 || gap > MAX_STAKE_GAP_M) return null;
  const t = (meter - r.m[lo]) / gap;
  const p = { lat: r.lat[lo] + (r.lat[hi] - r.lat[lo]) * t, lon: r.lon[lo] + (r.lon[hi] - r.lon[lo]) * t };
  return Number.isFinite(p.lat) && Number.isFinite(p.lon) ? p : null;
}

/** 里程增加方向的路段方位（度）；取 meter 前後各 150 公尺。 */
export function increasingBearing(idx, road, meter) {
  const a = stakeAt(idx, road, meter - TANGENT_HALF_M) || stakeAt(idx, road, meter);
  const b = stakeAt(idx, road, meter + TANGENT_HALF_M) || stakeAt(idx, road, meter);
  if (!a || !b || (a.lat === b.lat && a.lon === b.lon)) return null;
  return bearing(a, b);
}

/**
 * 回傳新的相機陣列（不改動傳入物件）。沒有 stakes 時原樣回傳。
 * @param {object[]} cameras
 * @param {Map|null} stakes makeStakeIndex() 的結果
 */
export function refineFreewayCameras(cameras, stakes) {
  if (!stakes || stakes.size === 0) return { cameras, relocated: 0, reoriented: 0 };
  let relocated = 0, reoriented = 0;
  const out = cameras.map((c) => {
    const f = parseFreewayKm(c);
    if (!f) return c;
    const cam = { ...c };
    // 以原始值重算，重複呼叫結果相同
    if (Number.isFinite(c.rawLat) && Number.isFinite(c.rawLon)) { cam.lat = c.rawLat; cam.lon = c.rawLon; }
    if (Array.isArray(c.labelBearings)) cam.bearings = [...c.labelBearings];
    delete cam.rawLat; delete cam.rawLon; delete cam.labelBearings; delete cam.positionCorrected; delete cam.bearingSource;

    const meter = f.km * 1000;
    const p = stakeAt(stakes, f.road, meter);
    if (p && distKm(cam, p) > RELOCATE_KM) {
      cam.rawLat = cam.lat; cam.rawLon = cam.lon;
      cam.lat = Number(p.lat.toFixed(6)); cam.lon = Number(p.lon.toFixed(6));
      cam.positionCorrected = 'freeway-stake';
      relocated++;
    }
    // 只處理單一東西南北標示；「雙向」等維持原樣
    const label = cam.bearings?.length === 1 ? cam.bearings[0] : null;
    const inc = increasingBearing(stakes, f.road, meter);
    if (label != null && label % 90 === 0 && inc != null) {
      const travel = f.side === '南' || f.side === '東' ? inc : (inc + 180) % 360;
      cam.labelBearings = [label];
      cam.bearings = [Math.round(travel) % 360];
      cam.bearingSource = 'freeway-stake';
      reoriented++;
    }
    return cam;
  });
  return { cameras: out, relocated, reoriented };
}
