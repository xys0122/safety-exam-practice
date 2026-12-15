'use strict';

const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');
const BankFormat = require('../web/bank-format.js');

// Run the same functions as the page, without a DOM, storage or network.
const html = readFileSync(join(__dirname, '..', 'web', 'index.html'), 'utf8');
const start = html.indexOf('function defaultBankState(');
const end = html.indexOf('function loadAppState(', start);
assert.ok(start >= 0 && end > start, '未找到页面中的学习记录处理函数');
const { readProgress, planRestore } = vm.runInNewContext(
  "'use strict';\n" + html.slice(start, end) + '\n({ readProgress, planRestore })',
  { BankFormat },
);

const bank = (fields = {}) => ({
  answers: {}, wrongs: {}, favorites: {}, lastSeqPage: 1, ...fields,
});
const answer = (choice, correct, ts) => ({ chosen: [choice], correct, ts });

// Planning a preview must leave both the original data and parsed records untouched.
function freeze(value) {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

function preview(local, incoming) {
  const parse = data => freeze(readProgress(freeze(data)));
  // Copy VM objects back into the test's realm for strict comparisons.
  return structuredClone(planRestore(parse(local), parse(incoming)));
}

test('旧备份中数学为零进度，只有明确替换才清空本地数学记录', () => {
  const math = bank({
    answers: { q1: answer('A', false, 50) },
    wrongs: { q1: 3 }, favorites: { q1: true }, lastSeqPage: 2,
  });
  const english = bank({ answers: { q1: answer('B', true, 40) } });
  const { merged, replaced, rows } = preview({ math, english }, { math: bank() });
  assert.deepEqual(merged, { math, english });
  assert.deepEqual(replaced, { math: bank(), english });
  assert.deepEqual(rows, [{
    id: 'math',
    local: { answers: 1, wrongs: 1, favorites: 1, page: 2 },
    incoming: { answers: 0, wrongs: 0, favorites: 0, page: 1 },
    conflicts: 0,
  }]);
});

test('逐题比较时间，平局保留本地，预览只统计选项或正误冲突', () => {
  const local = bank({
    answers: {
      old: answer('A', false, 20), recent: answer('A', false, 10),
      tied: answer('C', false, 20), same: answer('A', true, 10),
      localOnly: answer('B', true, 10),
    },
    wrongs: { old: 3, recent: 1, localOnly: 1 },
    favorites: { old: true, same: true }, lastSeqPage: 4,
  });
  const backup = bank({
    answers: {
      old: answer('B', false, 10), recent: answer('A', true, 20),
      tied: answer('D', true, 20), same: answer('A', true, 20),
      backupOnly: answer('C', false, 10),
    },
    wrongs: { old: 1, recent: 4, backupOnly: 2 },
    favorites: { recent: true, same: true }, lastSeqPage: 8,
  });
  const { merged, replaced, rows } = preview({ math: local }, { math: backup });
  assert.deepEqual(merged.math, {
    answers: {
      old: local.answers.old, recent: backup.answers.recent,
      tied: local.answers.tied, same: backup.answers.same,
      localOnly: local.answers.localOnly, backupOnly: backup.answers.backupOnly,
    },
    wrongs: { old: 3, recent: 4, localOnly: 1, backupOnly: 2 },
    favorites: { old: true, recent: true, same: true }, lastSeqPage: 8,
  });
  assert.deepEqual(replaced.math, backup);
  assert.equal(rows[0].conflicts, 3);
  assert.equal(rows[0].incoming.wrongs, 3);
  assert.equal(rows[0].incoming.page, 8);
  assert.deepEqual(preview(merged, { math: backup }).merged, merged);
});

test('多选题仅作答顺序不同不算冲突，也不应原地重排备份答案', () => {
  const local = bank({ answers: { q1: { chosen: ['A', 'C'], correct: true, ts: 10 } } });
  const backup = bank({ answers: { q1: { chosen: ['C', 'A'], correct: true, ts: 20 } } });
  const { merged, replaced, rows } = preview({ math: local }, { math: backup });
  assert.equal(rows[0].conflicts, 0);
  assert.deepEqual(merged.math, backup);
  assert.deepEqual(replaced.math, backup);
});

test('同题号按题库隔离，尚未导入题目的新库也可先恢复进度', () => {
  const math = bank({ answers: { q1: answer('A', false, 30) } });
  const english = bank({ answers: { q1: answer('B', true, 20) } });
  const geography = bank({ answers: { q1: answer('C', false, 10) }, favorites: { q1: true } });
  const { merged, replaced, rows } = preview({ math, english }, {
    math: bank({ answers: { q1: answer('D', true, 10) } }),
    english, 地理: geography,
  });
  assert.deepEqual(merged, { math, english, 地理: geography });
  assert.deepEqual(replaced.地理, geography);
  assert.deepEqual(replaced.english, english);
  assert.deepEqual(Object.fromEntries(rows.map(r => [r.id, r.conflicts])), {
    math: 1, english: 0, 地理: 0,
  });
  assert.deepEqual(preview({}, { 地理: geography }).merged, { 地理: geography });
});

test('旧记录缺时间戳和页码时使用默认值，不携带额外字段', () => {
  const legacy = {
    C2: {
      answers: { q1: { chosen: ['B'], correct: true, extra: 'ignored' } },
      wrongs: { q1: 0 }, favorites: { q1: true }, extra: 'ignored',
    },
  };
  const local = bank({ answers: { q1: answer('A', false, 0) }, lastSeqPage: 9 });
  const { merged, replaced } = preview({ C2: local }, legacy);
  assert.deepEqual(merged.C2, { ...local, favorites: { q1: true } });
  assert.deepEqual(replaced.C2, bank({
    answers: { q1: answer('B', true, 0) }, favorites: { q1: true },
  }));
});

test('拒绝没有任何题库的备份和包含损坏记录的多库备份', () => {
  const local = { math: bank({ favorites: { q1: true } }) };
  assert.throws(() => preview(local, {}), /学习记录|题库|为空/);
  for (const invalid of [
    bank({ answers: { q1: { chosen: ['A', 'A'], correct: true } } }),
    bank({ wrongs: { q1: -1 } }),
    bank({ favorites: { constructor: true } }),
    { answers: {} },
  ]) {
    assert.throws(() => preview(local, { math: bank(), english: invalid }), /答题|错题|题号|收藏/);
  }
});
