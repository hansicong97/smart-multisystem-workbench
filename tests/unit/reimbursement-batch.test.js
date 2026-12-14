import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { Worker } from 'node:worker_threads';
import { test } from 'node:test';
import { applyExpenseOrder, buildFillExpenses, moveExpense, sortExpenses, validDate, totalOf } from '../../dist/main/reimbursement/batch.js';
import { parseCsv, readV2, resolveV2Attachment, READY_HEADERS, ATTACHMENT_HEADERS } from '../../dist/main/reimbursement/csv-v2.js';
import { parseInvoicePage, suggestAttachmentLinks } from '../../dist/main/reimbursement/invoice-parse.js';
import { planRows } from '../../dist/main/reimbursement/oa-form.js';
import { calculateSubsidy, defaultSubsidy } from '../../dist/main/reimbursement/travel-subsidy.js';
import { csv, railText, taxiText, supportText, railNumber, taxiNumber, reimbursementFiles, attachmentOrderFiles, railJourneyText } from '../fixtures/reimbursement-files.js';

// Runs the real CSV import in a worker thread, the way the service does.
// Progress messages arrive before the result, so skip them like the service.
function importCsvInWorker(task) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('../../dist/main/reimbursement/file-worker.js', import.meta.url), { workerData: task });
    worker.on('message', (message) => {
      if (message.progress) return;
      void worker.terminate();
      if (message.error) reject(new Error(message.error));
      else resolve(message.output);
    });
    worker.once('error', reject);
  });
}

test('v2 CSV 保留 BOM、长票号、带引号和换行的摘要及零税额', async (t) => {
  const cache = resolve('.cache');
  await mkdir(cache, { recursive: true });
  const folder = await mkdtemp(join(cache, 'reimb-csv-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const fixture = await reimbursementFiles(folder);
  const { expenses, attachments } = await readV2(fixture.ready);
  assert.equal(expenses[0].invoiceNumber, taxiNumber);
  assert.equal(expenses[0].summary, '出行，例子 "A"\n第二行');
  assert.equal(expenses[0].tax, '0.00');
  assert.equal(expenses[0].actualDateSource, '开票日期');
  assert.equal(await resolveV2Attachment(folder, attachments[0].path), fixture.taxiFile);
  for (const path of ['../原件.pdf', 'C:/原件.pdf', '下级\\原件.pdf', '/原件.pdf']) {
    await assert.rejects(resolveV2Attachment(folder, path), /路径/u);
  }
  const old = [...fixture.readyRow];
  old[10] = '1';
  await writeFile(fixture.ready, csv([READY_HEADERS, old]));
  await assert.rejects(readV2(fixture.ready), /版本/u);
  await writeFile(fixture.ready, csv([READY_HEADERS, fixture.readyRow]));
  await writeFile(join(folder, '附件清单.csv'), csv([ATTACHMENT_HEADERS]));
  await assert.rejects(readV2(fixture.ready), /缺少费用原件/u);
  assert.deepEqual(parseCsv('\uFEFFa,"b,c","x""y","x\r\ny",\r\n'), [['a', 'b,c', 'x"y', 'x\r\ny', '']]);
  assert.throws(() => parseCsv('a,"missing'), /未闭合/u);
});

test('识别建议保留日期来源，支持材料单独复核并挂载，合计使用分', () => {
  const rail = parseInvoicePage(railText.join('\n'), 'rail', 1);
  const taxi = parseInvoicePage(taxiText.join('\n'), 'taxi', 1);
  const support = parseInvoicePage(supportText.join('\n'), 'support', 1);
  const records = [taxi, rail, support];
  suggestAttachmentLinks(records);
  assert.equal(support.fields.linkedExpense, taxi.id);
  assert.deepEqual(buildFillExpenses(records).map(({ attachments }) => attachments.length), [1, 1]);
  for (const record of records) record.status = 'reviewed';
  const expenses = buildFillExpenses(records);
  assert.deepEqual(expenses.map(({ invoiceNumber }) => invoiceNumber), [railNumber, taxiNumber]);
  assert.deepEqual(expenses.map(({ date, tax, attachments }) => [date, tax, attachments.length]),
    [['2026-11-21', '', 1], ['2026-11-23', '0.00', 2]]);
  assert.equal(totalOf(expenses), '376.70');
  assert.equal(validDate('2026-02-29'), false);
  assert.equal(parseInvoicePage('发票号码：' + railNumber + '\n发票号码：' + taxiNumber, 'mixed', 1).fields.amount, '');
  assert.equal(parseInvoicePage('', 'scanned', 1).status, 'pending');
  const duplicated = buildFillExpenses([...records, { ...rail, id: 'another', sourceId: 'another' }]);
  assert.deepEqual(planRows([], duplicated, false).map(({ status }) => status), ['conflict', 'conflict', 'new']);
});

test('OA 比对只跳过唯一匹配的行，保留税额精度和重复行歧义', () => {
  const rail = parseInvoicePage(railText.join('\n'), 'rail', 1);
  const taxi = parseInvoicePage(taxiText.join('\n'), 'taxi', 1);
  const expenses = buildFillExpenses([rail, taxi]);
  const row = { blank: false, fields: { ...expenses[1], amount: '56.2', tax: '' } };
  assert.deepEqual(planRows([row], expenses, false).map(({ status }) => status), ['new', 'matched']);
  assert.deepEqual(planRows([row], expenses, true).map(({ status }) => status), ['new', 'update']);
  const conflicting = { ...row, fields: { ...row.fields, amount: '57.20' } };
  assert.deepEqual(planRows([conflicting], expenses, false).map(({ status }) => status), ['new', 'conflict']);
  assert.deepEqual(planRows([row, row], expenses, false).map(({ status }) => status), ['new', 'conflict']);
});

const travelLeg = (from, to, depart, arrive, departureTime, arrivalTime) => parseInvoicePage(
  railJourneyText(railNumber, from, to, depart, arrive, departureTime, arrivalTime).join('\n'), `${from}-${to}`, 1);

test('火车票补贴首尾计天，周末与节假日开关独立，合并为一条费用', () => {
  const tickets = [
    travelLeg('清河', '南京南', '2026-09-29', '2026-09-30'),
    travelLeg('南京', '北京南', '2026-10-04', ''),
  ];
  const { expense, state } = calculateSubsidy(tickets.toReversed(), defaultSubsidy, false);
  assert.equal(state.status, 'ready');
  assert.equal(expense.category, '差旅补贴');
  assert.equal(expense.major, '差旅费');
  assert.equal(expense.minor, '出差补贴');
  assert.equal(expense.invoiceType, '其他发票');
  assert.equal(expense.date, '2026-10-04');
  assert.equal(expense.amount, '300.00');
  assert.equal(expense.tax, '');
  assert.equal(expense.invoiceNumber, '');
  assert.deepEqual(expense.attachments, []);
  assert.match(expense.summary, /2026-09-30 至 2026-10-04 南京 5 天×60 元/u);
  for (const [patch, expected] of [
    [{ includeWeekends: false }, '180.00'], [{ includeHolidays: false }, '60.00'],
    [{ includeWeekends: false, includeHolidays: false }, '60.00'],
  ]) assert.equal(calculateSubsidy(tickets, { ...defaultSubsidy, ...patch }, false).expense.amount, expected);

  const current = { blank: false, key: 'same', fields: expense };
  assert.equal(planRows([current], [expense], false)[0].status, 'matched');
  assert.match(planRows([{ ...current, fields: { ...expense, date: '2026-10-03' } }], [expense], false)[0].reason, /已有出差补贴/u);
  assert.match(planRows([current, { ...current, key: 'duplicate' }], [expense], false)[0].reason, /已有出差补贴/u);
  assert.match(planRows([{ ...current, fields: { ...expense, amount: '280.00' } }], [expense], false)[0].reason, /价税合计/u);
  assert.equal(calculateSubsidy(tickets, defaultSubsidy, true).state.status, 'existing');
});

test('补贴覆盖同日、多城与雄安档位，缺票、到达日期及重叠行程交人工核定', () => {
  for (const [station, city, amount] of [
    ['上海虹桥', '上海', '80.00'], ['重庆西', '重庆', '60.00'], ['白沟', '雄安新区', '60.00'],
    ['雄安', '雄安新区', '60.00'], ['白洋淀', '雄安新区', '60.00'], ['保定东', '保定', '50.00'],
    ['大连北', '大连', '60.00'], ['青岛北', '青岛', '60.00'], ['宁波', '宁波', '60.00'], ['厦门北', '厦门', '60.00'],
  ]) {
    const tickets = [travelLeg('北京南', station, '2026-11-18', '2026-11-18'),
      travelLeg(station, '北京西', '2026-11-18', '', '17:00')];
    const result = calculateSubsidy(tickets, defaultSubsidy, false);
    assert.equal(result.expense.amount, amount, city);
    assert.ok(result.expense.summary.includes(city + ' 1 天'));
  }
  const multi = [travelLeg('北京南', '南京南', '2026-11-18', '2026-11-18'),
    travelLeg('南京', '深圳北', '2026-11-19', '2026-11-20'), travelLeg('深圳', '北京西', '2026-11-21', '')];
  assert.equal(calculateSubsidy(multi, defaultSubsidy, false).expense.amount, '280.00');
  const overlaps = [...multi];
  overlaps[1] = travelLeg('南京', '深圳北', '2026-11-19', '2026-11-19');
  assert.match(calculateSubsidy(overlaps, defaultSubsidy, false).state.message, /同一个自然日/u);
  multi[0].fields.travelEnd = '';
  assert.match(calculateSubsidy(multi, defaultSubsidy, false).state.message, /缺少到达日期/u);
  assert.equal(calculateSubsidy(multi.slice(0, 1), defaultSubsidy, false).state.status, 'pending');
  const unknownYear = [travelLeg('北京南', '南京南', '2028-01-01', '2028-01-01'), travelLeg('南京', '北京', '2028-01-02', '')];
  assert.match(calculateSubsidy(unknownYear, { ...defaultSubsidy, includeHolidays: false }, false).state.message, /2028 年/u);
  const manual = { ...defaultSubsidy, mode: 'manual', segments: [{ end: '2026-11-21', city: '南京', days: '5', rate: '60' }] };
  assert.equal(calculateSubsidy(multi, manual, false).expense.amount, '300.00');
  assert.equal(calculateSubsidy(multi, { ...manual, segments: [{ ...manual.segments[0], rate: '' }] }, false).state.status, 'pending');
});

test('费用分类内先排消费日期组，再排仅开票组，同日和无日期沿用导入顺序', () => {
  const records = [
    ['A', '2026-10-30', '2026-11-02'],
    ['B', '2026-10-26', '2026-11-03'],
    ['C', '', '2026-10-28'],
    ['D', '2026-10-30', '2026-10-30'],
    ['E', '', ''],
    ['F', '2026-02-30', ''],
    ['G', '', '2026-10-21'],
  ].map(([id, travelStart, invoiceDate]) => {
    const record = parseInvoicePage(railText.join('\n'), id, 1);
    Object.assign(record.fields, { travelStart, invoiceDate });
    return record;
  });
  Object.assign(records[0].fields, { dateSource: '手动日期', manualDate: '2026-12-01' });
  const taxi = parseInvoicePage(taxiText.join('\n'), 'taxi', 1);
  const expenses = buildFillExpenses([taxi, ...records]);
  assert.deepEqual(expenses.map(({ id }) => id), ['B:1', 'A:1', 'D:1', 'G:1', 'C:1', 'E:1', 'F:1', 'taxi:1']);
  assert.equal(expenses[1].date, '2026-12-01');
  assert.deepEqual(expenses[1].sortDate, { date: '2026-10-30', source: '乘坐日期' });
  assert.deepEqual(expenses[3].sortDate, { date: '2026-10-21', source: '开票日期' });
  assert.deepEqual(expenses[6].sortDate, { date: '', source: '导入顺序' });
});

test('出租车电子票采用明确且唯一的消费日期，OA 自动日期仍取开票日', () => {
  const readTaxi = (...dates) => parseInvoicePage([...taxiText, ...dates].join('\n'), 'taxi', 1);
  const record = readTaxi('用车日期：2026-11-21', '消费日期：2026年11月21日');
  assert.equal(record.fields.travelStart, '2026-11-21');
  assert.deepEqual(buildFillExpenses([record]).map(({ date, sortDate }) => [date, sortDate]),
    [['2026-11-23', { date: '2026-11-21', source: '消费日期' }]]);
  for (const uncertain of [
    readTaxi(),
    readTaxi('乘车日期：2026-11-21', '用车日期：2026-11-22'),
    readTaxi('用车日期：2026年11月21日至2026年11月22日'),
    readTaxi('消费日期：2026-02-30'),
  ]) {
    assert.equal(uncertain.fields.travelStart, '');
    assert.deepEqual(buildFillExpenses([uncertain])[0].sortDate, { date: '2026-11-23', source: '开票日期' });
  }
});

test('出租车消费日期容忍时分、PDF 字符间距与省略年份的区间，无法确认时回到开票日期组', () => {
  const readTaxi = (...lines) => parseInvoicePage([...taxiText, ...lines].join('\n'), 'taxi', 1);
  const issued = { date: '2026-11-23', source: '开票日期' };
  const consumption = (date) => ({ date, source: '消费日期' });
  // [label, expected travelStart, expected sortDate]
  const cases = [
    ['用车日期：2026-11-21 09:30', '2026-11-21', consumption('2026-11-21')],
    ['消费日期：2026-11-21', '2026-11-21', consumption('2026-11-21')],
    ['用车日期：2026年11月21日至11月22日', '', issued],
    ['用车日期：2026年11月21日至2026年11月22日', '', issued],
  ];
  for (const [label, travelStart, sortDate] of cases) {
    const record = readTaxi(label);
    const [expense] = buildFillExpenses([record]);
    assert.equal(record.fields.travelStart, travelStart, label);
    assert.deepEqual(expense.sortDate, sortDate, label);
    assert.equal(expense.date, '2026-11-23', label);
  }
  // The same valid date under two labels is one consumption date.
  const twice = readTaxi('乘车日期：2026-11-21', '用车日期：2026-11-21');
  assert.equal(twice.fields.travelStart, '2026-11-21');
  assert.deepEqual(buildFillExpenses([twice])[0].sortDate, consumption('2026-11-21'));
  // A numeric field value on the next line must not be glued onto the date.
  const nextLine = readTaxi('消费日期：2026-11-21', '12345678.00');
  assert.equal(nextLine.fields.travelStart, '2026-11-21');
  assert.deepEqual(buildFillExpenses([nextLine])[0].sortDate, consumption('2026-11-21'));
  // A range whose end cannot be confirmed leaves the date empty.
  for (const lines of [
    ['用车日期：2026年11月21日至'],
    ['用车日期：2026年11月21日至2026年13月40日'],
    ['消费日期：2026-11-21', '用车日期：2026-11-22'],
    ['消费日期：2026-02-30'],
  ]) {
    const record = readTaxi(...lines);
    assert.equal(record.fields.travelStart, '', lines.join(' / '));
    assert.deepEqual(buildFillExpenses([record])[0].sortDate, issued, lines.join(' / '));
  }
});

test('CSV 支持附件携带附件清单行序，PDF 与 ZIP 来源不带该索引', async (t) => {
  const cache = resolve('.cache');
  await mkdir(cache, { recursive: true });
  const folder = await mkdtemp(join(cache, 'reimb-order-'));
  t.after(() => rm(folder, { recursive: true, force: true, maxRetries: 4 }));
  const fixture = await attachmentOrderFiles(folder);
  const stage = join(folder, 'stage');
  await mkdir(stage);
  const batch = await readV2(fixture.ready);
  const result = await importCsvInWorker({ type: 'csv', batch, folder: stage, root: fixture.folder });
  // The worker returns expenses in manifest (ready list) order; date-group
  // sorting happens later in the service.
  assert.deepEqual(result.expenses.map(({ id }) => id), ['order-taxi-a', 'order-taxi-b']);
  // Date-group sort keeps A (11-20) before B (11-21).
  assert.deepEqual(sortExpenses(result.expenses).map(({ id }) => id), ['order-taxi-a', 'order-taxi-b']);
  const supports = result.expenses.flatMap(({ id, attachments }) =>
    attachments.filter(({ role }) => role === 'support').map((attachment) => ({ expenseId: id, ...attachment })));
  // Manifest rows: 0 original-A, 1 original-B, 2 support-A, 3 support-B.
  // Each support attachment carries its manifest row and keeps its expense and page.
  assert.deepEqual(supports.map(({ expenseId, page, manifestIndex }) => [expenseId, page, manifestIndex]), [
    ['order-taxi-a', 1, 2], ['order-taxi-b', 2, 3],
  ]);
  // Originals carry their manifest row too, so that a manifest index is never
  // ambiguous about which row it came from.
  assert.deepEqual(result.expenses.map(({ attachments }) => attachments.find(({ role }) => role === 'original').manifestIndex), [0, 1]);
  // PDF and ZIP imports build attachments without a manifest index: an
  // original comes from the expense record, a support attachment from a
  // reviewed support record linked to it.
  const { importPdfSources } = await import('../../dist/main/reimbursement/sources.js');
  const { parseInvoiceDocument } = await import('../../dist/main/reimbursement/invoice-parse.js');
  const { readPdfPages } = await import('../../dist/main/reimbursement/pdf.js');
  const pdfStage = join(folder, 'pdf-stage');
  await mkdir(pdfStage);
  const records = [];
  await importPdfSources([join(folder, fixture.tickets[0].name)], pdfStage,
    async (source) => { records.push(...parseInvoiceDocument(await readPdfPages(source), source.id)); }, () => {});
  assert.equal(records.length, 1, 'the fixture taxi ticket must parse as one expense');
  const support = { ...parseInvoicePage(supportText.join('\n'), 'pdf-support', 1), status: 'reviewed' };
  support.fields.linkedExpense = records[0].id;
  const [pdfExpense] = buildFillExpenses([...records, support]);
  assert.deepEqual(pdfExpense.attachments.map(({ role, manifestIndex }) => [role, manifestIndex]),
    [['original', undefined], ['support', undefined]]);
  assert.ok(pdfExpense.attachments.every((attachment) => !('manifestIndex' in attachment)),
    'PDF/ZIP attachments must not carry a manifest index');
});

test('手动顺序按同类费用 ID 插入，筛选目标及恢复默认使用原始完整批次', () => {
  const rail = (id) => parseInvoicePage(railText.join('\n'), id, 1);
  const taxi = parseInvoicePage(taxiText.join('\n'), 'taxi', 1);
  const ids = (expenses) => expenses.map(({ id }) => id);
  const defaults = buildFillExpenses([rail('A'), rail('B'), rail('C'), taxi]);
  const moved = moveExpense(defaults, 'C:1', 'A:1', 'before');
  assert.deepEqual(ids(moved.expenses), ['C:1', 'A:1', 'B:1', 'taxi:1']);
  assert.deepEqual(ids(moveExpense(moved.expenses, 'C:1', 'B:1', 'after').expenses), ids(defaults));
  assert.equal(moveExpense(moved.expenses, 'C:1', 'A:1', 'before'), null);
  assert.throws(() => moveExpense(defaults, 'C:1', 'taxi:1', 'after'), /同一票据分类/u);
  const edited = buildFillExpenses([rail('B'), rail('D'), rail('C'), taxi]);
  const manual = new Map([[moved.category, ['C:1', 'A:1', 'B:1']]]);
  assert.deepEqual(ids(applyExpenseOrder(edited, manual)), ['C:1', 'B:1', 'D:1', 'taxi:1']);
  assert.deepEqual(ids(applyExpenseOrder(defaults, new Map())), ['A:1', 'B:1', 'C:1', 'taxi:1']);
});
