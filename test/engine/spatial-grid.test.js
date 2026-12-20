// 空間格網索引測試：驗證 createSpatialGrid 與線性掃描結果完全一致，且 setCameras 會重建索引。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CONFIG } from '../../config.js?v=1.10.0';
import { createSpatialGrid, SCAN_RADIUS_M } from '../../src/engine/alertEngine.js?v=1.10.0';
import { boundingBox } from '../../src/engine/geo.js?v=1.10.0';
import { cam, line, makeEngine, run } from './helpers.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const snapshot = JSON.parse(await readFile(path.join(root, 'data/snapshots/cameras.json'), 'utf8'));
const cameras = Array.isArray(snapshot) ? snapshot : snapshot.cameras;

test('createSpatialGrid 查詢結果與線性 boundingBox 掃描完全一致', () => {
  const grid = createSpatialGrid(cameras);
  const probes = [
    { name: '台北車站', lat: 25.0478, lon: 121.5170 },
    { name: '台中', lat: 24.1477, lon: 120.6736 },
    { name: '高雄', lat: 22.6273, lon: 120.3014 },
    { name: '花蓮', lat: 23.9872, lon: 121.6015 },
    { name: '國道一號中壢', lat: 24.9600, lon: 121.2200 },
    { name: '格網邊界點', lat: 25.0000, lon: 121.5000 },
  ];

  for (const p of probes) {
    const box = boundingBox(p.lat, p.lon, SCAN_RADIUS_M);
    const linearIds = cameras
      .filter((c) => c.lat >= box.minLat && c.lat <= box.maxLat && c.lon >= box.minLon && c.lon <= box.maxLon)
      .map((c) => c.id)
      .sort();
    const gridIds = grid.queryBox(box)
      .filter((c) => c.lat >= box.minLat && c.lat <= box.maxLat && c.lon >= box.minLon && c.lon <= box.maxLon)
      .map((c) => c.id)
      .sort();
    assert.deepEqual(gridIds, linearIds, `${p.name} 查詢結果不一致`);
  }
});

test('setCameras 更新相機清單時會同步重建空間格網', () => {
  const { engine, clock } = makeEngine([], CONFIG);
  const c = cam({ id: 'cam-dyn-1', bearings: [90], limit: 50, roadClass: 'urban' });

  engine.setCameras([c]);
  const { events } = run(engine, clock, line({ heading: 90, startBeforeM: 350, mps: 15, n: 20, c }));
  assert.equal(events.some((e) => e.type === 'APPROACH_ALERT' && e.camera.id === c.id), true);

  engine.setCameras([]);
  const state = engine.getState();
  assert.equal(state.focus, null);
  assert.deepEqual(state.nearby, []);
});
