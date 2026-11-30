// 國道百公尺里程樁 → data/snapshots/freeway-stakes.json（供 src/data/freeway.js 校正國道測速點）
// 來源：交通部高速公路局「國道百公尺里程樁」（data.gov.tw 資料集 95016，KML，含 WGS84 座標）。
// 本 repo 存的是第三方轉成 CSV 的版本（scripts/data/freeway_milestones.csv，取自 github.com/taichi16/freeway-milestone-query，欄位 road,direction,km,milestone,lat,lng,elevation；
// km 單位為公尺）。更新方式：換掉該 CSV 後執行 node scripts/build-freeway-stakes.mjs，再執行 build-snapshot.mjs。
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const src = process.argv[2] || path.join(root, 'scripts', 'data', 'freeway_milestones.csv');
const lines = readFileSync(src, 'utf8').replace(/^﻿/, '').trim().split(/\r?\n/);
const head = lines.shift().split(',');
const col = (n) => { const i = head.indexOf(n); if (i < 0) throw new Error(`缺少欄位 ${n}`); return i; };
const [iRoad, iKm, iLat, iLon] = ['road', 'km', 'lat', 'lng'].map(col);

const roads = {};
for (const line of lines) {
  const f = line.split(',');
  const km = Number(f[iKm]), lat = Number(f[iLat]), lon = Number(f[iLon]);
  if (!Number.isFinite(km) || !Number.isFinite(lat) || !Number.isFinite(lon)) continue;
  (roads[f[iRoad]] ||= []).push([Math.round(km), Math.round(lat * 1e6), Math.round(lon * 1e6)]);
}
// 每條路依里程排序，壓成三個整數陣列（公尺、緯度×1e6、經度×1e6）
const out = { source: 'freeway.gov.tw 國道百公尺里程樁（data.gov.tw 95016）', builtAt: new Date().toISOString().slice(0, 10), roads: {} };
let n = 0;
for (const [road, pts] of Object.entries(roads)) {
  pts.sort((a, b) => a[0] - b[0]);
  out.roads[road] = { m: pts.map((p) => p[0]), lat: pts.map((p) => p[1]), lon: pts.map((p) => p[2]) };
  n += pts.length;
}
writeFileSync(path.join(root, 'data', 'snapshots', 'freeway-stakes.json'), JSON.stringify(out));
console.log(JSON.stringify({ roads: Object.keys(out.roads).length, stakes: n }));
