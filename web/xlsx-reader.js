/* Browser-only reader for plain, rectangular XLSX question sheets. */
(() => {
  'use strict';
  const MiB = 1024 * 1024;
  const MAX_FILE = 10 * MiB, MAX_TOTAL = 32 * MiB, MAX_XML = 8 * MiB;
  const MAX_ROWS = 10001, MAX_COLS = 128, MAX_CSV = 8 * MiB;
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const invalid = '文件损坏或不是受支持的 XLSX 表格';
  const limits = '表格过大，请拆分文件';
  function requireValue(ok, reason = invalid) {
    if (!ok) throw new Error(reason);
  }

  // Use central directory sizes. Some producers write sizes after the compressed data.
  function openArchive(buffer) {
    requireValue(buffer instanceof ArrayBuffer && buffer.byteLength >= 22);
    requireValue(buffer.byteLength <= MAX_FILE, limits);
    const data = new DataView(buffer);
    const u16 = p => data.getUint16(p, true);
    const u32 = p => data.getUint32(p, true);
    const bytes = (p, n) => new Uint8Array(buffer, p, n);
    requireValue(u32(0) !== 0xe011cfd0, '不支持加密工作簿或旧版 XLS 文件');
    let end = buffer.byteLength - 22;
    const min = Math.max(0, end - 65535);
    for (; end >= min; end--) {
      if (u32(end) === 0x06054b50 && end + 22 + u16(end + 20) === buffer.byteLength) break;
    }
    requireValue(end >= min && !u32(end + 4) && u16(end + 8) === u16(end + 10));
    const count = u16(end + 10), start = u32(end + 16);
    requireValue(start + u32(end + 12) === end);
    requireValue(count <= 512, limits);
    const files = new Map();
    let p = start, total = 0;
    for (let i = 0; i < count; i++) {
      requireValue(p + 46 <= end && u32(p) === 0x02014b50);
      const flags = u16(p + 8), method = u16(p + 10), crc = u32(p + 16);
      const size = u32(p + 20), raw = u32(p + 24), n = u16(p + 28), local = u32(p + 42);
      const name = decoder.decode(bytes(p + 46, n));
      requireValue(!(flags & 1), '不支持加密工作簿');
      requireValue(method === 0 || method === 8, '不支持这种压缩方式');
      requireValue(!files.has(name) && !name.startsWith('/') && !name.split('/').includes('..'));
      requireValue(!/(?:^|\/)(?:vbaProject\.bin|externalLinks\/)/i.test(name), '不支持宏或外部引用');
      requireValue((total += raw) <= MAX_TOTAL, limits);
      requireValue(local + 30 <= start && u32(local) === 0x04034b50);
      requireValue(u16(local + 6) === flags && u16(local + 8) === method);
      const base = local + 30 + u16(local + 26) + u16(local + 28);
      requireValue(base + size <= start && decoder.decode(bytes(local + 30, u16(local + 26))) === name);
      files.set(name, { base, size, raw, method, crc });
      p += 46 + n + u16(p + 30) + u16(p + 32);
    }
    requireValue(p === end && files.has('[Content_Types].xml'));
    async function xml(name) {
      requireValue(files.has(name));
      const { base, size, raw, method, crc } = files.get(name);
      requireValue(raw <= MAX_XML, limits);
      let result = bytes(base, size);
      if (method === 8) {
        let stream;
        try { stream = new DecompressionStream('deflate-raw'); }
        catch { throw new Error('当前浏览器不支持 XLSX 解压'); }
        const reader = new Blob([result]).stream().pipeThrough(stream).getReader();
        result = new Uint8Array(raw);
        let written = 0;
        try {
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            requireValue(written + value.length <= raw, limits);
            result.set(value, written);
            written += value.length;
          }
          requireValue(written === raw);
        } finally {
          await reader.cancel();
        }
      }
      requireValue(result.length === raw);
      // Verify the ZIP checksum before turning a damaged sheet into questions.
      let sum = -1;
      for (const byte of result) {
        sum ^= byte;
        for (let i = 0; i < 8; i++) sum = (sum >>> 1) ^ ((sum & 1) ? 0xedb88320 : 0);
      }
      requireValue((~sum >>> 0) === crc);
      const text = decoder.decode(result);
      requireValue(!/<!DOCTYPE|<!ENTITY|<\?(?!xml\s)|<[^<>]*\s(?:[\w.-]+:)?(?:href|src)\s*=/i.test(text), '不支持外部资源或 XML 声明扩展');
      const doc = new DOMParser().parseFromString(text, 'application/xml');
      requireValue(!doc.getElementsByTagNameNS('*', 'parsererror').length);
      if (name.endsWith('.rels')) {
        for (const rel of all(doc, 'Relationship')) {
          const target = attr(rel, 'Target').trim();
          requireValue(!/^external$/i.test(attr(rel, 'TargetMode').trim()) &&
            !/^(?:[a-z][a-z0-9+.-]*:|\/\/|\\)/i.test(target), '不支持外部引用');
        }
      }
      return doc.documentElement;
    }
    return { files, xml };
  }

  const all = (el, tag) => el.getElementsByTagNameNS('*', tag);
  const first = (el, tag) => all(el, tag)[0];
  const attr = (el, key) => el.getAttribute(key) || '';
  function richText(node) {
    if (!node) return '';
    // Ignore phonetic guides attached by some Chinese/Japanese spreadsheets.
    return Array.from(all(node, 't')).filter(t => ['r', 'si', 'is'].includes(t.parentNode.localName))
      .map(t => t.textContent).join('').replace(/_x([0-9a-f]{4})_/gi, (_, n) => String.fromCharCode(parseInt(n, 16)));
  }

  function asCsv(sheet, strings) {
    requireValue(sheet.localName === 'worksheet' && first(sheet, 'sheetData'), '首张表不是普通工作表');
    requireValue(!first(sheet, 'f'), '首张表有公式，请先粘贴为纯值');
    const rows = all(first(sheet, 'sheetData'), 'row');
    requireValue(rows.length <= MAX_ROWS, limits);
    const lines = [];
    let length = 0, width = 0;
    for (const row of rows) {
      const fields = [];
      for (const cell of all(row, 'c')) {
        const ref = attr(cell, 'r');
        let col = fields.length;
        if (ref) {
          const match = /^([A-Z]+)[1-9]\d*$/.exec(ref);
          requireValue(match);
          col = 0;
          for (const c of match[1]) col = col * 26 + c.charCodeAt(0) - 64;
          col--;
        }
        requireValue(col >= fields.length);
        requireValue(col < MAX_COLS, limits);
        const type = attr(cell, 't');
        let value = first(cell, 'v')?.textContent || '';
        if (type === 's' && value !== '') {
          requireValue(/^\d+$/.test(value) && Number(value) < strings.length);
          value = strings[Number(value)];
        } else if (type === 'inlineStr') value = richText(first(cell, 'is'));
        else if (type === 'b') value = value === '1' ? 'TRUE' : 'FALSE';
        else requireValue(type !== 'e', '工作表含错误值，请先修正');
        const field = /[",\r\n]/.test(value) ? '"' + value.replace(/"/g, '""') + '"' : value;
        length += field.length + col - fields.length + 1;
        requireValue(length <= MAX_CSV, limits);
        fields[col] = field;
      }
      // A missing trailing cell (often 解析) still needs a matching CSV column.
      while (fields.length && !fields[fields.length - 1]?.trim()) fields.pop();
      if (!fields.length) continue;
      if (!width) width = fields.length;
      requireValue(fields.length <= width, '数据列超出表头范围');
      fields.length = width;
      lines.push(fields.join(','));
    }
    requireValue(lines.length > 0, '首张工作表为空');
    return lines.join('\r\n');
  }

  async function toCsv(buffer) {
    try {
      const { files, xml } = openArchive(buffer);
      const book = await xml('xl/workbook.xml');
      const sheet = first(book, 'sheet');
      requireValue(book.localName === 'workbook' && sheet, '找不到首张工作表');
      const id = Array.from(sheet.attributes).find(a => a.localName === 'id')?.value;
      const rels = await xml('xl/_rels/workbook.xml.rels');
      let path;
      for (const rel of all(rels, 'Relationship')) {
        const target = attr(rel, 'Target');
        if (attr(rel, 'Id') === id && attr(rel, 'Type').endsWith('/worksheet')) {
          path = target.startsWith('/') ? target.slice(1) : 'xl/' + target.replace(/^\.\//, '');
        }
      }
      requireValue(/^xl\/worksheets\/[\w.-]+\.xml$/.test(path || ''), '不支持首张表的格式');
      const sheetRels = path.replace('worksheets/', 'worksheets/_rels/') + '.rels';
      for (const file of ['_rels/.rels', sheetRels]) {
        if (files.has(file)) await xml(file);
      }
      const strings = files.has('xl/sharedStrings.xml')
        ? Array.from(all(await xml('xl/sharedStrings.xml'), 'si'), richText) : [];
      return asCsv(await xml(path), strings);
    } catch (err) {
      const reason = err.constructor === Error ? err.message : invalid;
      throw new Error(reason + '。请改用 UTF-8 CSV 文件导入。');
    }
  }

  window.XlsxReader = Object.freeze({ toCsv });
})();
