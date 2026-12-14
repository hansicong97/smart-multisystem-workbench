import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { BlobReader, Uint8ArrayWriter, ZipWriter } from '@zip.js/zip.js';
import { ATTACHMENT_HEADERS, READY_HEADERS } from '../../dist/main/reimbursement/csv-v2.js';

export const railNumber = '00123456789012345678';
export const taxiNumber = '00987654321098765432';
export const railText = [
  '铁路电子客票', '发票号码：' + railNumber, '开票日期：2026年11月24日',
  '乘车日期：2026年11月21日 G123 09:30 开车', '票价：¥320.50',
  '出发站：北京南站  到达站：上海虹桥站',
];
export const taxiText = [
  '电子发票（普通发票）', '发票号码：' + taxiNumber, '开票日期：2026年11月23日',
  '网约车 客运服务', '合计 ¥56.20 ¥0.00', '价税合计（小写）¥56.20',
];
export const supportText = [
  '滴滴出行 行程单', '行程起止日期：2026-11-21至2026-11-24', '共1笔行程', '合计 ¥56.20 元',
];

export function pdfWithText(lines) {
  return pdfWithTextPages([lines]);
}

export function pdfWithTextPages(pages) {
  // Explicit Unicode mapping for a synthetic Chinese text-layer invoice.
  const hex = (line) => Buffer.from(line, 'utf16le').swap16().toString('hex');
  const content = (lines) => ['BT /F1 19 Tf', ...lines.map((line, i) => {
    const [text, x, y] = typeof line === 'string' ? [line, 40, 455 - i * 54] : line;
    return '1 0 0 1 ' + x + ' ' + y + ' Tm <' + hex(text) + '> Tj';
  }), 'ET'].join('\n');
  const chars = [...new Set(pages.flat().map((line) => typeof line === 'string' ? line : line[0]).join(''))];
  const cmap = [
    '/CIDInit /ProcSet findresource begin', '12 dict begin', 'begincmap',
    '/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def',
    '/CMapName /SyntheticUnicode def', '/CMapType 2 def', '1 begincodespacerange', '<0000> <FFFF>', 'endcodespacerange',
    chars.length + ' beginbfchar', ...chars.map((char) => '<' + hex(char) + '> <' + hex(char) + '>'),
    'endbfchar', 'endcmap', 'CMapName currentdict /CMap defineresource pop', 'end', 'end',
  ].join('\n');
  const [font, descendant, unicodeMap, descriptor] = Array.from({ length: 4 }, (_, i) => 3 + pages.length * 2 + i);
  const pageRef = (index) => 3 + index * 2;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Count ' + pages.length + ' /Kids [' + pages.map((_, i) => pageRef(i) + ' 0 R').join(' ') + '] >>',
    ...pages.flatMap((lines, i) => {
      const stream = content(lines);
      return [
        '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 800 500] /Resources << /Font << /F1 ' + font +
        ' 0 R >> >> /Contents ' + (pageRef(i) + 1) + ' 0 R >>',
        '<< /Length ' + stream.length + ' >>\nstream\n' + stream + '\nendstream',
      ];
    }),
    '<< /Type /Font /Subtype /Type0 /BaseFont /STSong-Light /Encoding /Identity-H /DescendantFonts [' + descendant +
    ' 0 R] /ToUnicode ' + unicodeMap + ' 0 R >>',
    '<< /Type /Font /Subtype /CIDFontType0 /BaseFont /STSong-Light /CIDSystemInfo << /Registry (Adobe) /Ordering (GB1) /Supplement 4 >> /FontDescriptor ' + descriptor + ' 0 R /DW 1000 >>',
    '<< /Length ' + cmap.length + ' >>\nstream\n' + cmap + '\nendstream',
    '<< /Type /FontDescriptor /FontName /STSong-Light /Flags 6 /FontBBox [-30 -250 1090 860] /ItalicAngle 0 /Ascent 880 /Descent -225 /CapHeight 700 /StemV 90 >>',
  ];
  let output = '%PDF-1.4\n';
  const offsets = ['0000000000 65535 f \n'];
  for (const [index, object] of objects.entries()) {
    offsets.push(String(output.length).padStart(10, '0') + ' 00000 n \n');
    output += (index + 1) + ' 0 obj\n' + object + '\nendobj\n';
  }
  const start = output.length;
  output += 'xref\n0 ' + offsets.length + '\n' + offsets.join('') + 'trailer\n<< /Size ' + offsets.length +
    ' /Root 1 0 R >>\nstartxref\n' + start + '\n%%EOF\n';
  return Buffer.from(output, 'ascii');
}

export async function writeZip(file, entries) {
  const zip = new ZipWriter(new Uint8ArrayWriter(), { useWebWorkers: false });
  for (const [name, bytes, options] of entries) {
    await zip.add(name, new BlobReader(new Blob([bytes])), options);
  }
  await writeFile(file, await zip.close());
}

export function railJourneyText(number, from, to, depart, arrive, departureTime = '08:00', arrivalTime = '09:30') {
  return [
    '铁路电子客票', '发票号码：' + number, '开票日期：' + depart,
    '开车时间：' + depart + ' ' + departureTime, '车次：D1234', '票价：¥100.00',
    '发站：' + from + ' 到站：' + to, ...(arrive ? ['到达时间：' + arrive + ' ' + arrivalTime] : []),
  ];
}

export async function subsidyTravelFiles(folder) {
  await mkdir(folder, { recursive: true });
  const numberA = '00000000000000300001';
  const numberB = '00000000000000300002';
  const direct = join(folder, '南京去程.pdf');
  const zip = join(folder, '返程车票.zip');
  await writeFile(direct, pdfWithText(railJourneyText(numberA, '清河', '南京南', '2026-09-30', '2026-09-30')));
  await writeZip(zip, [['交通/南京返程.pdf', pdfWithText(railJourneyText(numberB, '南京', '北京南', '2026-10-04', ''))]]);
  return { direct, zip, numbers: [numberA, numberB] };
}

export const sha = (value) => createHash('sha256').update(value).digest('hex');
export const csv = (rows) => '\uFEFF' + rows.map((line) => line.map((value) => '"' + String(value).replaceAll('"', '""') + '"').join(',')).join('\r\n') + '\r\n';

export async function reimbursementFiles(folder) {
  await mkdir(folder, { recursive: true });
  const direct = join(folder, '高铁原件.pdf');
  const bundledTaxi = pdfWithText(taxiText);
  const bundledRail = pdfWithText(railText);
  const bundledSupport = pdfWithText(supportText);
  const zip = join(folder, '差旅材料 合成.zip');
  await writeFile(direct, bundledRail);
  await writeZip(zip, [
    ['交通/同一张高铁.pdf', bundledRail],
    ['交通/网约车.pdf', bundledTaxi],
    ['附件/滴滴行程单.pdf', bundledSupport],
    ['附件/readme.txt', 'Synthetic PDF fixture'],
  ]);
  const taxiFile = join(folder, '网约车,原件.pdf');
  await writeFile(taxiFile, bundledTaxi);
  const ready = join(folder, '可填写清单.csv');
  const readyRow = [
    '1', '差旅费', '出租车费', '2026-11-23', '增值税电子普通发票', '56.20', '0.00', taxiNumber, '网约车,原件.pdf',
    '出行，例子 "A"\n第二行', '2', 'sample-csv-1', '出租车电子票', '自动', '开票日期', '2026-11-23', '', '',
    '', '票面税额已录入', 'C:/not-used', '网约车,原件.pdf', '1', '复核备注',
  ];
  const attachment = ['2', 'sample-csv-1', '1', '发票原件', 'sample-csv-1', 'C:/not-used', '网约车,原件.pdf', '1', sha(bundledTaxi), '原件'];
  await writeFile(ready, csv([READY_HEADERS, readyRow]));
  await writeFile(join(folder, '附件清单.csv'), csv([ATTACHMENT_HEADERS, attachment]));
  return { direct, zip, ready, taxiFile, bundledSupport, bundledTaxi, readyRow, attachment };
}

// Two taxi expenses whose consumption dates put A before B by default, while
// the attachment manifest also lists A's support before B's. Dragging A after
// B reverses the expense rows and must leave the support rows alone.
export async function attachmentOrderFiles(folder) {
  await mkdir(folder, { recursive: true });
  const invoice = (number, issued, travel) => pdfWithText([
    ...taxiText.filter((line) => !line.startsWith('开票日期')), '开票日期：' + issued, '用车日期：' + travel + ' 09:30',
  ]);
  const tickets = [
    { key: 'a', name: '甲的发票.pdf', support: '甲的行程单.pdf', page: 1, number: '00000000000000200001',
      travel: '2026-11-20', issued: '2026-11-22' },
    { key: 'b', name: '乙的发票.pdf', support: '乙的行程单.pdf', page: 2, number: '00000000000000200002',
      travel: '2026-11-21', issued: '2026-11-23' },
  ];
  for (const ticket of tickets) {
    await writeFile(join(folder, ticket.name), invoice(ticket.number, ticket.issued, ticket.travel));
  }
  await writeFile(join(folder, tickets[0].support), pdfWithText(supportText));
  await writeFile(join(folder, tickets[1].support), pdfWithTextPages([['行程单续页'], supportText]));
  const ready = join(folder, '可填写清单.csv');
  const rows = tickets.map((ticket, index) => [
    String(index + 1), '差旅费', '出租车费', ticket.issued, '增值税电子普通发票', '56.20', '0.00', ticket.number, ticket.name,
    '合成出租车' + (index ? '乙' : '甲'), '2', 'order-taxi-' + ticket.key, '出租车电子票', '自动', '开票日期', ticket.issued,
    ticket.travel, '', '', '票面税额已录入', folder, ticket.name, '1', '',
  ]);
  const attachments = tickets.flatMap((ticket) => [
    ['2', 'order-taxi-' + ticket.key, '1', '发票原件', 'original-' + ticket.key, folder, ticket.name, '1',
      sha(invoice(ticket.number, ticket.issued, ticket.travel)), '原件'],
  ]);
  // In manifest order: A's support, then B's support.
  attachments.push(
    ['2', 'order-taxi-a', '2', '支持附件', 'support-a', folder, tickets[0].support, '1',
      sha(pdfWithText(supportText)), '已确认'],
    ['2', 'order-taxi-b', '2', '支持附件', 'support-b', folder, tickets[1].support, '2',
      sha(pdfWithTextPages([['行程单续页'], supportText])), '已确认'],
  );
  await writeFile(ready, csv([READY_HEADERS, ...rows]));
  await writeFile(join(folder, '附件清单.csv'), csv([ATTACHMENT_HEADERS, ...attachments]));
  return { ready, folder, tickets };
}

export async function orderedReimbursementFiles(folder) {
  await mkdir(folder, { recursive: true });
  const tickets = [
    { name: '铁路票_10月30日.pdf', number: '00000000000000100001', travel: '2026-10-30', issued: '2026-11-02' },
    { name: '铁路票_仅开票.pdf', number: '00000000000000100002', travel: '', issued: '2026-10-28' },
    { name: '铁路票_10月26日.pdf', number: '00000000000000100003', travel: '2026-10-26', issued: '2026-11-03' },
  ].map((ticket) => ({
    ...ticket,
    pdf: pdfWithText([
      '铁路电子客票', '发票号码：' + ticket.number, '开票日期：' + ticket.issued,
      (ticket.travel ? '乘车日期：' + ticket.travel + ' ' : '') + 'G345 09:30 开车', '票价：¥100.00',
      '出发站：' + (ticket.name.includes('26日') ? '上海虹桥站 到达站：北京南站' : '北京南站 到达站：上海虹桥站'),
    ]),
  }));
  for (const ticket of tickets) await writeFile(join(folder, ticket.name), ticket.pdf);
  const zip = join(folder, '铁路票顺序.zip');
  await writeZip(zip, [
    ...tickets.slice(1).map(({ name, pdf }) => ['交通/' + name, pdf]),
    ['附件/排序样例行程单.pdf', pdfWithTextPages([supportText, ['附件续页']])],
  ]);
  const ready = join(folder, '可填写清单.csv');
  const rows = tickets.map((ticket, index) => [
    String(index + 1), '差旅费', '火车票', ticket.travel || '2026-12-02', '增值税电子普通发票', '100.00', '',
    ticket.number, ticket.name, '合成铁路费用', '2', 'order-' + index, '高铁票',
    ticket.travel ? '自动' : '手动日期', ticket.travel ? '乘坐日期' : '手动日期', ticket.issued, ticket.travel, ticket.travel,
    '', '未列示/待核对', folder, ticket.name, '1', '',
  ]);
  const attachments = tickets.map((ticket, index) => [
    '2', 'order-' + index, '1', '发票原件', 'original-' + index, folder, ticket.name, '1', sha(ticket.pdf), '原件',
  ]);
  await writeFile(ready, csv([READY_HEADERS, ...rows]));
  await writeFile(join(folder, '附件清单.csv'), csv([ATTACHMENT_HEADERS, ...attachments]));
  return { direct: join(folder, tickets[0].name), zip, ready, folder, tickets };
}
