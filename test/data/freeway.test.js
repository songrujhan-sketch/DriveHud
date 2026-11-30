// 國道測速點校正（src/data/freeway.js），以高公局百公尺里程樁為準。
// 回歸：
// - 2026-11-30 使用者實車回報國3 南下中興一帶不提醒（國3 南向 218.9 公里官方座標在嘉義；
//   國道「往南／往北」是車道名稱，路段走向常偏離正南北超過 45 度）。
// - PR #10 審查：(P1) 依「最接近羅盤標示」選方向會把彎過 90 度的路段車道顛倒（國1 南向 30 公里）；
//   (P1) 直線內插會把彎道上的相機放到路外；(P2) 用十多公里外的點推算彎道方向；
//   (P2) 單側外插選到同里程兩點會得到 Infinity。
// 行車測試的方位一律由里程樁原始座標在測試內獨立算出，不使用校正程式的輸出。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runPipeline } from '../../src/data/pipeline.js';
import { refineFreewayCameras, parseFreewayKm, makeStakeIndex, stakeAt, RELOCATE_KM } from '../../src/data/freeway.js';
import { CONFIG, makeEngine, run, line, alertTypes } from '../engine/helpers.js';

const stakesJson = JSON.parse(readFileSync(new URL('../../data/snapshots/freeway-stakes.json', import.meta.url), 'utf8'));
const stakes = makeStakeIndex(stakesJson);
const csv = readFileSync(new URL('../../data/snapshots/npa7320.csv', import.meta.url), 'utf8');
const raw = runPipeline(csv, CONFIG).cameras;          // 匯入流程本身不校正
const fixed = refineFreewayCameras(raw, stakes).cameras;
const find = (list, addr) => list.find((c) => c.address === addr);

// ---- 測試內獨立計算（不經過 freeway.js）----
const R = (d) => (d * Math.PI) / 180;
function brg(a, b) {
  const y = Math.sin(R(b[1] - a[1])) * Math.cos(R(b[0]));
  const x = Math.cos(R(a[0])) * Math.sin(R(b[0])) - Math.sin(R(a[0])) * Math.cos(R(b[0])) * Math.cos(R(b[1] - a[1]));
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}
function rawStake(road, meter) {
  const r = stakesJson.roads[road];
  const i = r.m.indexOf(meter);
  assert.ok(i >= 0, `${road} ${meter} m 沒有里程樁`);
  return [r.lat[i] / 1e6, r.lon[i] / 1e6];
}
/** 里程 km 處、指定車道的實際行車方向：由前後 100 公尺的里程樁算出，南向／東向＝里程增加 */
function truthHeading(road, km, side) {
  const m = Math.round(km * 10) * 100;
  const inc = brg(rawStake(road, m - 100), rawStake(road, m + 100));
  return side === '南' || side === '東' ? inc : (inc + 180) % 360;
}
const angle = (a, b) => { const d = Math.abs(a - b) % 360; return d > 180 ? 360 - d : d; };

function drive(cam, headingDeg, kmh = 100) {
  const { engine, clock } = makeEngine([cam]);
  return alertTypes(run(engine, clock, line({ heading: headingDeg, mps: kmh / 3.6, startBeforeM: 700, n: 50, c: cam })).events);
}

test('parseFreewayKm：主線、高架、阿拉伯數字路名；非國道回傳 null', () => {
  assert.deepEqual(parseFreewayKm({ city: '國道三號', address: '國道三號南向218.9公里' }), { road: '國3', km: 218.9, side: '南', viaduct: false });
  assert.deepEqual(parseFreewayKm({ city: '國道一號', address: '國道一號汐五高架南向29.5公里' }), { road: '國1', km: 29.5, side: '南', viaduct: true });
  assert.equal(parseFreewayKm({ city: '國道3甲', address: '國道三甲西向3.4公里' }).road, '國3甲');
  assert.equal(parseFreewayKm({ city: '國道五號', address: '國道五號南向18.3公里(雪山隧道科技執法)' }).km, 18.3);
  assert.equal(parseFreewayKm({ city: '臺中市', address: '臺灣大道四段與中工三路口' }), null);
  assert.equal(parseFreewayKm({ city: '國道三號', address: '國道三號彰化系統交流道南北向出口交會處（匝道 5K+514）' }), null);
});

// P1：車道方向依里程增減決定，不依羅盤標示
for (const [addr, road, km, side] of [
  ['國道一號南向30公里', '國1', 30, '南'],
  ['國道一號南向26.8公里', '國1', 26.8, '南'],
  ['國道一號汐五高架南向29.5公里', '國1', 29.5, '南'],
  ['國道三號北向247.1公里', '國3', 247.1, '北'],
  ['國道四號西向23.3公里', '國4', 23.3, '西'],
]) {
  test(`${addr}：方位等於該車道實際走向，順向提醒、逆向不提醒`, () => {
    const truth = truthHeading(road, km, side);
    const c = find(fixed, addr);
    assert.ok(angle(c.bearings[0], truth) <= 10, `校正 ${c.bearings[0]}°，實際 ${truth.toFixed(0)}°`);
    assert.ok(drive(c, truth).includes('APPROACH_ALERT'), '順向應提醒');
    assert.ok(!drive(c, (truth + 180) % 360).includes('APPROACH_ALERT'), '對向不應提醒');
  });
}

test('國1 南向 30 公里：審查指出的顛倒案例，實際約向西（約 273°）', () => {
  const c = find(fixed, '國道一號南向30公里');
  assert.ok(angle(c.bearings[0], 273) <= 10, `得到 ${c.bearings[0]}°`);
});

test('修正前（原始標示「往南」）在國1 南向 30 公里順向行駛不會提醒：重現問題', () => {
  const truth = truthHeading('國1', 30, '南');
  assert.ok(!drive(find(raw, '國道一號南向30公里'), truth).includes('APPROACH_ALERT'));
});

test('同一處南北向兩支相機的校正方位相反', () => {
  const s = find(fixed, '國道一號南向187.5公里'), n = find(fixed, '國道一號北向188公里');
  assert.ok(angle(s.bearings[0], n.bearings[0]) >= 170, `${s.bearings[0]} vs ${n.bearings[0]}`);
});

// P1：座標改用里程樁位置，不在前後相機之間直線內插
test('座標錯誤的點移到里程樁位置：國3 南向 218.9 公里從嘉義移回中興附近', () => {
  const before = find(raw, '國道三號南向218.9公里');
  const after = find(fixed, '國道三號南向218.9公里');
  assert.ok(before.lat < 23.6, '官方座標在嘉義');
  const s = rawStake('國3', 218900);
  assert.ok(Math.abs(after.lat - s[0]) < 1e-4 && Math.abs(after.lon - s[1]) < 1e-4, `移到 ${after.lat}, ${after.lon}`);
  assert.equal(after.positionCorrected, 'freeway-stake');
  assert.equal(after.rawLat, before.lat);
  assert.equal(after.id, before.id, 'id 不變');
  // 在實際位置南下會提醒
  assert.ok(drive(after, truthHeading('國3', 218.9, '南')).includes('APPROACH_ALERT'));
});

test('座標正確（與里程樁差 2 公里內）的點不移動；非國道點完全不動', () => {
  const moved = fixed.filter((c) => c.positionCorrected);
  assert.ok(moved.length >= 8 && moved.length <= 12, `移動 ${moved.length} 點`);
  const ok = find(fixed, '國道三號北向218公里');
  assert.equal(ok.positionCorrected, undefined);
  assert.equal(ok.lat, find(raw, '國道三號北向218公里').lat);
  for (let i = 0; i < raw.length; i++) {
    if (raw[i].city.startsWith('國道')) continue;
    assert.equal(fixed[i], raw[i], '非國道點應是同一個物件');
  }
});

// P2：不外插、不產生非有限值
test('人工資料：同里程南北兩點加上錯誤座標，結果皆為有限值且採用里程樁位置', () => {
  const base = { bidirectional: false, directionKnown: true, limit: 110, roadClass: 'expressway', interval: false, source: 'npa7320', city: '國道三號', region: '', rawDirect: '' };
  const cams = [
    { ...base, id: 'a', address: '國道三號南向8公里', lat: 22.0, lon: 120.0, bearings: [180] },
    { ...base, id: 'b', address: '國道三號南向10公里', ...pos('國3', 10000), bearings: [180] },
    { ...base, id: 'c', address: '國道三號北向10公里', ...pos('國3', 10000), bearings: [0] },
    { ...base, id: 'd', address: '國道三號南向15公里', ...pos('國3', 15000), bearings: [180] },
  ];
  const out = refineFreewayCameras(cams, stakes).cameras;
  for (const c of out) assert.ok(Number.isFinite(c.lat) && Number.isFinite(c.lon) && c.bearings.every(Number.isFinite), c.address);
  const s = rawStake('國3', 8000);
  assert.ok(Math.abs(out[0].lat - s[0]) < 1e-4 && Math.abs(out[0].lon - s[1]) < 1e-4);
  function pos(road, m) { const p = rawStake(road, m); return { lat: p[0], lon: p[1] }; }
});

test('里程超出範圍、里程重複的路段（國4 豐潭延伸段）回傳 null，不猜位置', () => {
  assert.equal(stakeAt(stakes, '國3', 999999), null);
  assert.equal(stakeAt(stakes, '國4', 16800), null);
  assert.equal(stakeAt(stakes, '不存在', 1000), null);
  assert.ok(RELOCATE_KM >= 1);
});

test('沒有里程樁資料時原樣回傳', () => {
  const r = refineFreewayCameras(raw, null);
  assert.equal(r.cameras, raw);
  assert.equal(r.relocated + r.reoriented, 0);
});

test('重複校正結果相同（內建快照已校正、讀出時會再做一次）', () => {
  const again = refineFreewayCameras(fixed, stakes).cameras;
  const norm = (o) => JSON.stringify(o, Object.keys(o).sort());
  assert.ok(again.every((c, i) => norm(c) === norm(fixed[i])));
});

test('內建快照已用里程樁校正', () => {
  const snap = JSON.parse(readFileSync(new URL('../../data/snapshots/cameras.json', import.meta.url), 'utf8'));
  const c = snap.cameras.find((x) => x.address === '國道一號南向30公里');
  assert.equal(c.bearingSource, 'freeway-stake');
  assert.ok(angle(c.bearings[0], truthHeading('國1', 30, '南')) <= 10);
});
