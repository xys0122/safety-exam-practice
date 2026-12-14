// Shared by the web app, the standalone HTML file and the Node tests.
(function () {
  'use strict';

  const KEYS = 'ABCDEF';
  const HEADER = ['题型', '题干', ...KEYS, '答案', '解析'];
  const TYPES = new Map([
    ['单选', 'single'], ['单选题', 'single'], ['single', 'single'],
    ['多选', 'multi'], ['多选题', 'multi'], ['multi', 'multi'],
    ['判断', 'judge'], ['判断题', 'judge'], ['judge', 'judge'],
  ]);

  function validId(id) {
    return typeof id === 'string' && /^[\p{L}\p{N}._-]{1,80}$/u.test(id) &&
      !/^\.+$/.test(id) && !(id in Object.prototype) && id !== 'prototype';
  }

  function check(ok, message) {
    if (!ok) throw new Error(message);
  }

  function record(x) {
    return x !== null && typeof x === 'object' && !Array.isArray(x);
  }

  function text(value, field, optional = false) {
    if (value == null && optional) return '';
    check(typeof value === 'string' && (optional || value.trim()), field + '须填写文字');
    return value.trim();
  }

  function csvTemplate() {
    return '\uFEFF' + [
      HEADER,
      ['单选', '一周有几天？', '5 天', '7 天', '9 天', '', '', '', 'B', '一周有七天。'],
      ['多选', '哪些是偶数？', '2', '3', '4', '5', '', '', 'AC', '2 和 4 都是偶数。'],
      ['判断', '一年有 12 个月。', '', '', '', '', '', '', '对', '一年有十二个月。'],
    ].map(row => row.join(',')).join('\r\n') + '\r\n';
  }

  // Retain physical line numbers even when a quoted Excel cell spans lines.
  function tableRows(input, delimiter, format) {
    const rows = [];
    let row = [], value = '', quoted = false, closed = false, start = 1, line = 1;
    input = input.replace(/\r\n?/g, '\n') + '\n';
    for (let i = 0; i < input.length; i++) {
      const c = input[i];
      if (quoted) {
        if (c === '"' && input[i + 1] === '"') { value += '"'; i++; }
        else if (c === '"') { quoted = false; closed = true; }
        else {
          value += c;
          if (c === '\n') line++;
        }
      } else if (c === delimiter || c === '\n') {
        row.push(value.trim());
        value = '';
        closed = false;
        if (c === '\n') {
          if (row.some(Boolean)) rows.push({ cells: row, line: start });
          row = [];
          start = ++line;
        }
      } else if (closed) {
        check(/\s/.test(c), format + ' 第 ' + line + ' 行引号后应为分隔符或换行');
      } else if (c === '"') {
        check(!value.trim(), format + ' 第 ' + line + ' 行的双引号位置不正确');
        quoted = true;
        value = '';
      } else value += c;
    }
    check(!quoted, format + ' 第 ' + start + ' 行有未闭合的双引号');
    return rows;
  }

  function tableBank(input, format) {
    const [first, ...rows] = tableRows(input, format === 'TSV' ? '\t' : ',', format);
    const headers = (first?.cells || []).map(h => h.toUpperCase());
    check(new Set(headers).size === headers.length && headers.every(h => HEADER.includes(h)) &&
      ['题型', '题干', 'A', 'B', '答案'].every(h => headers.includes(h)),
      format + ' 表头缺失、重复或不支持，请使用模板表头“' + HEADER.join('、') + '”');
    const items = rows.map(({ cells, line }) => {
      check(cells.length === headers.length,
        format + ' 第 ' + line + ' 行列数与表头不一致，单元格内含分隔符时请加双引号');
      const row = Object.fromEntries(headers.map((name, i) => [name, cells[i]]));
      const options = [...KEYS].filter(key => row[key]).map(key => ({ key, text: row[key] }));
      return { type: row.题型, stem: row.题干, options, answer: row.答案, explanation: row.解析 };
    });
    return { items, lines: rows.map(row => row.line) };
  }

  function jsonBank(input) {
    let data;
    try { data = JSON.parse(input); }
    catch { throw new Error('JSON 格式有误，请检查双引号、逗号和括号'); }
    if (Array.isArray(data)) return { items: data };
    check(record(data) && Array.isArray(data.items), 'JSON 须为题目数组或包含 items 数组的对象');
    check(data.meta === undefined || record(data.meta), '题库信息 meta 须为对象');
    return { items: data.items, meta: data.meta };
  }

  function truth(value) {
    if (/^(对|正确|是|√|✓|true)$/i.test(value)) return true;
    if (/^(错|错误|否|×|✗|false)$/i.test(value)) return false;
    return null;
  }

  function readOptions(raw, type, where, review) {
    if (record(raw)) raw = Object.keys(raw).sort().map(key => ({ key, text: raw[key] }));
    if (raw == null) raw = [];
    check(Array.isArray(raw), where + '选项须为数组或字母对应的文字');
    if (type === 'judge' && !raw.length && !review) raw = ['正确', '错误'];
    check(raw.length <= KEYS.length && (review || raw.length >= 2), where + '须有 2 至 6 个选项');
    const options = raw.map((option, i) => {
      if (typeof option === 'string') option = { key: KEYS[i], text: option };
      check(record(option), where + '第 ' + (i + 1) + ' 个选项格式错误');
      const key = text(option.key, where + '选项编号').toUpperCase();
      check(key === KEYS[i], where + '选项编号应从 A 开始连续排列，不能重复或跳号');
      return { key, text: text(option.text, where + '选项 ' + key) };
    });
    check(new Set(options.map(o => o.text)).size === options.length, where + '选项文字重复');
    if (type === 'judge' && options.length) {
      check(options.length === 2, where + '判断题只能有 A、B 两个选项');
      const [a, b] = options.map(o => truth(o.text));
      check(a === null || a !== b, where + '判断题选项含义重复');
    }
    return options;
  }

  function readAnswer(raw, type, options, where, review) {
    if (review && (raw == null || raw === '' || (Array.isArray(raw) && !raw.length))) return [];
    if (Array.isArray(raw) && raw.length === 1) raw = raw[0];
    if (type === 'judge' && (typeof raw === 'boolean' || typeof raw === 'string')) {
      const expected = typeof raw === 'boolean' ? raw : truth(raw.trim());
      if (expected !== null) {
        const match = options.find(o => truth(o.text) === expected);
        check(match, where + '判断题答案与选项不匹配，请用 A 或 B 标注答案');
        raw = match.key;
      }
    }
    if (typeof raw === 'string') {
      const value = raw.trim().toUpperCase();
      check(/^[A-F](?:\s*(?:[,，、;；]\s*)?[A-F])*$/.test(value), where + '请填写有效答案，如 A 或 AC');
      raw = value.match(/[A-F]/g);
    }
    check(Array.isArray(raw) && raw.length, where + '缺少答案');
    const answer = raw.map(key => text(key, where + '答案').toUpperCase());
    check(answer.every(key => options.some(o => o.key === key)), where + '答案必须对应已有选项');
    check(new Set(answer).size === answer.length, where + '答案含重复选项');
    check(type === 'multi' ? answer.length >= 2 : answer.length === 1,
      where + (type === 'multi' ? '多选题至少有两个正确答案' : '单选题或判断题只能有一个答案'));
    return answer.sort();
  }

  // FNV-1a keeps generated IDs stable when rows are reordered or explanations change.
  function fingerprint(value) {
    const str = JSON.stringify(value);
    let n = 2166136261;
    for (let i = 0; i < str.length; i++) n = Math.imul(n ^ str.charCodeAt(i), 16777619);
    return 'q-' + (n >>> 0).toString(16).padStart(8, '0');
  }

  function parse(input, filename = '', options = {}) {
    check(typeof input === 'string' && input.trim(), '题库为空，请提供有题目的 JSON、CSV 或 TSV');
    check(!input.includes('\uFFFD'), '请将文件另存为 UTF-8 编码后重试');
    input = input.replace(/^\uFEFF/, '');
    const file = String(filename).split(/[\\/]/).pop();
    const title = file.replace(/\.(csv|tsv|json)$/i, '').trim() || '本地题库';
    const format = file.match(/\.(csv|tsv|json)$/i)?.[1].toUpperCase() ||
      (/^\s*[\[{]/.test(input) ? 'JSON' : 'CSV');
    const { items, lines, meta = {} } = format === 'JSON' ? jsonBank(input) : tableBank(input, format);
    check(items.length, '题库为空，请至少填写一道题');
    const fallback = [...title.replace(/[^\p{L}\p{N}._-]+/gu, '-')].slice(0, 80).join('');
    const bank = options.id ?? meta.bank ?? (validId(fallback) ? fallback : '本地题库');
    check(validId(bank), '题库编号应为 1 至 80 个字母、数字、点、短横线或下划线，不能是纯点或保留名');
    const name = text(options.name ?? meta.name ?? title, '题库名称');

    const used = new Set();
    const serial = new Map();
    function assignId(id, content, where) {
      if (id == null || id === '') {
        const base = fingerprint(content);
        let i = serial.get(base) || 0;
        do { id = ++i === 1 ? base : base + '-' + i; } while (used.has(id));
        serial.set(base, i);
      }
      check(validId(id), where + '题号无效，请用 1 至 80 个字母、数字、点、短横线或下划线，不能是纯点或保留名');
      check(!used.has(id), where + '题号重复，请为每道题和案例小题设置不同的编号');
      used.add(id);
      return id;
    }

    function reviewFields(q, where) {
      check(record(q), where + '题目须为对象');
      check(q.needs_review === undefined || typeof q.needs_review === 'boolean', where + 'needs_review 须为布尔值');
      const fields = { needs_review: q.needs_review === true };
      if (q.review_reason != null) fields.review_reason = text(q.review_reason, where + '复核原因', true);
      if (q.sha256 != null) fields.sha256 = text(q.sha256, where + '摘要', true);
      return fields;
    }

    function question(q, where, parent = '') {
      const review = reviewFields(q, where);
      check((q.kind === undefined || q.kind === 'question') && q.sub_questions === undefined,
        where + '题目类型有误，案例中不能再嵌套案例');
      const key = text(q.type, where + '题型', review.needs_review).toLowerCase();
      const type = TYPES.get(key) || (review.needs_review && (!key || key === 'unknown') ? 'unknown' : null);
      check(type, where + '题型仅支持单选、多选、判断');
      const stem = text(q.stem, where + '题干', review.needs_review);
      const options = readOptions(q.options, type, where, review.needs_review);
      const answer = readAnswer(q.answer, type, options, where, review.needs_review);
      const explanation = text(q.explanation, where + '解析', true);
      const id = assignId(q.id, [parent, type, stem, options, answer], where);
      return { id, type, stem, options, answer, explanation, ...review };
    }

    const result = items.map((q, i) => {
      const where = lines ? format + ' 第 ' + lines[i] + ' 行，' : '第 ' + (i + 1) + ' 条，';
      const page_no = i + 1;
      if (q?.kind !== 'case' && q?.type !== 'case') {
        return { kind: 'question', page_no, ...question(q, where) };
      }
      const review = reviewFields(q, where);
      check((q.kind || 'case') === 'case' && (q.type || 'case') === 'case', where + '案例题型与 kind 不一致');
      const background = text(q.background, where + '案例背景', review.needs_review);
      check(Array.isArray(q.sub_questions) && (q.sub_questions.length || review.needs_review),
        where + '案例须有小题数组 sub_questions，且至少有一道小题');
      const id = assignId(q.id, ['case', background], where);
      const sub_questions = q.sub_questions.map((sub, j) => ({
        sub_no: j + 1, ...question(sub, where + '第 ' + (j + 1) + ' 小题，', id),
      }));
      return { id, page_no, kind: 'case', type: 'case', background, sub_questions, ...review };
    });

    const counts = { single: 0, multi: 0, judge: 0, case_groups: 0, case_empty_groups: 0,
      case_subquestions: 0, case_subquestions_valid: 0, case_subquestions_placeholder: 0 };
    for (const item of result) {
      if (item.kind === 'case') {
        counts.case_groups++;
        if (!item.sub_questions.length) counts.case_empty_groups++;
        for (const sub of item.sub_questions) {
          counts.case_subquestions++;
          if (sub.needs_review) counts.case_subquestions_placeholder++;
          else counts.case_subquestions_valid++;
        }
      } else if (item.type !== 'unknown') counts[item.type]++;
    }
    const source = text(meta.source, '题库来源', true) || '本地导入';
    const info = { bank, name, source, directory_total: result.length, counts };
    if (meta.version != null) {
      check(typeof meta.version === 'string' || Number.isFinite(meta.version), '题库版本须为文字或数字');
      info.version = meta.version;
    }
    return { meta: info, items: result };
  }

  const api = Object.freeze({ parse, validId, csvTemplate });
  if (typeof window !== 'undefined') window.BankFormat = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
