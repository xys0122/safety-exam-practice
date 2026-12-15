'use strict';

const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');
const BankFormat = require('../web/bank-format.js');

// Run the real storage, cloud and import handlers with deterministic I/O.
const html = readFileSync(join(__dirname, '..', 'web', 'index.html'), 'utf8');
function section(from, to) {
  const start = html.indexOf(from);
  const end = html.indexOf(to, start);
  assert.ok(start >= 0 && end > start, '找不到页面逻辑：' + from);
  return html.slice(start, end);
}
const source = [
  "'use strict';",
  section('function defaultBankState(', 'let toastTimer'),
  section('async function cloudPush(', 'function updateSyncHint('),
  section('function gradeAndRecord(', 'function goNextQuestionOrSub('),
  section("document.getElementById('btnCloudPush').addEventListener", "document.getElementById('btnCloudPull').addEventListener"),
  section('// Progress Export / Import', '// Settings toggles'),
  '({app, previewRestore, cloudPull, saveState, gradeAndRecord})',
].join('\n');

function backup(choice) {
  const answer = { chosen: [choice], correct: choice === 'B', ts: choice === 'B' ? 10 : 1 };
  return { banks: { math: { answers: { q1: answer }, wrongs: {}, favorites: {}, lastSeqPage: 1 } } };
}

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

function page() {
  const nodes = {};
  const noop = () => {};
  const get = id => nodes[id] ??= {
    open: id === 'dlgSync',
    showModal() { this.open = true; },
    close() { this.open = false; this.onclose?.(); },
    addEventListener(name, fn) { this['on' + name] = fn; },
    replaceChildren: noop, querySelector: () => ({}), scrollIntoView: noop, classList: { remove: noop },
  };
  const storage = {
    value: JSON.stringify({ ...backup('A'), settings: { syncCode: 'test-sync' } }),
    getItem() { return this.value; },
    setItem(key, value) { this.value = value; },
  };
  const remote = deferred();
  const uploads = [];
  const flow = vm.runInNewContext(source, {
    BankFormat, document: { getElementById: get }, el: noop, localStorage: storage, STORAGE_KEY: 'test',
    apiFetch: async (path, options) => {
      if (options?.method !== 'PUT') return remote.promise;
      uploads.push(JSON.parse(options.body).state.banks);
      return { updated_at: 42 };
    },
    confirm: () => true, setTimeout: fn => fn, clearTimeout: noop, toast: noop,
    renderHome: noop, renderCurrentView: noop, updateSyncHint: noop, updateTopbar: noop,
    activeBankState: () => flow.app.state.banks.math, reportStatEvent: noop, renderPractice: noop,
  });
  const choose = (name, text) => get('fileImportProgress').onchange({
    target: { files: [{ name, text: () => text }] },
  });
  return { ...flow, get, storage, remote, choose, uploads };
}

test('另一标签页恢复记录后，先前排队的自动上传不能覆盖云端进度', () => {
  const { app, storage, saveState, uploads, get } = page();
  app.cloud.available = true;
  app.state.settings.autoSync = true;
  saveState();
  storage.value = JSON.stringify({ ...app.state, ...backup('B') });
  app.syncTimer();
  assert.deepEqual(uploads, []);
  assert.match(get('storageNotice').textContent, /上传/);
});

test('手动上传能发送当前记录，但在另一页面恢复后会停止', async () => {
  const { app, storage, uploads, get } = page();
  get('inputSyncCode').value = app.state.settings.syncCode;
  get('btnCloudPush').onclick();
  await Promise.resolve();
  assert.deepEqual(uploads, [backup('A').banks]);
  storage.value = JSON.stringify({ ...app.state, ...backup('B') });
  get('btnCloudPush').onclick();
  assert.equal(uploads.length, 1);
  assert.deepEqual(JSON.parse(storage.value).banks, backup('B').banks);
});

test('另一标签页在预览前新增的题库不能被旧页面覆盖', () => {
  const { storage, previewRestore } = page();
  const latest = JSON.parse(storage.value);
  latest.banks.english = backup('B').banks.math;
  storage.value = JSON.stringify(latest);
  assert.throws(() => previewRestore({ name: 'old.json' }, backup('A')), /刷新|变化|变更/);
  assert.deepEqual(JSON.parse(storage.value), latest);
});

test('损坏的收藏、作答时间或页码不能作为空记录覆盖本机', () => {
  const { previewRestore, storage } = page();
  const original = storage.value;
  for (const corrupt of [
    bank => { bank.favorites.q1 = 'true'; },
    bank => { bank.answers.q1.ts = -1; },
    bank => { bank.lastSeqPage = 0; },
  ]) {
    const data = backup('B');
    corrupt(data.banks.math);
    assert.throws(() => previewRestore({ name: 'bad.json' }, data), /无效/);
    assert.equal(storage.value, original);
  }
});

test('恢复极大错题次数后再次答错，仍能保存有效的学习记录', () => {
  const { previewRestore, app, storage, get, gradeAndRecord } = page();
  const data = backup('B');
  data.banks.math.wrongs.q1 = Number.MAX_SAFE_INTEGER;
  previewRestore({ name: 'large.json' }, data);
  get('mergeProgress').onclick();
  app.session = { isCustom: false };
  gradeAndRecord({ id: 'q1', answer: ['B'] }, ['A']);
  const saved = JSON.parse(storage.value);
  assert.equal(saved.banks.math.wrongs.q1, Number.MAX_SAFE_INTEGER);
  assert.equal(saved.banks.math.answers.q1.correct, false);
});

test('预览后其他页面修改了进度，确认时保留原数据并提示刷新', () => {
  const { get, storage, previewRestore, saveState } = page();
  previewRestore({ name: 'backup.json' }, backup('B'));
  const latest = JSON.parse(storage.value);
  latest.banks.math.favorites.q1 = true;
  storage.value = JSON.stringify(latest);
  // A late sync may try to save its timestamp before the user confirms.
  saveState(false);
  assert.match(get('storageNotice').textContent, /未保存/);
  get('mergeProgress').onclick();
  assert.deepEqual(JSON.parse(storage.value), latest);
  assert.match(get('restoreError').textContent, /刷新|变化|变更/);
});

test('取消预览不改变练习记录，重复选择同一文件仍可恢复', async () => {
  const { app, choose, get, storage } = page();
  const original = storage.value;
  const data = JSON.stringify(backup('B'));
  await choose('backup.json', data);
  get('cancelRestore').onclick();
  assert.equal(storage.value, original);
  assert.equal(app.state.banks.math.answers.q1.chosen[0], 'A');
  await choose('backup.json', data);
  get('mergeProgress').onclick();
  assert.deepEqual(JSON.parse(storage.value).banks, backup('B').banks);
});

test('保存失败时保留内存和原记录，预览可重试', () => {
  const { app, get, storage, previewRestore } = page();
  const original = storage.value;
  const write = storage.setItem;
  storage.setItem = () => { throw new Error('QuotaExceededError'); };
  previewRestore({ name: 'backup.json' }, backup('B'));
  get('mergeProgress').onclick();
  assert.equal(get('dlgRestore').open, true);
  assert.match(get('restoreError').textContent, /存储空间/);
  assert.equal(storage.value, original);
  assert.equal(app.state.banks.math.answers.q1.chosen[0], 'A');
  storage.setItem = write;
  get('mergeProgress').onclick();
  assert.deepEqual(JSON.parse(storage.value).banks, backup('B').banks);
});

test('恢复后才返回的云端记录不能覆盖刚确认的本机作答', async () => {
  const { app, get, storage, cloudPull, remote, previewRestore } = page();
  const pull = cloudPull();
  previewRestore({ name: 'new.json' }, backup('B'));
  get('replaceProgress').onclick();
  assert.deepEqual(JSON.parse(storage.value).banks, backup('B').banks);
  remote.resolve({ found: true, state: backup('A') });
  await pull;
  assert.equal(app.state.banks.math.answers.q1.chosen[0], 'B');
  assert.deepEqual(JSON.parse(storage.value).banks, backup('B').banks);
});

test('连续选择两个文件时，先选的慢文件不能替换新文件的预览或确认结果', async () => {
  const { choose, get, storage } = page();
  const slow = deferred();
  const first = choose('slow.json', slow.promise);
  await choose('latest.json', JSON.stringify(backup('B')));
  assert.match(get('restoreFile').textContent, /^latest\.json/);
  slow.resolve(JSON.stringify(backup('A')));
  await first;
  assert.match(get('restoreFile').textContent, /^latest\.json/);
  get('replaceProgress').onclick();
  assert.deepEqual(JSON.parse(storage.value).banks, backup('B').banks);
});
