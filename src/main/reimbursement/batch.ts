import {
  CATEGORY_MINORS, EXPENSE_CATEGORIES, INVOICE_TYPES,
} from '../../shared/reimbursement.js';
import type {
  ExpenseSortDate, FillExpense, InvoiceFields, InvoiceRecord, OaFields, ReadyExpense, ReimbursementExpense,
} from '../../shared/reimbursement.js';

export class ReimbursementError extends Error {}
export const EXPENSE_MAJOR = '差旅费';

export function cents(value: string): bigint | null {
  if (!/^[0-9]{1,14}(?:\.[0-9]{1,2})?$/u.test(value)) return null;
  const [whole, fraction = ''] = value.split('.');
  return BigInt(whole) * 100n + BigInt(fraction.padEnd(2, '0'));
}

export function amountText(value: bigint): string {
  return (value / 100n).toString() + '.' + (value % 100n).toString().padStart(2, '0');
}

export function totalOf(rows: readonly OaFields[]): string {
  return amountText(rows.reduce((total, row) => total + (cents(row.amount) ?? 0n), 0n));
}

export function validDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(value) || value.startsWith('0000')) return false;
  const parsed = new Date(value + 'T00:00:00Z');
  return Number.isFinite(parsed.valueOf()) && parsed.toISOString().slice(0, 10) === value;
}

export function dateFor(fields: Pick<InvoiceFields, 'category' | 'dateSource' | 'invoiceDate' | 'travelStart' | 'travelEnd' | 'manualDate'>):
  [ReadyExpense['actualDateSource'], string] {
  let source = fields.dateSource;
  if (source === '自动') {
    if (fields.category === '高铁票' || fields.category === '机票') source = '乘坐日期';
    else if (fields.category === '差旅补贴') source = '出差结束日期';
    else source = '开票日期';
  }
  const values = {
    乘坐日期: fields.travelStart,
    开票日期: fields.invoiceDate,
    出差结束日期: fields.travelEnd,
    手动日期: fields.manualDate,
  };
  return [source, values[source]];
}

export function rowProblems(row: ReadyExpense): string[] {
  const errors: string[] = [];
  const total = cents(row.amount);
  const tax = cents(row.tax);
  if (row.major !== EXPENSE_MAJOR || !CATEGORY_MINORS[row.category]?.some((minor) => minor === row.minor)) {
    errors.push('费用大类或小类与票据分类不符');
  }
  if (!INVOICE_TYPES.some((type) => type === row.invoiceType)) errors.push('请选择发票类型');
  if (!validDate(row.date)) errors.push('请填写有效的' + row.actualDateSource);
  if (total === null) errors.push('请填写有效的价税合计');
  if (row.tax !== '' && (tax === null || (total !== null && tax > total))) errors.push('请核对税额');
  if (row.category === '差旅补贴' ? row.invoiceNumber !== '' : !/^\d{8,24}$/u.test(row.invoiceNumber)) {
    errors.push(row.category === '差旅补贴' ? '差旅补贴的票号应留空' : '请填写有效的发票号码');
  }
  if (row.invoiceCode !== '' && !/^\d{10,12}$/u.test(row.invoiceCode)) errors.push('请核对发票代码');
  if (!row.summary.trim() || row.summary.length > 500) errors.push('请填写 500 字以内的 OA 摘要');
  return errors;
}

function expenseCandidate(record: InvoiceRecord): FillExpense | null {
  const fields = record.fields;
  if (fields.kind !== 'expense') return null;
  const [actualDateSource, date] = dateFor(fields);
  return {
    id: record.id, category: fields.category, major: EXPENSE_MAJOR, minor: fields.minor,
    date, dateSource: fields.dateSource, actualDateSource, invoiceType: fields.invoiceType,
    invoiceNumber: fields.invoiceNumber, invoiceCode: fields.invoiceCode,
    amount: fields.amount, tax: fields.tax, summary: fields.summary, note: fields.note,
    invoiceDate: fields.invoiceDate, travelStart: fields.travelStart, travelEnd: fields.travelEnd,
    attachments: [{ sourceId: record.sourceId, page: record.page, role: 'original' }],
  };
}

export function expenseFromRecord(record: InvoiceRecord): ReadyExpense | null {
  const expense = expenseCandidate(record);
  return expense?.category ? { ...expense, category: expense.category } : null;
}

function expenseSortDate(expense: FillExpense): ExpenseSortDate {
  const subsidy = expense.category === '差旅补贴';
  const consumption = subsidy ? expense.travelEnd : expense.travelStart;
  if (validDate(consumption)) {
    const taxi = expense.category === '出租车电子票' || expense.category === '出租车实体票';
    return { date: consumption, source: subsidy ? '出差结束日期' : taxi ? '消费日期' : '乘坐日期' };
  }
  if (validDate(expense.invoiceDate)) {
    return { date: expense.invoiceDate, source: subsidy ? '补贴日期' : '开票日期' };
  }
  return { date: '', source: '导入顺序' };
}

const dateGroup: Record<ExpenseSortDate['source'], number> = {
  乘坐日期: 0, 消费日期: 0, 出差结束日期: 0, 开票日期: 1, 补贴日期: 1, 导入顺序: 2,
};

export function sortExpenses(expenses: readonly FillExpense[]): ReimbursementExpense[] {
  const categoryOrder = (category: FillExpense['category']) =>
    category ? EXPENSE_CATEGORIES.indexOf(category) : EXPENSE_CATEGORIES.length;
  // Stable sorting keeps the import order within each equal date group.
  return expenses.map((expense) => ({ ...expense, sortDate: expenseSortDate(expense) })).sort((a, b) =>
    categoryOrder(a.category) - categoryOrder(b.category) ||
    dateGroup[a.sortDate.source] - dateGroup[b.sortDate.source] ||
    a.sortDate.date.localeCompare(b.sortDate.date));
}

export function moveExpense<T extends FillExpense>(
  expenses: readonly T[], expenseId: string, targetId: string, position: 'before' | 'after',
): { category: FillExpense['category']; expenses: T[] } | null {
  const from = expenses.findIndex(({ id }) => id === expenseId);
  const target = expenses.find(({ id }) => id === targetId);
  const expense = expenses[from];
  if (!expense || !target) throw new ReimbursementError('费用行已变化，请重新选择');
  if (expense.category !== target.category) throw new ReimbursementError('请在同一票据分类内调整顺序');
  if (expenseId === targetId) return null;

  const reordered = expenses.filter(({ id }) => id !== expenseId);
  const anchor = reordered.findIndex(({ id }) => id === targetId);
  const destination = position === 'before' ? anchor : anchor + 1;
  if (destination === from) return null;
  reordered.splice(destination, 0, expense);
  return { category: expense.category, expenses: reordered };
}

export function applyExpenseOrder<T extends FillExpense>(
  defaultOrder: readonly T[], manualOrder: ReadonlyMap<FillExpense['category'], readonly string[]>,
): T[] {
  const groups = new Map<FillExpense['category'], T[]>();
  for (const expense of defaultOrder) {
    const group = groups.get(expense.category);
    if (group) group.push(expense);
    else groups.set(expense.category, [expense]);
  }
  return [...groups].flatMap(([category, group]) => {
    const ids = manualOrder.get(category);
    if (!ids?.length) return group;
    const remaining = new Map(group.map((expense) => [expense.id, expense]));
    const ordered: T[] = [];
    for (const id of ids) {
      const expense = remaining.get(id);
      if (expense) ordered.push(expense);
      remaining.delete(id);
    }
    return [...ordered, ...remaining.values()];
  });
}

export function buildFillExpenses(records: readonly InvoiceRecord[]): ReimbursementExpense[] {
  const expenses: FillExpense[] = [];
  for (const record of records) {
    if (record.status === 'excluded') continue;
    const expense = expenseCandidate(record);
    if (!expense) continue;
    if (!expense.category) expense.major = '';
    if (!expense.category || !CATEGORY_MINORS[expense.category].some((minor) => minor === expense.minor)) expense.minor = '';
    if (!validDate(expense.date)) expense.date = '';
    const amount = cents(expense.amount);
    if (amount === null) expense.amount = '';
    const tax = cents(expense.tax);
    if (tax === null || (amount !== null && tax > amount) ||
        (record.status !== 'reviewed' && record.warnings.some((warning) => warning.includes('税额之和与价税合计不一致')))) expense.tax = '';
    if (!/^\d{8,24}$/u.test(expense.invoiceNumber) || expense.category === '差旅补贴') expense.invoiceNumber = '';
    if (!expense.summary.trim() || expense.summary.length > 500) expense.summary = '';
    const useful = expense.minor || expense.invoiceType || expense.date || expense.amount || expense.invoiceNumber || expense.summary;
    if (useful) expenses.push(expense);
  }
  const byId = new Map(expenses.map((expense) => [expense.id, expense]));
  for (const record of records) {
    if (record.status !== 'reviewed' || record.fields.kind !== 'support') continue;
    const expense = byId.get(record.fields.linkedExpense);
    if (expense && !expense.attachments.some((item) => item.sourceId === record.sourceId)) {
      expense.attachments.push({ sourceId: record.sourceId, page: record.page, role: 'support' });
    }
  }
  return sortExpenses(expenses);
}

export function reviewProblems(record: InvoiceRecord, records: readonly InvoiceRecord[]): string[] {
  if (record.fields.kind === 'support') {
    const target = records.find((row) => row.id === record.fields.linkedExpense);
    return target?.fields.kind === 'expense' && target.status !== 'excluded' && target.sourceId !== record.sourceId
      ? [] : ['请将附件关联到另一份有效的费用原件'];
  }
  const row = expenseFromRecord(record);
  return row ? rowProblems(row) : ['请选择票据分类'];
}

export function batchProblems(expenses: readonly ReadyExpense[]): string[] {
  const errors: string[] = [];
  if (!expenses.length) errors.push('批次需要至少一条费用');
  if (new Set(expenses.map(({ id }) => id)).size !== expenses.length) errors.push('清单包含重复明细 ID');
  const invoiceCodes = new Map<string, Set<string>>();
  for (const expense of expenses) {
    if (!expense.invoiceNumber) continue;
    const codes = invoiceCodes.get(expense.invoiceNumber) ?? new Set<string>();
    if (codes.has(expense.invoiceCode) || codes.has('') || (!expense.invoiceCode && codes.size)) {
      errors.push('批次包含重复票号，请核对并排除重复记录');
    }
    codes.add(expense.invoiceCode);
    invoiceCodes.set(expense.invoiceNumber, codes);
  }
  return [...new Set(errors)];
}
