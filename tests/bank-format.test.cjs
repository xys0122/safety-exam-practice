'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { parse, validId, csvTemplate } = require('../web/bank-format.js');

const question = { type: 'single', stem: '2 + 1 等于几？', options: ['2', '3'], answer: 'B' };
const group = { kind: 'case', background: '先有两个，再放一个。', sub_questions: [question] };
const json = (items, options) => parse(JSON.stringify(items), '每周练习.json', options);
const header = '题型,题干,A,B,C,D,E,F,答案,解析';

test('浏览器不依赖 Node、网络或存储，普通脚本加载后可生成、解析模板', () => {
  const browser = { window: {} };
  vm.runInNewContext(readFileSync(require.resolve('../web/bank-format.js'), 'utf8'), browser);
  const api = browser.window.BankFormat;
  assert.ok(api.validId('试卷1'));
  assert.equal(api.parse(api.csvTemplate(), '练习.csv').items.length, 3);
});

test('保留仓库内全部示例 JSON、案例及其编号，解析后可再次导入', () => {
  const catalog = require('../web/banks/catalog.json');
  for (const {file} of catalog) {
    const data = readFileSync(path.join(__dirname, '../web/banks', file), 'utf8');
    const bank = parse('\uFEFF' + data, file);
    assert.deepEqual(bank, JSON.parse(data));
    assert.deepEqual(json(bank), bank);
  }
});

test('题库和题目编号统一校验 Unicode、长度、路径和原型属性', () => {
  for (const id of ['练习_2-a.4', 'é', '𠀀'.repeat(80), 'α', '３号']) assert.ok(validId(id));
  for (const id of [null, true, 42, '', '.', '..', '...', '编号 1', 'a/b', 'a\\b', 'x\n',
    '%2e', '🎲', '题'.repeat(81), 'prototype', ...Object.getOwnPropertyNames(Object.prototype)]) {
    assert.equal(validId(id), false, String(id));
  }
  for (const id of ['__proto__', 'constructor', 'a/b', '题'.repeat(81), 1]) {
    assert.throws(() => json([question], { id }), /题库编号/);
    assert.throws(() => json([{ ...question, id }]), /第 1 条.*题号/);
  }
});

test('解析简化 JSON，覆盖元数据，重新统计题量，文件名不会带入路径', () => {
  const input = { meta: { bank: '旧编号', name: '旧名称', source: '练习', directory_total: 55 },
    items: [{ ...question, options: { B: '3', A: '2' } }, group] };
  const bank = json(input, { id: '练习.01', name: '本周练习' });
  assert.equal(bank.meta.bank, '练习.01');
  assert.equal(bank.meta.name, '本周练习');
  assert.equal(bank.meta.source, '练习');
  assert.equal(bank.meta.directory_total, 2);
  assert.equal(bank.meta.counts.case_subquestions, 1);
  assert.equal(bank.items[0].kind, 'question');
  assert.equal(bank.items[1].type, 'case');
  assert.equal(bank.items[1].sub_questions[0].sub_no, 1);
  const fallback = parse(JSON.stringify([question]), '目录\\周五 练习.JSON');
  assert.equal(fallback.meta.name, '周五 练习');
  assert.equal(fallback.meta.bank, '周五-练习');
  assert.ok(validId(parse(JSON.stringify([question]), 'constructor.json').meta.bank));
});

test('生成的题号对行顺序、解析和文件名稳定，重复题号和案例内部冲突报错', () => {
  const first = json([question, group, question]);
  const second = json([group, { ...question, id: '', explanation: '改了说明' }], { id: '新题库' });
  assert.equal(first.items[0].id, second.items[1].id);
  assert.equal(first.items[1].sub_questions[0].id, second.items[0].sub_questions[0].id);
  assert.notEqual(first.items[0].id, first.items[2].id);
  assert.notEqual(first.items[0].id, json([{ ...question, answer: 'A' }]).items[0].id);
  const fixed = { ...question, id: '固定题号' };
  assert.throws(() => json([fixed, fixed]), /第 2 条.*题号重复/);
  assert.throws(() => json([fixed, { ...group, sub_questions: [fixed] }]), /第 1 小题.*题号重复/);
  assert.throws(() => json([{ ...group, id: fixed.id, sub_questions: [fixed] }]), /题号重复/);
});

test('模板可直接另存，含 BOM、CRLF 和三种题型', () => {
  const template = csvTemplate();
  assert.ok(template.startsWith('\uFEFF' + header + '\r\n'));
  const bank = parse(template, '练习.CSV', { id: '试卷-1', name: '第一卷' });
  assert.equal(bank.meta.bank, '试卷-1');
  assert.equal(bank.meta.name, '第一卷');
  assert.deepEqual(bank.items.map(q => q.type), ['single', 'multi', 'judge']);
  assert.deepEqual(bank.items.map(q => q.answer), [['B'], ['A', 'C'], ['A']]);
  assert.deepEqual(bank.items[2].options, [{ key: 'A', text: '正确' }, { key: 'B', text: '错误' }]);
});

test('CSV 支持空行、英文逗号、转义引号、引号内换行和多选答案', () => {
  const data = '\uFEFF\r\n' + header + '\r\n' +
    '多选题,"第一行,""选择""\r\n第二行","甲,甲",乙,丙,,,,"c,a","解析,\r\n继续"\r\n' +
    ',,,,,,,,,\n\n判断,示例,,,,,,,错,';
  const { items } = parse(data, '练习.csv');
  assert.equal(items.length, 2);
  assert.equal(items[0].stem, '第一行,"选择"\n第二行');
  assert.equal(items[0].explanation, '解析,\n继续');
  assert.equal(items[0].options[0].text, '甲,甲');
  assert.deepEqual(items[0].answer, ['A', 'C']);
  assert.deepEqual(items[1].answer, ['B']);
  assert.equal(items[1].page_no, 2);
});

test('Excel/WPS 粘贴 TSV 保留逗号、引号内制表符、换行和空列', () => {
  const input = header.replaceAll(',', '\t') + '\r\n' +
    '单选\t"甲,乙\r\n选一项"\t"甲\t甲"\t乙\t\t\t\t\tB\t\r\n';
  const bank = parse(input, '粘贴.TSV');
  assert.equal(bank.items[0].stem, '甲,乙\n选一项');
  assert.equal(bank.items[0].options[0].text, '甲\t甲');
  assert.deepEqual(bank.items[0].answer, ['B']);
  assert.throws(() => parse(input + '单选\t一列', '粘贴.tsv'), /TSV 第 4 行.*列数/);
});

test('判断题支持布尔、对错及倒序判断选项，答案不能与选项矛盾', () => {
  const judge = { type: '判断题', stem: '示例', answer: false };
  const bank = json([judge, { ...judge, options: ['错', '对'], answer: '正确' },
    { ...judge, answer: '√' }, { ...judge, answer: ['错误'] }]);
  assert.deepEqual(bank.items.map(q => q.answer), [['B'], ['B'], ['A'], ['B']]);
  assert.throws(() => json([{ ...judge, options: ['对', '正确'] }]), /选项含义重复/);
  assert.throws(() => json([{ ...judge, options: ['甲', '乙'] }]), /不匹配/);
});

test('明确标注为待复核的占位题不补造答案，保留复核说明', () => {
  const pending = { id: '待核-1', needs_review: true, review_reason: '缺少题干' };
  const bank = json([{ ...group, sub_questions: [question, pending] },
    { ...group, needs_review: true, sub_questions: [] }]);
  const sub = bank.items[0].sub_questions[1];
  assert.deepEqual(sub.answer, []);
  assert.equal(sub.needs_review, true);
  assert.equal(sub.review_reason, pending.review_reason);
  assert.equal(bank.meta.counts.case_empty_groups, 1);
  assert.equal(bank.meta.counts.case_subquestions_valid, 1);
  assert.equal(bank.meta.counts.case_subquestions_placeholder, 1);
  assert.throws(() => json([{ ...pending, needs_review: 'false' }]), /布尔值/);
  assert.throws(() => json([{ ...pending, id: 'constructor' }]), /题号/);
});

test('拒绝空文件、损坏的 JSON、乱码、格式不明及不完整的案例', () => {
  assert.throws(() => parse(' \n', '练习.csv'), /为空/);
  assert.throws(() => parse('坏\uFFFD', '练习.csv'), /UTF-8/);
  assert.throws(() => parse('{', '练习.json'), /JSON 格式/);
  assert.throws(() => json({}), /items/);
  assert.throws(() => json({ items: [question], meta: { version: {} } }), /版本/);
  assert.throws(() => json([]), /为空/);
  assert.throws(() => json([null]), /题目须为对象/);
  assert.throws(() => json([{ ...group, background: '' }]), /案例背景/);
  assert.throws(() => json([{ ...group, sub_questions: [] }]), /小题/);
  assert.throws(() => json([{ ...group, sub_questions: [group] }]), /嵌套案例/);
  assert.throws(() => json([{ ...group, sub_questions: [{ ...question, stem: '' }] }]), /第 1 小题.*题干/);
});

test('检查题型、题干、选项、答案和题型约束', () => {
  for (const [changes, message] of [
    [{ type: '其他' }, /题型/], [{ stem: ' ' }, /题干/], [{ options: [] }, /选项/],
    [{ options: ['甲', ' '] }, /选项 B/], [{ options: ['甲', '甲'] }, /重复/],
    [{ options: [{ key: 'A', text: '甲' }, { key: 'A', text: '乙' }] }, /选项编号/],
    [{ answer: '' }, /答案/], [{ answer: ['C'] }, /选项/], [{ answer: 'AB' }, /只能有一个/],
    [{ type: 'multi', answer: ['a', 'A'] }, /重复/], [{ type: 'multi' }, /至少有两个/],
    [{ type: 'multi', answer: 'A,,B' }, /有效答案/],
    [{ type: 'judge', options: ['甲', '乙', '丙'] }, /判断题/],
  ]) assert.throws(() => json([{ ...question, ...changes }]), message);
});

test('CSV 错误定位到原始物理行，不吞掉未闭合的引号或列错位', () => {
  const input = header + '\n单选,"一\n二",甲,乙,,,,,A,\n\n';
  assert.throws(() => parse('题型,题型,A,B,答案\n', '试卷.csv'), /表头/);
  assert.throws(() => parse(header, '试卷.csv'), /为空/);
  for (const [row, reason] of [
    ['单选,示例,甲,乙', /第 5 行.*列数/],
    ['单选,示例,甲,,丙,,,,A,', /第 5 行.*跳号/],
    ['单选,示例,甲,乙,,,,,D,', /第 5 行.*答案/],
    ['单选,"示例,甲,乙,,,,,A,', /第 5 行.*未闭合/],
    ['单选,"示例"字,甲,乙,,,,,A,', /第 5 行.*引号/],
    ['单选,示"例,甲,乙,,,,,A,', /第 5 行.*双引号/],
  ]) assert.throws(() => parse(input + row, '试卷.csv'), reason);
});
