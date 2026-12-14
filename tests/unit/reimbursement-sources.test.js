import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { parseInvoiceDocument, suggestAttachmentLinks } from '../../dist/main/reimbursement/invoice-parse.js';
import { buildFillExpenses } from '../../dist/main/reimbursement/batch.js';
import { importPdfSources, IMPORT_LIMITS, verifiedPdf } from '../../dist/main/reimbursement/sources.js';
import { readPdfPages, renderPdfPage } from '../../dist/main/reimbursement/pdf.js';
import { pdfWithText, pdfWithTextPages, railText, supportText, taxiText, reimbursementFiles, writeZip } from '../fixtures/reimbursement-files.js';

async function directory(t) {
  const cache = resolve('.cache');
  await mkdir(cache, { recursive: true });
  const folder = await mkdtemp(join(cache, 'reimb-source-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const stage = join(folder, 'stage');
  await mkdir(stage);
  return { folder, stage };
}

test('直接 PDF 与含中文目录的 ZIP 共用原件字节，同内容合并并可渲染原页', async (t) => {
  const { folder, stage } = await directory(t);
  const fixture = await reimbursementFiles(folder);
  const text = [];
  const { sources, issues } = await importPdfSources([fixture.direct, fixture.zip], stage, async (source) => {
    text.push((await readPdfPages(source))[0].text);
  }, () => {});
  assert.equal(sources.length, 3);
  assert.equal(issues.length, 1);
  assert.equal(issues[0].kind, 'skipped');
  assert.equal(sources[0].locations.length, 2);
  assert.match(sources[1].locations[0], /交通\/网约车\.pdf/u);
  assert.match(text[0], /乘车日期/u);
  assert.match(text[1], /网约车/u);
  assert.deepEqual(await verifiedPdf(sources[1]), fixture.bundledTaxi);
  const image = await renderPdfPage(sources[0], 1);
  assert.equal(image.pages, 1);
  assert.equal(Buffer.from(image.png, 'base64').subarray(1, 4).toString('ascii'), 'PNG');
  await writeFile(sources[0].path, fixture.bundledTaxi);
  await assert.rejects(verifiedPdf(sources[0]), /缓存不可用/u);
});

test('铁路电子客票按票面位置读取票价、车次和乘坐日期', async (t) => {
  const { folder, stage } = await directory(t);
  const file = join(folder, '铁路电子客票合成.pdf');
  const header = railText.slice(0, 3);
  const inconsistentFare = [...railText.slice(0, 4), '票价：¥251.00', '票价：¥209.00'];
  await writeFile(file, pdfWithTextPages([
    [...header,
      ['上海虹桥站', 560, 325], ['G123', 240, 325], ['北京南 站', 40, 325], ['2026年11月21日 19:05开', 40, 280],
      ['票价：', 40, 225], ['其他说明', 40, 165], ['￥', 97, 225], ['251.00', 116, 225]],
    [...header,
      ['AB', 560, 325], ['G456', 220, 325], ['02', 660, 325],
      ['北京南', 560, 307], ['上海虹桥', 40, 307],
      ['2026年11月22日', 40, 280], ['07:18开', 420, 280],
      ['票价：￥209.00', 40, 225]],
    inconsistentFare,
    [...header, 'G123', '出发站：北京南站', ['票价：', 40, 170], ['￥688.00', 580, 170]],
    [...railText, '出发站：天津站'],
    [...railText.slice(0, 5), '发站：北京南站站 到站：雄安', '到达时间：2026-11-22 00:15'],
  ]));
  const { sources, issues } = await importPdfSources([file], stage, async () => {}, () => {});
  assert.deepEqual(issues, []);
  const pages = await readPdfPages(sources[0]);
  assert.doesNotMatch(pages[0].text.normalize('NFKC').replace(/\s/gu, ''), /票价:¥251/u);
  assert.match(pages[1].text.replace(/\s/gu, ''), /ABG45602/u);
  const [reordered, glued, ambiguous, unpaired, disputedRoute, labeled] = parseInvoiceDocument(pages, sources[0].id);
  assert.deepEqual([reordered.fields.amount, reordered.fields.minor, reordered.fields.travelStart], ['251.00', '火车票', '2026-11-21']);
  assert.equal(reordered.fields.summary, '北京南站-上海虹桥站');
  assert.deepEqual([glued.fields.amount, glued.fields.minor, glued.fields.travelStart], ['209.00', '火车票', '2026-11-22']);
  assert.equal(glued.fields.summary, '上海虹桥站-北京南站');
  assert.equal(ambiguous.fields.amount, '');
  assert.match(ambiguous.warnings.join(' '), /存在不同金额/u);
  assert.equal(unpaired.fields.amount, '');
  for (const record of [unpaired, disputedRoute]) {
    assert.equal(record.fields.summary, '');
    assert.match(record.warnings.join(' '), /起讫站.*补录/u);
  }
  assert.equal(disputedRoute.fields.amount, '320.50');
  assert.equal(labeled.fields.summary, '北京南站-雄安站');
  assert.equal(labeled.fields.travelEnd, '2026-11-22');
  assert.equal(labeled.rail.departureTime, '09:30');
});

test('出租车消费日期经 PDF 提取后保留单日，带时分的日期不与下一行数字拼接', async (t) => {
  const { folder, stage } = await directory(t);
  const file = join(folder, '出租车电子票合成.pdf');
  const header = taxiText.slice(0, 2);
  // Each page: a real extraction of one ticket face layout.
  //   1  label, date and clock split into separately positioned text runs
  //   2  a date whose next line starts with digits (an amount column)
  //   3  a range whose end omits the year
  await writeFile(file, pdfWithTextPages([
    [...header,
      ['用车日期：2026年11月21日', 40, 455], ['09:30', 260, 455],
      ['开票日期：2026年11月23日', 40, 400], ['网约车 客运服务', 40, 345],
      ['合计 ¥56.20 ¥0.00', 40, 290], ['价税合计（小写）¥56.20', 40, 235]],
    [...header,
      ['消费日期：2026-11-21', 40, 455], ['12345678.00', 40, 400],
      ['开票日期：2026年11月23日', 40, 345], ['网约车 客运服务', 40, 290],
      ['合计 ¥56.20 ¥0.00', 40, 235], ['价税合计（小写）¥56.20', 40, 180]],
    [...header,
      ['用车日期：2026年11月21日至11月22日', 40, 455],
      ['开票日期：2026年11月23日', 40, 400], ['网约车 客运服务', 40, 345],
      ['合计 ¥56.20 ¥0.00', 40, 290], ['价税合计（小写）¥56.20', 40, 235]],
  ]));
  const { sources, issues } = await importPdfSources([file], stage, async () => {}, () => {});
  assert.deepEqual(issues, []);
  const records = parseInvoiceDocument(await readPdfPages(sources[0]), sources[0].id);
  assert.deepEqual(records.map(({ fields: { category, travelStart, invoiceDate, date } }) =>
    [category, travelStart, invoiceDate]), [
    ['出租车电子票', '2026-11-21', '2026-11-23'],
    ['出租车电子票', '2026-11-21', '2026-11-23'],
    ['出租车电子票', '', '2026-11-23'],
  ]);
  for (const record of records) record.status = 'reviewed';
  assert.deepEqual(buildFillExpenses(records).map(({ sortDate }) => sortDate), [
    { date: '2026-11-21', source: '消费日期' },
    { date: '2026-11-21', source: '消费日期' },
    { date: '2026-11-23', source: '开票日期' },
  ]);
});

test('多页行程单只生成一个附件记录并保留同文件的独立发票页', async (t) => {
  const { folder, stage } = await directory(t);
  const file = join(folder, '行程单及发票合成.pdf');
  await writeFile(file, pdfWithTextPages([supportText, ['出行明细续页', '本页金额 ¥35.20'], taxiText]));
  const { sources, issues } = await importPdfSources([file], stage, async () => {}, () => {});
  assert.deepEqual(issues, []);
  const pages = await readPdfPages(sources[0]);
  assert.equal(pages.length, 3);
  const records = parseInvoiceDocument(pages, sources[0].id);
  assert.deepEqual(records.map(({ page, fields: { kind, amount } }) => [page, kind, amount]), [
    [1, 'support', '56.20'], [3, 'expense', '56.20'],
  ]);
  suggestAttachmentLinks(records);
  assert.equal(records[0].fields.linkedExpense, '');
  assert.equal((await renderPdfPage(sources[0], 2)).pages, 3);
});

test('ZIP 文件名、加密、伪 PDF 和损坏包有明确失败结果，目录内同名不同内容分开', async (t) => {
  const { folder, stage } = await directory(t);
  const zip = join(folder, '混合.zip');
  const malformed = join(folder, '无法读取.zip');
  await writeFile(malformed, 'not a zip');
  const rail = pdfWithText(railText);
  await writeZip(zip, [
    ['一/同名.pdf', rail],
    ['二/同名.pdf', pdfWithText(taxiText)],
    ['../外部.pdf', rail],
    ['加密.pdf', rail, { password: 'fixture' }],
    ['伪装.pdf', 'not a pdf'],
    ['内层.zip', 'not a nested fixture'],
  ]);
  const { sources, issues } = await importPdfSources([zip, malformed], stage, async () => {}, () => {});
  assert.equal(sources.length, 2);
  assert.notEqual(sources[0].id, sources[1].id);
  assert.equal((await readdir(stage)).length, 2);
  assert.equal(issues.filter(({ kind }) => kind === 'failed').length, 4);
  assert.equal(issues.filter(({ kind }) => kind === 'skipped').length, 1);
});

test('解压的实际文件大小受限，超限时删除临时内容', async (t) => {
  const { folder, stage } = await directory(t);
  const zip = join(folder, '限额.zip');
  const file = join(folder, '独立.pdf');
  const pdf = pdfWithText(railText);
  await writeFile(file, pdf);
  await writeZip(zip, [['上传.pdf', pdf]]);
  const { sources, issues } = await importPdfSources([file, zip], stage, async () => {}, () => {},
    { ...IMPORT_LIMITS, batchBytes: pdf.length + 10 });
  assert.equal(sources.length, 1);
  assert.match(issues[0].message, /批次超出解压/u);
  assert.equal((await readdir(stage)).length, 1);
});
