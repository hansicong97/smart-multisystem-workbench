import type { InvoiceRecord, ReadyExpense, SubsidyOptions, SubsidyState } from '../../shared/reimbursement.js';
import { amountText, EXPENSE_MAJOR, validDate } from './batch.js';
import { railwayCity } from './railway-stations.js';

export const defaultSubsidy: SubsidyOptions = { mode: 'auto', includeWeekends: true, includeHolidays: true, segments: [] };

const tier80 = new Set(['北京', '上海', '广州', '深圳']);
const tier60 = new Set([
  '天津', '重庆', '雄安新区', '石家庄', '太原', '呼和浩特', '沈阳', '长春', '哈尔滨', '南京', '杭州',
  '合肥', '福州', '南昌', '济南', '郑州', '武汉', '长沙', '南宁', '海口', '成都', '贵阳', '昆明', '拉萨',
  '西安', '兰州', '西宁', '银川', '乌鲁木齐', '大连', '青岛', '宁波', '厦门',
]);

// The annual notices list days off, including transferred days, rather than
// a fixed lunar-calendar rule. An uncovered year requires manual review.
const holidays: Record<string, readonly [string, string][]> = {
  // https://www.forestry.gov.cn/c/www/szxx/594663.jhtml
  2025: [['01-01', '01-01'], ['01-28', '02-04'], ['04-04', '04-06'], ['05-01', '05-05'], ['05-31', '06-02'], ['10-01', '10-08']],
  // https://www.beijing.gov.cn/cs/gncs/zcwj/202603/t20260327_4568275.html
  2026: [['01-01', '01-03'], ['02-15', '02-23'], ['04-04', '04-06'], ['05-01', '05-05'], ['06-19', '06-21'],
    ['09-25', '09-27'], ['10-01', '10-07']],
  // https://www.forestry.gov.cn/lyj/1/szxx/20261105/695102.html
  2027: [['01-01', '01-03'], ['02-05', '02-13'], ['04-03', '04-05'], ['05-01', '05-05'], ['06-09', '06-09'],
    ['09-15', '09-15'], ['10-01', '10-07']],
};

const dayMs = 86_400_000;
const compareInDay = (left: string, right: string) => left && right && left > right;

interface Stay {
  start: string;
  end: string;
  city: string;
  days: number;
  rate: number;
}

function countDays(start: string, end: string, options: SubsidyOptions): number | string {
  const startMs = Date.parse(start);
  const endMs = Date.parse(end);
  if (options.includeWeekends && options.includeHolidays) return (endMs - startMs) / dayMs + 1;
  let days = 0;
  for (let ms = startMs; ms <= endMs; ms += dayMs) {
    const day = new Date(ms);
    const [year, monthDay] = [day.getUTCFullYear(), day.toISOString().slice(5, 10)];
    if (!options.includeHolidays && !holidays[year]) return `${year} 年节假日安排未录入，请手工核定天数`;
    if (!options.includeWeekends && (day.getUTCDay() === 0 || day.getUTCDay() === 6)) continue;
    if (!options.includeHolidays && holidays[year].some(([first, last]) => monthDay >= first && monthDay <= last)) continue;
    days += 1;
  }
  return days;
}

function fromTickets(records: readonly InvoiceRecord[], options: SubsidyOptions): Stay[] | string {
  const tickets = records.filter(({ status, fields, rail }) => status !== 'excluded' && fields.kind === 'expense' &&
    (fields.category === '高铁票' || (!fields.category && rail)));
  if (tickets.length < 2) return '需要可配对的去程和返程火车票，也可手工核定';

  const legs = [];
  for (const { rail, fields } of tickets) {
    const from = rail && railwayCity(rail.from);
    const to = rail && railwayCity(rail.to);
    if (!rail || !from || !to) return '火车票起讫站或所属城市待核对，请手工核定';
    if (!validDate(fields.travelStart)) return '火车票缺少开车日期，请手工核定';
    if (from === to) return '存在同城火车票，行程归属待核对，请手工核定';
    legs.push({ from, to, depart: fields.travelStart, arrive: fields.travelEnd,
      departureTime: rail.departureTime, arrivalTime: rail.arrivalTime });
  }
  legs.sort((a, b) => a.depart.localeCompare(b.depart) || a.departureTime.localeCompare(b.departureTime));
  const origin = legs[0].from;
  if (legs.at(-1)?.to !== origin) return '火车票无法配成闭合行程，请手工核定';

  const stays: Stay[] = [];
  for (let i = 0; i < legs.length - 1; i += 1) {
    const leg = legs[i];
    const next = legs[i + 1];
    if (leg.to !== next.from || (leg.depart === next.depart &&
        (!leg.departureTime || !next.departureTime || leg.departureTime === next.departureTime))) {
      return '火车票的行程顺序或配对有歧义，请手工核定';
    }
    if (!validDate(leg.arrive)) return '火车票缺少到达日期，请在发票复核中补录或手工核定';
    if (leg.arrive < leg.depart || leg.arrive > next.depart ||
        (leg.arrive === leg.depart && compareInDay(leg.departureTime, leg.arrivalTime)) ||
        (leg.arrive === next.depart && compareInDay(leg.arrivalTime, next.departureTime))) {
      return '火车票的到达和离开时间有歧义，请手工核定';
    }
    if (leg.to === origin) continue;
    const prior = stays.at(-1);
    if (prior && prior.end >= leg.arrive) return '多段行程占用同一个自然日，请手工核定该日的档位';
    const days = countDays(leg.arrive, next.depart, options);
    if (typeof days === 'string') return days;
    stays.push({ city: leg.to, start: leg.arrive, end: next.depart, days, rate: tier80.has(leg.to) ? 80 : tier60.has(leg.to) ? 60 : 50 });
  }
  return stays;
}

function fromManual(options: SubsidyOptions): Stay[] | string {
  if (!options.segments.length) return '请补录结束日期、目的地、核定天数和日标准';
  const stays: Stay[] = [];
  const endDates = new Set<string>();
  for (const { end, city, days, rate } of options.segments) {
    if (!validDate(end) || !city.trim() || !/^[1-9]\d*$/u.test(days) || !rate) {
      return '请为每段行程补齐有效日期、目的地、核定天数和日标准';
    }
    if (endDates.has(end)) return '有多段核定行程使用同一个结束日，请合并并核对天数';
    endDates.add(end);
    stays.push({ start: '', end, city: city.trim().replace(/\s+/gu, ' '), days: Number(days), rate: Number(rate) });
  }
  return stays.sort((a, b) => a.end.localeCompare(b.end));
}

export function calculateSubsidy(records: readonly InvoiceRecord[], options: SubsidyOptions, hasSubsidy: boolean):
  { state: SubsidyState; expense?: ReadyExpense } {
  if (hasSubsidy) return { state: { options, status: 'existing', message: '批次已包含出差补贴，请核对现有费用' } };
  if (options.mode === 'off') return { state: { options, status: 'off', message: '本次不生成出差补贴' } };
  const stays = options.mode === 'auto' ? fromTickets(records, options) : fromManual(options);
  if (typeof stays === 'string') return { state: { options, status: 'pending', message: stays } };
  const latest = stays.at(-1);
  const payable = stays.filter(({ days }) => days > 0);
  if (!latest || !payable.length) return { state: { options, status: 'zero', message: '所选日期范围内没有计补天数' } };
  const amount = payable.reduce((total, { days, rate }) => total + BigInt(days) * BigInt(rate) * 100n, 0n);
  const summary = payable.map(({ start, end, city, days, rate }) =>
    (start && start !== end ? start + ' 至 ' : '') + `${end} ${city} ${days} 天×${rate} 元`).join(' · ');
  if (summary.length > 255) return { state: { options, status: 'pending', message: '行程摘要超出 OA 字段长度，请合并核定行程' } };
  const expense: ReadyExpense = {
    id: 'rail-travel-subsidy', generated: 'travelSubsidy', category: '差旅补贴', major: EXPENSE_MAJOR, minor: '出差补贴',
    date: latest.end, invoiceType: '其他发票', amount: amountText(amount), tax: '', invoiceNumber: '', summary,
    invoiceCode: '', note: '', dateSource: '出差结束日期', actualDateSource: '出差结束日期',
    invoiceDate: '', travelStart: stays[0].start, travelEnd: latest.end, attachments: [],
  };
  return { state: { options, status: 'ready', message: '' }, expense };
}
