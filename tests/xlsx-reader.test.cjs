// Run the public XLSX API in a fresh browser profile, with no npm dependencies.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { createServer } = require('node:http');
const { once } = require('node:events');
const { existsSync, mkdtempSync, readFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { deflateRawSync } = require('node:zlib');

const chrome = [process.env.CHROME_BIN, '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'].find(p => p && existsSync(p));

// Write minimal ZIP fixtures. Change a declared size to test the decompressed-size guard.
function zip(files, method = 8, short = false) {
  const records = [], directory = [];
  let offset = 0;
  for (const [name, source] of Object.entries(files)) {
    const key = Buffer.from(name), clear = Buffer.from(source);
    const body = method === 8 ? deflateRawSync(clear) : clear;
    let crc = -1;
    for (const b of clear) {
      crc ^= b;
      for (let i = 0; i < 8; ++i) crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
    }
    const local = Buffer.alloc(30), central = Buffer.alloc(46);
    local.writeUInt32LE(0x04034b50);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(~crc >>> 0, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(short ? 1 : clear.length, 22);
    local.writeUInt16LE(key.length, 26);
    central.writeUInt32LE(0x02014b50);
    local.copy(central, 6, 4, 30);
    central.writeUInt32LE(offset, 42);
    records.push(local, key, body);
    directory.push(central, key);
    offset += local.length + key.length + body.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(directory.length / 2, 8);
  end.writeUInt16LE(directory.length / 2, 10);
  end.writeUInt32LE(Buffer.concat(directory).length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...records, ...directory, end]).toString('base64');
}

const worksheet = '<worksheet><sheetData><row>' +
  ['题型', '题干', 'A', 'B', '答案', '解析'].map(v => '<c t="inlineStr"><is><t>'+v+'</t></is></c>').join('') +
  '</row><row><c t="s"><v>0</v></c><c t="s"><v>1</v></c><c><v>2</v></c><c><v>4</v></c>' +
  '<c t="inlineStr"><is><t>B</t></is></c></row>' +
  '<row><c t="inlineStr"><is><t>判断</t></is></c><c t="inlineStr"><is><t>有两个选项</t></is></c>' +
  '<c r="C3"/><c r="E3" t="b"><v>1</v></c><c r="F3" t="inlineStr"><is><t>甲,乙</t></is></c></row>' +
  '</sheetData></worksheet>';
const path = 'xl/worksheets/sheet3.xml';
const book = {
  '[Content_Types].xml': '<Types/>',
  'xl/workbook.xml': '<workbook xmlns:r="urn:rel"><sheets><sheet r:id="a"/><sheet r:id="b"/></sheets></workbook>',
  'xl/_rels/workbook.xml.rels': '<Relationships><Relationship Id="b" Type="x/worksheet" Target="worksheets/sheet1.xml"/>' +
    '<Relationship Id="a" Type="x/worksheet" Target="/xl/worksheets/sheet3.xml"/></Relationships>',
  'xl/worksheets/sheet1.xml': '<worksheet><sheetData/></worksheet>',
  'xl/sharedStrings.xml': '<sst><si><t>单选</t></si><si><r><t>计算,</t></r><r><t>"2+2"\n等于几？</t></r><rPh><t>拼音</t></rPh></si></sst>',
  [path]: worksheet,
};

test('XLSX first sheet, CSV fidelity and rejection paths', { skip: chrome ? false : 'Set CHROME_BIN to a Chrome/Chromium executable' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'xlsx-reader-'));
  let proc, timeout, server;
  try {
    const valid = [zip(book), zip(book, 0)];
    const template = readFileSync(join(__dirname, '..', 'web', 'question-bank-template.xlsx')).toString('base64');
    const invalid = [
      'YWJj', zip({ ...book, [path]: '<!DOCTYPE x>' + worksheet }),
      zip({ ...book, [path]: worksheet.replace('<v>4', '<f>2+2</f><v>4') }),
      zip({ ...book, [path]: '<worksheet><sheetData/></worksheet>' }),
      zip({ ...book, 'xl/worksheets/_rels/sheet3.xml.rels': '<Relationships><Relationship TargetMode="External"/></Relationships>' }),
      zip(book, 8, true), zip(book, 9), zip({ ...book, 'xl/vbaProject.bin': 'x' }),
    ];
    const code = name => readFileSync(join(__dirname, '..', 'web', name), 'utf8');
    const page = `<!doctype html><meta charset="UTF-8"><body><script>
      ${code('xlsx-reader.js')}
      ${code('bank-format.js')}
      (async () => {
        const decode = s => Uint8Array.from(atob(s), c => c.charCodeAt(0)).buffer;
        for (const file of ${JSON.stringify(valid)}) {
          const csv = await XlsxReader.toCsv(decode(file));
          const { items } = BankFormat.parse(csv, 'test.csv');
          if (items.length !== 2 || items[0].stem !== '计算,"2+2"\\n等于几？' ||
              items[0].options[1].text !== '4' || items[0].answer[0] !== 'B' ||
              items[1].answer[0] !== 'A' || items[1].explanation !== '甲,乙') throw Error(csv);
        }
        const sample = await XlsxReader.toCsv(decode(${JSON.stringify(template)}));
        const parsed = BankFormat.parse(sample, 'template.csv');
        const expected = BankFormat.parse(BankFormat.csvTemplate(), 'template.csv');
        if (JSON.stringify(parsed) !== JSON.stringify(expected)) throw Error('Workbook and CSV examples differ');
        const bad = ${JSON.stringify(invalid)}.map(decode);
        bad.push(new ArrayBuffer(11 * 1024 * 1024));
        for (const file of bad) {
          try { await XlsxReader.toCsv(file); throw Error('unexpected success'); }
          catch (err) { if (!err.message.includes('CSV')) throw err; }
        }
        return 'OK';
      })().catch(err => 'FAIL ' + err.stack)
          .then(body => fetch('/result', {method:'POST', body}));
    </script>`;

    // DecompressionStream is asynchronous. Wait for the test page to report
    // completion rather than assuming it has finished at the page load event.
    const result = await new Promise((resolve, reject) => {
      timeout = setTimeout(() => reject(new Error('Browser test timed out')), 30000);
      server = createServer((req, res) => {
        if (req.method === 'GET' && req.url === '/') {
          res.setHeader('Content-Type', 'text/html; charset=utf-8');
          res.end(page);
        } else if (req.method === 'POST' && req.url === '/result') {
          let body = '';
          req.setEncoding('utf8');
          req.on('data', chunk => { body += chunk; });
          req.on('end', () => { res.end(); resolve(body); });
        } else {
          res.writeHead(404).end();
        }
      });
      server.on('error', reject);
      server.listen(0, '127.0.0.1', () => {
        proc = spawn(chrome, ['--headless', '--no-first-run', '--disable-background-networking',
          '--disable-gpu', '--user-data-dir=' + join(dir, 'profile'),
          'http://127.0.0.1:' + server.address().port + '/'], {stdio: 'ignore'});
        proc.on('error', reject);
        proc.once('exit', code => reject(new Error('Chrome exited early: ' + code)));
      });
    });
    assert.equal(result, 'OK');
  } finally {
    clearTimeout(timeout);
    server?.close();
    server?.closeAllConnections();
    if (proc?.pid && proc.exitCode === null && proc.signalCode === null) {
      const exited = once(proc, 'exit');
      proc.kill();
      await exited;
    }
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});
