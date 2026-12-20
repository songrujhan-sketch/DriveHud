// 雷達狀態文案與區間測速／隧道遮蔽過渡提示測試。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { intervalBadgeText, radarCopy } from '../../src/ui/app.js';

test('intervalBadgeText：依速限與超速狀態回傳精簡徽章文字', () => {
  assert.equal(intervalBadgeText(60, false), '區間測速 · 注意均速');
  assert.equal(intervalBadgeText(60, true), '區間測速 · 請減速');
  assert.equal(intervalBadgeText(null, false), '區間測速');
  assert.equal(intervalBadgeText(null, true), '區間測速 · 請減速');
});

test('radarCopy：測速資料未就緒時優先顯示資料狀態', () => {
  assert.equal(radarCopy('OK', { dataState: 'loading' }).state, '載入測速資料中');
  assert.equal(radarCopy('OK', { dataState: 'empty' }).state, '測速資料未載入');
  assert.equal(radarCopy('OK', { dataState: 'error' }).state, '測速資料未載入');
});

test('radarCopy：通過一般測速點與區間測速點時顯示對應提示', () => {
  const normal = radarCopy('OK', { dataState: 'ready', passedActive: true, passedInterval: null });
  assert.equal(normal.state, '已通過測速點');
  assert.equal(normal.detail, '繼續偵測前方測速點');

  const intervalWithLimit = radarCopy('OK', { dataState: 'ready', passedActive: true, passedInterval: { limit: 70 } });
  assert.equal(intervalWithLimit.state, '已通過測速點');
  assert.match(intervalWithLimit.detail, /70 km\/h/);

  const intervalUnknown = radarCopy('OK', { dataState: 'ready', passedActive: true, passedInterval: { limit: null } });
  assert.equal(intervalUnknown.state, '已通過測速點');
  assert.match(intervalUnknown.detail, /平均車速/);
});

test('radarCopy：隧道或高架下短暫失訊（recentOk）顯示過渡說明', () => {
  const shaded = radarCopy('POOR', { dataState: 'ready', recentOk: true });
  assert.equal(shaded.state, '訊號不佳');
  assert.match(shaded.detail, /隧道或高架遮蔽區/);

  const staleShaded = radarCopy('STALE', { dataState: 'ready', recentOk: true });
  assert.equal(staleShaded.state, '定位資料過期');
  assert.match(staleShaded.detail, /隧道或高架遮蔽區/);

  const coldPoor = radarCopy('POOR', { dataState: 'ready', recentOk: false });
  assert.equal(coldPoor.state, '訊號不佳');
  assert.match(coldPoor.detail, /訊號受遮蔽/);

  assert.equal(radarCopy('OK', { dataState: 'ready' }).state, '偵測中');
  assert.equal(radarCopy('IDLE', { dataState: 'ready' }).state, '待機中');
});
