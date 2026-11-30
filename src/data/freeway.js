// 國道測速點校正：用同一條國道其他點的里程與座標，補正官方資料的兩種問題。
//
// 1. 方向：國道的 direct 寫「往南／往北」指的是南下／北上車道，不是羅盤方位。
//    路段實際走向常與正南北差 50～90 度（例：國3 247 公里一帶幾乎東西向），
//    用 45 度容忍角比對會判成「方向不明」而不提醒。這裡改用前後測速點的座標
//    算出該處路線走向，取與標示方向同側的那一個方位。
// 2. 座標：少數點的座標與里程明顯不符（例：國3 南向 218.9 公里的座標落在嘉義）。
//    若它與前後多個點都對不上、而那些點彼此一致，就依里程在前後點之間內插出位置。
//
// 不改 id（冷卻與去重狀態沿用）。原始值留在 rawLat／rawLon／labelBearings，
// 重複呼叫結果相同。

const R_EARTH_M = 6371000;
const toRad = (d) => (d * Math.PI) / 180;

function distKm(a, b) {
  const dLat = toRad(b.lat - a.lat), dLon = toRad(b.lon - a.lon);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return (2 * R_EARTH_M * Math.asin(Math.sqrt(h))) / 1000;
}

function bearing(a, b) {
  const φ1 = toRad(a.lat), φ2 = toRad(b.lat), Δλ = toRad(b.lon - a.lon);
  const y = Math.sin(Δλ) * Math.cos(φ2);
  const x = Math.cos(φ1) * Math.sin(φ2) - Math.sin(φ1) * Math.cos(φ2) * Math.cos(Δλ);
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}

const angleDiff = (a, b) => { const d = Math.abs(a - b) % 360; return d > 180 ? 360 - d : d; };

// 「國道三號南向218.9公里」「國道一號汐五高架北向16公里」「國道五號南向18.3公里(雪山隧道科技執法)」
const KM_RE = /^(.*?)([東西南北])向\s*([\d.]+)\s*(?:公里|K)/;

/** 解析國道里程；非國道主線測速點回傳 null。 */
export function parseFreewayKm(camera) {
  const city = camera.city || '';
  if (!city.startsWith('國道')) return null;
  const m = String(camera.address || '').match(KM_RE);
  if (!m) return null;
  const km = Number(m[3]);
  if (!Number.isFinite(km)) return null;
  // 方向字之前的路名：「國道三號」或「國道一號汐五高架」。高架與主線平行但是另一條路，分開計算
  const prefix = m[1].trim();
  return { road: prefix.startsWith(city) ? prefix : `${city}${prefix}`, km, side: m[2] };
}

// 兩點的直線距離與里程差是否相符（彎道直線距離較短，允許到一半）
function consistent(a, b) {
  const dk = Math.abs(a.km - b.km);
  const d = distKm(a, b);
  return d <= dk * 1.15 + 0.8 && d >= dk * 0.5 - 0.8;
}

const NEIGHBOR_KM = 30;    // 判斷座標是否可信時，比對前後多少公里內的點
const AXIS_MIN_KM = 0.3;   // 算路線走向時，鄰點里程至少要差這麼多（避免同一處南北向兩點）
const AXIS_MAX_KM = 15;
const MAX_EXTRAPOLATE_KM = 3;

/**
 * 回傳新的相機陣列（不改動傳入物件）。
 * @param {object[]} cameras
 * @returns {{cameras: object[], relocated: number, reoriented: number}}
 */
export function refineFreewayCameras(cameras) {
  const out = cameras.map((c) => {
    const copy = { ...c };
    // 以原始值重算，重複呼叫結果相同
    if (Number.isFinite(c.rawLat) && Number.isFinite(c.rawLon)) { copy.lat = c.rawLat; copy.lon = c.rawLon; }
    if (Array.isArray(c.labelBearings)) copy.bearings = [...c.labelBearings];
    delete copy.positionCorrected; delete copy.bearingSource;
    return copy;
  });

  const groups = new Map();
  out.forEach((c) => {
    const f = parseFreewayKm(c);
    if (!f) return;
    const p = { cam: c, km: f.km, side: f.side, lat: c.lat, lon: c.lon };
    if (!groups.has(f.road)) groups.set(f.road, []);
    groups.get(f.road).push(p);
  });

  let relocated = 0, reoriented = 0;
  for (const pts of groups.values()) {
    pts.sort((a, b) => a.km - b.km);

    // 1) 座標可信度：與附近點大多相符才算可信
    for (const p of pts) {
      const near = pts.filter((q) => q !== p && Math.abs(q.km - p.km) <= NEIGHBOR_KM && Math.abs(q.km - p.km) >= AXIS_MIN_KM);
      const ok = near.filter((q) => consistent(p, q)).length;
      p.near = near;
      p.trusted = near.length === 0 || ok * 2 >= near.length;
    }
    // 不可信、而且附近至少兩個可信點彼此一致 → 判定為座標錯誤
    for (const p of pts) {
      const good = p.near.filter((q) => q.trusted);
      p.bad = !p.trusted && good.length >= 2 && good.some((q, i) => good.slice(i + 1).some((r) => consistent(q, r)));
    }

    // 2) 依里程內插錯誤座標
    for (const p of pts) {
      if (!p.bad) continue;
      const good = pts.filter((q) => !q.bad && q.trusted && Math.abs(q.km - p.km) >= AXIS_MIN_KM);
      const before = good.filter((q) => q.km < p.km).pop();
      const after = good.find((q) => q.km > p.km);
      let a = before, b = after;
      if (!a || !b) {
        // 只有單側：取同側最近兩點外插，且最多外插 3 公里
        const side = good.filter((q) => (before ? q.km < p.km : q.km > p.km)).sort((x, y) => Math.abs(x.km - p.km) - Math.abs(y.km - p.km));
        if (side.length < 2 || Math.abs(side[0].km - p.km) > MAX_EXTRAPOLATE_KM) continue;
        [a, b] = side[0].km < side[1].km ? [side[0], side[1]] : [side[1], side[0]];
      }
      if (b.km - a.km > NEIGHBOR_KM) continue;
      const t = (p.km - a.km) / (b.km - a.km);
      const lat = a.lat + (b.lat - a.lat) * t, lon = a.lon + (b.lon - a.lon) * t;
      p.cam.rawLat = p.cam.rawLat ?? p.lat; p.cam.rawLon = p.cam.rawLon ?? p.lon;
      p.cam.lat = Number(lat.toFixed(6)); p.cam.lon = Number(lon.toFixed(6));
      p.cam.positionCorrected = 'freeway-km';
      p.lat = p.cam.lat; p.lon = p.cam.lon; p.bad = false; p.trusted = true;
      relocated++;
    }

    // 3) 路線走向：取里程最近的一個可信點，只看這一小段，避免跨過彎道取到弦的方向
    for (const p of pts) {
      if (!p.trusted || p.cam.bearings?.length !== 1) continue;
      const label = p.cam.bearings[0];
      if (label % 90 !== 0) continue; // 只處理東西南北四向
      const q = pts
        .filter((x) => x !== p && x.trusted && Math.abs(x.km - p.km) >= AXIS_MIN_KM && Math.abs(x.km - p.km) <= AXIS_MAX_KM && consistent(p, x))
        .sort((x, y) => Math.abs(x.km - p.km) - Math.abs(y.km - p.km))[0];
      if (!q) continue;
      const [a, b] = q.km > p.km ? [p, q] : [q, p];
      const inc = bearing(a, b); // 里程增加的方向
      const travel = angleDiff(inc, label) <= 90 ? inc : (inc + 180) % 360;
      if (angleDiff(travel, label) > 100) continue;
      p.cam.labelBearings = p.cam.labelBearings ?? [label];
      p.cam.bearings = [Math.round(travel)];
      p.cam.bearingSource = 'freeway-km';
      reoriented++;
    }
  }
  return { cameras: out, relocated, reoriented };
}
