// 國道測速點校正（src/data/freeway.js）。
// 回歸：國3 南下經中興一帶的測速點不提醒（2026-11-30 使用者實車回報）。
// 原因一：「南向218.9公里」官方座標落在嘉義；原因二：國道「往南／往北」是車道名稱，
// 路段走向常偏離正南北 50～90 度，超過 45 度容忍角就被判為方向不明。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runPipeline } from '../../src/data/pipeline.js';
import { refineFreewayCameras, parseFreewayKm } from '../../src/data/freeway.js';
import { CONFIG, makeEngine, run, line, alertTypes } from '../engine/helpers.js';

const csv = readFileSync(new URL('../../data/snapshots/npa7320.csv', import.meta.url), 'utf8');
const raw = (() => {
  // 只做到 validate，不經過國道校正，作為「修正前」的對照
  const r = runPipeline(csv, CONFIG);
  return r.cameras.map((c) => ({
    ...c,
    lat: c.rawLat ?? c.lat, lon: c.rawLon ?? c.lon,
    bearings: c.labelBearings ?? c.bearings,
    rawLat: undefined, rawLon: undefined, labelBearings: undefined, positionCorrected: undefined, bearingSource: undefined,
  }));
})();
const fixed = runPipeline(csv, CONFIG).cameras;
const find = (list, addr) => list.find((c) => c.address === addr);

test('parseFreewayKm：主線、高架分開；非國道回傳 null', () => {
  assert.deepEqual(parseFreewayKm({ city: '國道三號', address: '國道三號南向218.9公里' }), { road: '國道三號', km: 218.9, side: '南' });
  assert.equal(parseFreewayKm({ city: '國道一號', address: '國道一號汐五高架北向16公里' }).road, '國道一號汐五高架');
  assert.equal(parseFreewayKm({ city: '國道五號', address: '國道五號南向18.3公里(雪山隧道科技執法)' }).km, 18.3);
  assert.equal(parseFreewayKm({ city: '臺中市', address: '臺灣大道四段與中工三路口' }), null);
});

test('座標錯誤的國道點依里程內插：國3 南向 218.9 公里從嘉義移回南投', () => {
  const before = find(raw, '國道三號南向218.9公里');
  const after = find(fixed, '國道三號南向218.9公里');
  assert.ok(before.lat < 23.6, '官方座標在嘉義');
  assert.ok(Math.abs(after.lat - 23.993) < 0.01 && Math.abs(after.lon - 120.653) < 0.01, `移到 ${after.lat}, ${after.lon}`);
  assert.equal(after.positionCorrected, 'freeway-km');
  assert.equal(after.rawLat, before.lat);
  assert.equal(after.id, before.id, 'id 不變');
});

test('座標正確的點不被移動，非國道點完全不動', () => {
  const ok = find(fixed, '國道三號北向218公里');
  assert.equal(ok.positionCorrected, undefined);
  assert.equal(ok.lat, find(raw, '國道三號北向218公里').lat);
  const city = fixed.filter((c) => !c.city.startsWith('國道'));
  const cityRaw = raw.filter((c) => !c.city.startsWith('國道'));
  assert.equal(city.length, cityRaw.length);
  for (let i = 0; i < city.length; i++) {
    assert.equal(city[i].lat, cityRaw[i].lat);
    assert.deepEqual(city[i].bearings, cityRaw[i].bearings);
  }
});

test('國道方位改用路段實際走向，且與標示方向同側', () => {
  const c = find(fixed, '國道三號北向247.1公里'); // 此段國3 幾乎東西向
  assert.deepEqual(c.labelBearings, [0]);
  assert.ok(Math.abs(c.bearings[0] - 87) <= 5, `得到 ${c.bearings[0]}`);
  for (const x of fixed.filter((y) => y.bearingSource === 'freeway-km')) {
    const d = Math.abs(((x.bearings[0] - x.labelBearings[0] + 540) % 360) - 180);
    assert.ok(d < 100, `${x.address} 校正後方位 ${x.bearings[0]} 與標示 ${x.labelBearings[0]} 不同側`);
  }
  assert.ok(fixed.filter((y) => y.bearingSource === 'freeway-km').length >= 150);
});

test('重複校正結果相同（IndexedDB 舊資料讀出時會再做一次）', () => {
  const again = refineFreewayCameras(fixed).cameras;
  const norm = (o) => JSON.stringify(o, Object.keys(o).sort());
  assert.ok(again.every((c, i) => norm(c) === norm(fixed[i])));
});

// ---- 引擎層：沿實際路段走向開過去 ----
function drive(cameras, address, headingDeg, kmh = 100) {
  const c = find(cameras, address);
  const { engine, clock } = makeEngine([c]);
  return alertTypes(run(engine, clock, line({ heading: headingDeg, mps: kmh / 3.6, startBeforeM: 700, n: 50, c })).events);
}

test('國3 北向 247.1 公里（路段向東）：修正前不提醒，修正後提醒；反向車道不提醒', () => {
  const heading = find(fixed, '國道三號北向247.1公里').bearings[0];
  assert.ok(!drive(raw, '國道三號北向247.1公里', heading).includes('APPROACH_ALERT'), '修正前不會提醒（重現問題）');
  assert.ok(drive(fixed, '國道三號北向247.1公里', heading).includes('APPROACH_ALERT'));
  assert.ok(!drive(fixed, '國道三號北向247.1公里', (heading + 180) % 360).includes('APPROACH_ALERT'));
});

test('國3 南向 218.9 公里：在實際位置南下會提醒，北上不提醒', () => {
  const heading = find(fixed, '國道三號南向218.9公里').bearings[0];
  assert.ok(drive(fixed, '國道三號南向218.9公里', heading).includes('APPROACH_ALERT'));
  assert.ok(!drive(fixed, '國道三號南向218.9公里', (heading + 180) % 360).includes('APPROACH_ALERT'));
});
