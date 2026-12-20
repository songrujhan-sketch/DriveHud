// 車款動態載入模組測試：確認清單完整性、預設回退與 Promise 快取行為。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MODELS, getModel, loadModelModule } from '../../src/car/models/index.js?v=1.10.0';

test('MODELS 包含 9 款車且皆具備 load 函式', () => {
  assert.equal(MODELS.length, 9);
  for (const m of MODELS) {
    assert.ok(typeof m.id === 'string' && m.id.length > 0);
    assert.ok(typeof m.displayName === 'string' && m.displayName.length > 0);
    assert.equal(typeof m.load, 'function');
  }
});

test('getModel 找不到時退回第一款（valkyrie）', () => {
  assert.equal(getModel('valkyrie').id, 'valkyrie');
  assert.equal(getModel('non-existent').id, MODELS[0].id);
  assert.equal(getModel().id, MODELS[0].id);
});

test('loadModelModule 按需載入並快取同款車模組', async () => {
  const p1 = loadModelModule('family');
  const p2 = loadModelModule('family');
  assert.equal(p1, p2);
  const mod = await p1;
  assert.equal(typeof mod.build, 'function');
});
