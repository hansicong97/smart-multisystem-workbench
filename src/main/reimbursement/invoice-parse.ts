import type { InvoiceFields, InvoiceRecord } from '../../shared/reimbursement.js';
import { amountText, cents, validDate } from './batch.js';
import type { PdfPageText } from './pdf.js';
import { railwayStations, railwayTimes, railwayTrainNumber } from './railway.js';

const compact = (value: string) => value.normalize('NFKC').replace(/\s+/gu, '');
// Normalized, but line, column and blank boundaries survive so a date is never
// glued to the number that opens the next line or a neighboring column. The
// trailing guard relies on that: a date must not run straight into another
// digit, while an optional clock time after a blank or 日 is still accepted.
const spaced = (value: string) => value.normalize('NFKC').replace(/[^\S\r\n\t]+/gu, ' ');
// PDF character spacing may split a label, its separator and the digits.
const gap = String.raw`[ \t]*`;
const yearDay = String.raw`(20\d{2})${gap}[年./-]${gap}(\d{1,2})${gap}[月./-]${gap}(\d{1,2})${gap}日?(?!\d)`;
const consumptionLabel = new RegExp(String.raw`(?:消费日期|乘车日期|用车日期)${gap}[:：]?${gap}${yearDay}`, 'gu');
const railDepartLabel = new RegExp(String.raw`(?:乘车|出发|开车|发车|离开)(?:日期|时间)${gap}:?${gap}${yearDay}`, 'gu');
const railDepartDate = new RegExp(yearDay, 'u');
// A connector right after the date turns the label into a period.
const rangeConnector = new RegExp(String.raw`^${gap}(?:至|到|[-~～—–])`, 'u');

export function blankInvoice(): InvoiceFields {
  return {
    kind: 'expense', category: '', minor: '', invoiceType: '', invoiceNumber: '', invoiceCode: '',
    invoiceDate: '', travelStart: '', travelEnd: '', manualDate: '', dateSource: '自动',
    amount: '', tax: '', summary: '', note: '', linkedExpense: '',
  };
}

function dateIn(text: string): string {
  const parts = text.match(/(20\d{2})[年./-](\d{1,2})[月./-](\d{1,2})(?!\d)/u);
  if (!parts) return '';
  const date = [parts[1], parts[2].padStart(2, '0'), parts[3].padStart(2, '0')].join('-');
  return validDate(date) ? date : '';
}

function uniqueMatch(text: string, pattern: RegExp): string {
  const matches = [...new Set([...text.matchAll(pattern)].map((match) => match[1]))];
  return matches.length === 1 ? matches[0] : '';
}

function partsDate(year: string, month: string, day: string): string {
  const date = [year, month.padStart(2, '0'), day.padStart(2, '0')].join('-');
  return validDate(date) ? date : '';
}

// What follows a labeled date decides whether it can stand as one consumption
// day. A lone date is a single day. Once a range connector is present the
// label describes a period, not one day, so it never yields a date: a
// confirmed range (the end may carry its own year or borrow the start's year)
// and an unconfirmed one (a missing or unusable end) both yield nothing.
type Consumption = 'single' | 'range';

function consumption(rest: string): Consumption {
  return rangeConnector.test(rest) ? 'range' : 'single';
}

function taxiConsumptionDate(text: string): string {
  const singles = new Set<string>();
  for (const match of text.matchAll(consumptionLabel)) {
    const start = partsDate(match[1], match[2], match[3]);
    // An invalid label or a period leaves no single consumption date.
    if (!start || consumption(text.slice(match.index + match[0].length)) !== 'single') return '';
    singles.add(start);
  }
  return singles.size === 1 ? singles.values().next().value ?? '' : '';
}

function decimal(value: string): string {
  const amount = cents(value.replaceAll(',', ''));
  return amount === null ? '' : amountText(amount);
}

function labeledAmounts(text: string, pattern: RegExp): string[] {
  return Array.from(text.matchAll(pattern), (match) => decimal(match[1])).filter(Boolean);
}

export function parseInvoicePage(input: string | PdfPageText, sourceId: string, page: number): InvoiceRecord {
  const text = typeof input === 'string' ? input : input.text;
  const fields = blankInvoice();
  const warnings: string[] = [];
  const record: InvoiceRecord = { id: sourceId + ':' + page, sourceId, page, fields, warnings, status: 'pending' };
  const content = compact(text);
  if (!content) {
    warnings.push('此页没有可读取的文字，请对照原件补录');
    return record;
  }
  if (/(滴滴出行|网约车|DIDITRAVEL).{0,24}行程单|DIDITRAVEL-TRIPTABLE/iu.test(content) &&
      !/航空运输电子客票行程单/u.test(content)) {
    fields.kind = 'support';
    fields.amount = decimal(uniqueMatch(content, /合计[:：]?[¥]?(\d[\d,]*\.\d{2})元?/gu));
    const period = content.match(/行程起止日期[:：]?(20\d{2}-\d{2}-\d{2})至(20\d{2}-\d{2}-\d{2})/u);
    if (period) {
      fields.travelStart = dateIn(period[1]);
      fields.travelEnd = dateIn(period[2]);
    }
    warnings.push('行程单需要确认所对应的费用');
    return record;
  }
  const numbers = new Set([...content.matchAll(/(?:发票号码|发票号)[:：]?(\d{8,24})(?!\d)/gu)].map((match) => match[1]));
  if (numbers.size > 1) {
    warnings.push('本页包含多个票号，请拆分原件后重新导入');
    return record;
  }
  fields.invoiceNumber = numbers.values().next().value ?? '';
  fields.invoiceCode = uniqueMatch(content, /发票代码[:：]?(\d{10,12})(?!\d)/gu);
  fields.invoiceDate = dateIn(content.match(/开票日期[:：]?(20\d{2}[年./-]\d{1,2}[月./-]\d{1,2}(?!\d))/u)?.[1] ?? '');

  const lines = typeof input === 'string' ? text.split(/\r?\n/u) : input.visualLines;
  const railwayMarker = /铁路电子客票|电子客票号|中国铁路|12306/u;
  const railway = railwayMarker.test(content) || lines.some((line) => railwayMarker.test(compact(line)));
  const electronic = /电子发票|增值税电子(?:专用|普通)发票/u.test(content);
  if (/增值税电子专用发票/u.test(content) || (electronic && content.includes('专用发票'))) {
    fields.invoiceType = '增值税电子专用发票';
  } else if (/增值税电子普通发票/u.test(content) || (electronic && content.includes('普通发票')) || railway) {
    fields.invoiceType = '增值税电子普通发票';
  } else if (content.includes('增值税专用发票')) fields.invoiceType = '增值税专用发票';
  else if (content.includes('增值税普通发票')) fields.invoiceType = '增值税普通发票';

  const totals = new Set(labeledAmounts(content, /小写[)）]?[:：]?¥?(\d[\d,]*\.\d{2})(?![\d.])/gu));
  if (railway) {
    // PDF text order can interleave unrelated fields. Keep each candidate
    // within the visual column containing its label.
    const columns = lines.flatMap((line) => line.split('\t'));
    for (const column of columns) {
      for (const fare of labeledAmounts(compact(column), /票价[:：]?¥?(\d[\d,]*\.\d{2})(?![\d.])/gu)) {
        totals.add(fare);
      }
    }
    const train = railwayTrainNumber(lines);
    const { arrivalDate, departureTime, arrivalTime } = railwayTimes(lines);
    record.rail = { from: '', to: '', departureTime, arrivalTime };
    if (train) {
      fields.category = '高铁票';
      fields.minor = '火车票';
      const spacedLines = lines.map(spaced);
      const travelDates = spacedLines
        .filter((line) => !/开票|到达|抵达/u.test(line) && /开车|乘车|发车|\d:\d{2}\s*开/u.test(line))
        .flatMap((line) => {
          const date = railDepartDate.exec(line);
          return date ? [partsDate(date[1], date[2], date[3])] : [];
        });
      const explicitDates = spacedLines.flatMap((line) =>
        Array.from(line.matchAll(railDepartLabel), (date) => partsDate(date[1], date[2], date[3])));
      const dates = [...new Set([...explicitDates, ...travelDates].filter(Boolean))];
      fields.travelStart = dates.length === 1 ? dates[0] : '';
      fields.travelEnd = arrivalDate;
      const route = railwayStations(lines, train);
      if (route) {
        const [from, to] = route;
        record.rail = { from, to, departureTime, arrivalTime };
        fields.summary = `${from}站-${to}站`;
      } else {
        warnings.push('未识别到唯一起讫站，请在复核中补录摘要');
      }
    } else {
      warnings.push('未识别到唯一车次，请核对票种及费用分类');
    }
  } else if (electronic && /滴滴|网约车|出租汽车|出租车|客运出租/u.test(content)) {
    fields.category = '出租车电子票';
    fields.minor = '出租车费';
    fields.travelStart = taxiConsumptionDate(spaced(text));
    fields.summary = '出租车费用';
  } else {
    warnings.push('未匹配已支持的自动识别票种，请人工选择类别或排除');
  }
  if (totals.size === 1) fields.amount = totals.values().next().value ?? '';
  const vatTotals = [...content.matchAll(/合计[:：]?¥(\d[\d,]*\.\d{2})¥(\d[\d,]*\.\d{2})/gu)];
  if (vatTotals.length === 1) {
    fields.tax = decimal(vatTotals[0][2]);
    const net = cents(decimal(vatTotals[0][1]));
    const tax = cents(fields.tax);
    if (net !== null && tax !== null && fields.amount && net + tax !== cents(fields.amount)) {
      warnings.push('票面不含税金额与税额之和与价税合计不一致');
    }
  }
  if (!fields.invoiceNumber) warnings.push('未识别到唯一发票号码');
  if (!fields.invoiceDate) warnings.push('未识别到开票日期');
  if (fields.category === '高铁票' && !fields.travelStart) warnings.push('请核对乘坐日期');
  if (totals.size > 1) warnings.push('票价或价税合计存在不同金额，请核对原件');
  else if (!fields.amount) warnings.push('未识别到唯一的票价或价税合计');
  if (!fields.tax) warnings.push('税额未识别，暂留空');
  return record;
}

export function parseInvoiceDocument(pages: PdfPageText[], sourceId: string): InvoiceRecord[] {
  const records = pages.map((page, index) => parseInvoicePage(page, sourceId, index + 1));
  if (records[0]?.fields.kind !== 'support') return records;

  // A trip sheet remains one attachment to the original PDF. Keep identifiable
  // invoices in a mixed document, including pages flagged for multiple numbers.
  return records.filter(({ fields }, index) => index === 0 || (fields.kind === 'expense' &&
    (!!fields.invoiceNumber || !!fields.invoiceType || /发票号码|发票号/u.test(compact(pages[index].text)))));
}

export function suggestAttachmentLinks(records: InvoiceRecord[]): void {
  for (const { fields, sourceId } of records.filter((record) => record.fields.kind === 'support')) {
    if (!fields.amount || !fields.travelStart || !fields.travelEnd) continue;
    const candidates = records.filter(({ sourceId: candidate, fields: expense }) => candidate !== sourceId && expense.category === '出租车电子票' &&
      expense.amount === fields.amount && expense.invoiceDate >= fields.travelStart && expense.invoiceDate <= fields.travelEnd);
    if (candidates.length === 1) fields.linkedExpense = candidates[0].id;
  }
}
