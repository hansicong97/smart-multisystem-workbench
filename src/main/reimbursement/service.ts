import { dialog } from 'electron';
import type { BrowserWindow } from 'electron';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, open, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { OA_FIELD_LABELS } from '../../shared/reimbursement.js';
import type {
  AttachmentResult, FillExpense, FillResult, FormPreview, ImportIssue, InvoiceRecord, OaFields,
  ReimbursementCommand, ReimbursementExpense, ReimbursementReply, ReimbursementState, SubsidyOptions, SubsidyState,
} from '../../shared/reimbursement.js';
import { applyExpenseOrder, buildFillExpenses, moveExpense, ReimbursementError, reviewProblems, sortExpenses, totalOf } from './batch.js';
import { readV2 } from './csv-v2.js';
import type { FileTask, FileTaskName, FileTaskOutput } from './file-worker.js';
import { ExpenseWriteError, fieldsToFill, invoiceAttachmentRow, planRows, readForm, verifyFormTotal, writeExpense } from './oa-form.js';
import type { FormState, RowBinding } from './oa-form.js';
import { sameTarget } from '../oa-form-target.js';
import type { FormTarget } from '../oa-form-target.js';
import { verifiedPdf } from './sources.js';
import type { StoredPdf } from './sources.js';
import { ReimbursementAttachments } from './attachment.js';
import { calculateSubsidy, defaultSubsidy } from './travel-subsidy.js';

type Progress = NonNullable<ReimbursementState['progress']>;
type ImportOutput = FileTaskOutput<'files'>;
const windowClosed = '窗口已关闭';
const cancelled = '已取消文件处理';
const removeFolder = (folder: string) => rm(folder, { recursive: true, force: true, maxRetries: 3 });
const occupied = (form: FormState, except?: string) => JSON.stringify(form.rows.filter(({ blank, key }) => !blank && key !== except));
type InvoiceUpload = { expenseId: string; sourceId: string };
const attachmentKey = ({ expenseId, sourceId }: InvoiceUpload) => JSON.stringify([expenseId, sourceId]);

function invoiceUploads(expenses: readonly FillExpense[]): InvoiceUpload[] {
  return expenses.filter(({ invoiceType }) => invoiceType.includes('电子')).flatMap(({ attachments, id }) =>
    Array.from(new Set(attachments.filter(({ role }) => role === 'original').map(({ sourceId }) => sourceId)),
      (sourceId) => ({ expenseId: id, sourceId })),
  );
}

function issuedError(error: unknown, fallback: string): string {
  return error instanceof ReimbursementError ? error.message : fallback;
}

function taskInWorker<K extends FileTaskName>(
  task: Extract<FileTask, { type: K }>,
  signal: AbortSignal,
  onProgress?: (progress: { done: number; total: number }) => void,
): Promise<FileTaskOutput<K>> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./file-worker.js', import.meta.url), { workerData: task, stdout: true, stderr: true });
    // PDF diagnostics are local to the worker and may include document data.
    worker.stdout.resume();
    worker.stderr.resume();
    let done = false;
    const finish = (receive: () => void) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      worker.terminate().then(receive, receive);
    };
    const abort = () => finish(() => reject(new ReimbursementError(cancelled)));
    const timer = setTimeout(() => finish(() => reject(new ReimbursementError('处理文件超时，请缩小批次后重试'))),
      task.type === 'image' ? 30_000 : 5 * 60_000);
    signal.addEventListener('abort', abort, { once: true });
    worker.on('message', (message) => {
      if (done) return;
      if (message.progress) onProgress?.(message.progress);
      else if (message.error) finish(() => reject(new ReimbursementError(message.error)));
      else finish(() => resolve(message.output));
    });
    worker.on('error', () => finish(() => reject(new ReimbursementError('本地文件处理进程启动失败'))));
    worker.on('exit', () => finish(() => reject(new ReimbursementError('本地文件处理进程已退出'))));
  });
}

async function discardAbandonedFolders(root: string) {
  const entries = await readdir(root, { withFileTypes: true });
  for (const dir of entries) {
    const match = /^batch-(\d+)-[A-Za-z0-9]+$/u.exec(dir.name);
    if (!match || !dir.isDirectory()) continue;
    try {
      process.kill(Number(match[1]), 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') await removeFolder(join(root, dir.name)).catch(() => {});
    }
  }
}

interface PreviewBinding {
  view: FormPreview;
  target: FormTarget;
  before: FormState;
  version: number;
}

export class Reimbursement {
  #folder: string | undefined;
  #input: ReimbursementState['input'] = null;
  #sources = new Map<string, StoredPdf>();
  #issues: ImportIssue[] = [];
  #records: InvoiceRecord[] = [];
  #defaultExpenses: ReimbursementExpense[] = [];
  #expenses: ReimbursementExpense[] = [];
  #manualOrder = new Map<FillExpense['category'], string[]>();
  #subsidyOptions: SubsidyOptions = defaultSubsidy;
  #subsidy: SubsidyState | null = null;
  #blockers: string[] = [];
  #version = 0;
  #progress: Progress | null = null;
  #preview: PreviewBinding | null = null;
  #result: FillResult | null = null;
  #attachments = new ReimbursementAttachments();
  #attachmentResults: AttachmentResult[] = [];
  #writtenRows = new Map<string, RowBinding>();
  #uncertain = new Map<string, string>();
  #fileJob: AbortController | undefined;
  #imageJob: AbortController | undefined;
  #closed = false;

  constructor(
    private readonly window: BrowserWindow,
    private readonly cacheRoot: string,
    private readonly targets: () => FormTarget[],
    private readonly publish: (state: ReimbursementState) => void,
  ) {}

  async handle(command: ReimbursementCommand): Promise<ReimbursementReply> {
    try {
      if (this.#closed) throw new ReimbursementError(windowClosed);
      switch (command.type) {
        case 'state':
          return { state: this.#snapshot() };
        case 'cancel':
          this.#fileJob?.abort();
          break;
        case 'pageImage':
          return { image: await this.#image(command.sourceId, command.page) };
        case 'savePdf':
          return { saved: await this.#save(command.sourceId) };
        default:
          this.#requireIdle();
          switch (command.type) {
            case 'importFiles':
              await this.#import('files');
              break;
            case 'importCsv':
              await this.#import('csv');
              break;
            case 'clear':
              await this.#clear();
              break;
            case 'edit': {
              const record = this.#record(command.id);
              if (JSON.stringify(record.fields) === JSON.stringify(command.fields)) break;
              if (record.fields.tax !== command.fields.tax || record.fields.amount !== command.fields.amount) {
                record.warnings = record.warnings.filter((warning) => !warning.includes('税额之和与价税合计不一致'));
              }
              record.fields = command.fields;
              record.status = 'pending';
              for (const support of this.#records) {
                if (support.fields.linkedExpense === record.id && support.status === 'reviewed') support.status = 'pending';
              }
              this.#recalculate();
              break;
            }
            case 'review': {
              const record = this.#record(command.id);
              const errors = reviewProblems(record, this.#records);
              if (errors.length) throw new ReimbursementError(errors.join('，'));
              record.status = 'reviewed';
              this.#recalculate();
              break;
            }
            case 'exclude':
              this.#record(command.id).status = command.excluded ? 'excluded' : 'pending';
              this.#recalculate();
              break;
            case 'dismissIssue': {
              const issue = this.#issues.find(({ id, kind }) => id === command.id && kind === 'failed');
              if (!issue) throw new ReimbursementError('请选择一条导入失败记录');
              issue.excluded = command.excluded;
              this.#recalculate();
              break;
            }
            case 'reorderExpense': {
              this.#requireBatchVersion(command.batchVersion);
              const moved = moveExpense(this.#expenses, command.expenseId, command.targetId, command.position);
              if (!moved) break;
              this.#expenses = moved.expenses;
              this.#manualOrder.set(moved.category, this.#expenseIds(moved.category));
              this.#invalidatePreview();
              break;
            }
            case 'restoreExpenseOrder':
              this.#requireBatchVersion(command.batchVersion);
              if (!this.#manualOrder.size) break;
              this.#manualOrder.clear();
              this.#expenses = this.#defaultExpenses;
              this.#invalidatePreview();
              break;
            case 'setSubsidy':
              if (this.#input !== 'files') throw new ReimbursementError('请在发票文件批次中计算差旅补贴');
              if (JSON.stringify(this.#subsidyOptions) === JSON.stringify(command.options)) break;
              this.#subsidyOptions = command.options;
              this.#recalculate();
              break;
            case 'preview':
              await this.#plan(command.includeTax);
              break;
            case 'fill': {
              const uploads = command.uploadInvoices ? invoiceUploads(this.#expenses) : [];
              try {
                await this.#fill(command.token, command.includeTax, uploads);
              } catch (error) {
                this.#failAttachments(uploads, issuedError(error, 'OA 填写未开始，请核对原单后重试'));
                throw error;
              }
              break;
            }
            case 'retryAttachments':
              await this.#retryAttachments(command.includeTax);
              break;
          }
      }
      this.#emit();
      return { state: this.#snapshot() };
    } catch (error) {
      this.#emit();
      return { state: this.#snapshot(), error: issuedError(error, '报销操作失败，请核对材料或 OA 页面后重试') };
    }
  }

  dispose() {
    this.#closed = true;
    this.#fileJob?.abort();
    this.#imageJob?.abort();
    if (this.#folder) void removeFolder(this.#folder).catch(() => {});
  }

  #snapshot(): ReimbursementState {
    const preview = this.#preview;
    return {
      input: this.#input, records: this.#records, batchVersion: this.#version, manuallyOrdered: this.#manualOrder.size > 0,
      sources: [...this.#sources.values()].map(({ id, size, sha256, name, locations }) => ({ id, size, sha256, name, locations })),
      issues: this.#issues, expenses: this.#expenses, subsidy: this.#subsidy, blockers: this.#blockers, progress: this.#progress,
      preview: preview && this.#isCurrent(preview.target) ? preview.view : null,
      result: this.#result,
      attachmentResults: this.#attachmentResults,
    };
  }

  #isCurrent(target: FormTarget): boolean {
    return !this.#closed && this.targets().some((candidate) => sameTarget(candidate, target));
  }

  #emit() {
    if (!this.#closed) this.publish(this.#snapshot());
  }

  #requireIdle() {
    if (this.#progress) throw new ReimbursementError('请等待当前报销操作结束');
  }

  #requireBatchVersion(version: number) {
    if (version !== this.#version) throw new ReimbursementError('本批费用已变化，请重新调整顺序');
  }

  #record(id: string) {
    const record = this.#records.find((item) => item.id === id);
    if (!record) throw new ReimbursementError('票据已从当前批次移除');
    return record;
  }

  #source(id: string) {
    const source = this.#sources.get(id);
    if (!source) throw new ReimbursementError('原件已从当前批次移除');
    return source;
  }

  #invalidatePreview() {
    this.#version += 1;
    this.#preview = null;
    this.#result = null;
  }

  #expenseIds(category: FillExpense['category']) {
    return this.#expenses.filter((expense) => expense.category === category).map(({ id }) => id);
  }

  #recalculate() {
    this.#invalidatePreview();
    if (this.#input !== 'files') {
      this.#subsidy = this.#expenses.some(({ category }) => category === '差旅补贴')
        ? calculateSubsidy([], this.#subsidyOptions, true).state : null;
      return;
    }
    const expenses = buildFillExpenses(this.#records);
    const { expense, state } = calculateSubsidy(this.#records, this.#subsidyOptions,
      expenses.some(({ category }) => category === '差旅补贴'));
    this.#subsidy = state;
    this.#defaultExpenses = expense ? sortExpenses([...expenses, expense]) : expenses;
    this.#expenses = this.#manualOrder.size ? applyExpenseOrder(this.#defaultExpenses, this.#manualOrder) : this.#defaultExpenses;
    for (const category of this.#manualOrder.keys()) this.#manualOrder.set(category, this.#expenseIds(category));
    const viableAttachments = new Set(invoiceUploads(this.#expenses).map(attachmentKey));
    this.#attachmentResults = this.#attachmentResults.filter((result) => viableAttachments.has(attachmentKey(result)));
    this.#blockers = this.#expenses.length ? [] : ['当前批次没有识别到可填写的费用字段，可查看原件补录'];
  }

  #setProgress(label: string, done = 0, total = 0) {
    this.#progress = { label, done, total };
    this.#emit();
  }

  async #import(input: 'files' | 'csv') {
    if (this.#input) throw new ReimbursementError('请先清空当前批次');
    const job = new AbortController();
    this.#fileJob = job;
    this.#setProgress('选择报销材料');
    let folder: string | undefined;
    try {
      const isFiles = input === 'files';
      const pick = await dialog.showOpenDialog(this.window, {
        title: isFiles ? '选择 PDF 和 ZIP' : '选择 可填写清单.csv',
        properties: isFiles ? ['openFile', 'multiSelections'] : ['openFile'],
        filters: [{ name: isFiles ? '发票材料' : '已复核清单 (csv)', extensions: isFiles ? ['pdf', 'zip'] : ['csv'] }],
      });
      if (pick.canceled || !pick.filePaths.length || job.signal.aborted) return;
      const batch = isFiles ? null : await readV2(pick.filePaths[0]);
      let root = '';
      if (batch?.attachments.length) {
        const sourceFolder = await dialog.showOpenDialog(this.window, {
          title: '选择原件根目录', properties: ['openDirectory'],
        });
        if (sourceFolder.canceled || !sourceFolder.filePaths.length || job.signal.aborted) return;
        root = sourceFolder.filePaths[0];
      }
      await mkdir(this.cacheRoot, { recursive: true, mode: 0o700 });
      await discardAbandonedFolders(this.cacheRoot);
      folder = await mkdtemp(join(this.cacheRoot, 'batch-' + process.pid + '-'));
      const label = isFiles ? '读取并识别发票材料' : '核验清单与原件';
      this.#setProgress(label);
      const progress = ({ done, total }: { done: number; total: number }) => this.#setProgress(label, done, total);
      const result: ImportOutput = batch
        ? await taskInWorker<'csv'>({ type: 'csv', batch, folder, root }, job.signal, progress)
        : await taskInWorker<'files'>({ type: 'files', paths: pick.filePaths, folder }, job.signal, progress);
      if (job.signal.aborted || this.#closed) return;
      this.#folder = folder;
      folder = undefined;
      this.#input = input;
      this.#sources = new Map(result.sources.map((source) => [source.id, source]));
      this.#records = result.records;
      this.#issues = result.issues;
      this.#defaultExpenses = sortExpenses(result.expenses);
      this.#expenses = this.#defaultExpenses;
      this.#blockers = [];
      this.#recalculate();
    } finally {
      if (folder) await removeFolder(folder);
      this.#fileJob = undefined;
      this.#progress = null;
    }
  }

  async #clear() {
    this.#preview = null;
    this.#version += 1;
    this.#imageJob?.abort();
    this.#setProgress('清空本地批次');
    try {
      if (this.#folder) await removeFolder(this.#folder);
      this.#folder = undefined;
      this.#input = null;
      this.#sources.clear();
      this.#records = [];
      this.#issues = [];
      this.#expenses = [];
      this.#defaultExpenses = [];
      this.#manualOrder.clear();
      this.#subsidyOptions = defaultSubsidy;
      this.#subsidy = null;
      this.#blockers = [];
      this.#result = null;
      this.#attachmentResults = [];
    } finally {
      this.#progress = null;
    }
  }

  async #image(sourceId: string, page: number) {
    const source = this.#source(sourceId);
    this.#imageJob?.abort();
    const job = new AbortController();
    this.#imageJob = job;
    try {
      return await taskInWorker<'image'>({ type: 'image', source, page }, job.signal);
    } finally {
      if (this.#imageJob === job) this.#imageJob = undefined;
    }
  }

  async #save(id: string): Promise<boolean> {
    const source = this.#source(id);
    const safeName = source.name.replace(/[<>:"/\\|?*\x00-\x1f]/gu, '_').replace(/^[. ]+|[. ]+$/gu, '') || '发票原件.pdf';
    const chosen = await dialog.showSaveDialog(this.window, {
      title: '保存 PDF 附件', defaultPath: safeName, filters: [{ name: 'PDF', extensions: ['pdf'] }],
    });
    if (chosen.canceled || !chosen.filePath || this.#closed) return false;
    const data = await verifiedPdf(source);
    let handle;
    try {
      handle = await open(chosen.filePath, 'wx', 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new ReimbursementError('同名文件已存在，请选择新名称');
      throw error;
    }
    try {
      try { await handle.writeFile(data); } finally { await handle.close(); }
    } catch (error) {
      await rm(chosen.filePath, { force: true });
      throw error;
    }
    return true;
  }

  #expenseIdentity(expense: FillExpense): string {
    if (expense.generated) return 'generated:' + expense.generated;
    const original = expense.attachments.find(({ role }) => role === 'original');
    const source = original && this.#sources.get(original.sourceId);
    return source && original ? source.sha256 + ':' + original.page : 'csv:' + expense.id;
  }

  #remember(expense: FillExpense, form: FormState, row: FormState['rows'][number]) {
    this.#writtenRows.set(this.#expenseIdentity(expense), { key: row.key, instance: form.instance, fields: row.fields });
  }

  #planRows(form: FormState, includeTax: boolean) {
    const bindings = new Map<string, RowBinding>();
    for (const expense of this.#expenses) {
      const binding = this.#writtenRows.get(this.#expenseIdentity(expense));
      if (binding) bindings.set(expense.id, binding);
    }
    const entries = planRows(form.rows, this.#expenses, includeTax,
      { instance: form.instance, cap4: form.kind === 'cap4', bindings });
    return entries.map((entry, index) => {
      const id = this.#expenseIdentity(this.#expenses[index]);
      const prior = this.#uncertain.get(id);
      if (!prior) return entry;
      if (prior === occupied(form) || entry.status === 'matched') {
        this.#uncertain.delete(id);
        return entry;
      }
      return { expenseId: entry.expenseId, status: 'conflict' as const, reason: '上次写入结果待核对，请在 OA 确认对应费用行' };
    });
  }

  async #plan(includeTax: boolean) {
    this.#preview = null;
    this.#result = null;
    if (!this.#expenses.length) throw new ReimbursementError('当前批次没有可填写的费用');
    this.#setProgress('核对 OA 表单');
    try {
      const candidates = await Promise.all(this.targets().map(async (target) => ({ target, before: await readForm(target) })));
      const usable = candidates.filter(({ target, before }) => before && this.#isCurrent(target));
      if (usable.length !== 1 || !usable[0].before) {
        throw new ReimbursementError('当前页面未识别到唯一可编辑的差旅报销表单');
      }
      const { target, before } = usable[0];
      const entries = this.#planRows(before, includeTax);
      this.#preview = { target, before, version: this.#version, view: {
        token: randomUUID(), pageId: target.pageId, account: before.account, document: before.document,
        includeTax, total: totalOf(this.#expenses.filter((_, index) => entries[index].status !== 'conflict')), entries,
      } };
    } finally {
      this.#progress = null;
    }
  }

  async #fill(token: string | undefined, includeTax: boolean, uploads: InvoiceUpload[]) {
    if (!token) await this.#plan(includeTax);
    const prepared = this.#preview;
    if (!prepared || (token && prepared.view.token !== token) || !this.#isCurrent(prepared.target) ||
        prepared.version !== this.#version || prepared.view.includeTax !== includeTax) {
      throw new ReimbursementError('目标 OA 页面或填写参数已变化，请重新预览');
    }
    this.#preview = null;
    const { target, view, before } = prepared;
    const result: FillResult = { filled: 0, updated: 0, matched: 0, remaining: 0, readRows: [], pendingRows: [], message: '', details: [] };
    const mapped = new Map(this.#expenses.map((expense, index) => [expense.id, { expense, ordinal: index + 1 }]));
    const detailed = new Set<string>();
    const uploadBlocks = new Map<string, string>();
    const finish = (expense: FillExpense, ordinal: number, row: FormState['rows'][number] | undefined,
      written: readonly (keyof OaFields)[], reason?: string) => {
      const available = fieldsToFill(expense, includeTax, before.kind === 'cap4');
      const omitted = (Object.keys(OA_FIELD_LABELS) as Array<keyof OaFields>).filter((field) =>
        !available.includes(field) && !row?.fields[field] && (field !== 'tax' || includeTax) &&
        (field !== 'invoiceNumber' || expense.category !== '差旅补贴'));
      if (reason || omitted.length || written.length) {
        result.details.push({ expenseId: expense.id, written: written.map((field) => OA_FIELD_LABELS[field]),
          omitted: omitted.map((field) => OA_FIELD_LABELS[field]), reason });
      }
      detailed.add(expense.id);
      if (reason || !row) result.pendingRows.push(ordinal);
      if (row && written.length) result.readRows.push(ordinal);
    };
    const label = '填写并回读 OA';
    this.#setProgress(label, 0, view.entries.length);
    try {
      let expected = await readForm(target);
      if (!expected || !this.#isCurrent(target) || JSON.stringify(expected) !== JSON.stringify(before)) {
        throw new ReimbursementError('OA 明细在确认后发生变化，请重新预览');
      }
      for (const [index, entry] of view.entries.entries()) {
        if (!this.#isCurrent(target)) throw new ReimbursementError('目标 OA 页面已变化，请返回原单重新预览');
        const { expense, ordinal } = mapped.get(entry.expenseId)!;
        let row = expected.rows.find(({ key }) => key === entry.rowKey);
        if (entry.status === 'conflict') {
          finish(expense, ordinal, row, [], entry.reason);
          continue;
        }
        const original = expense.attachments.find(({ role }) => role === 'original');
        try {
          if (original) await verifiedPdf(this.#source(original.sourceId));
        } catch (error) {
          const reason = issuedError(error, '票据原件不可用');
          uploadBlocks.set(expense.id, reason);
          finish(expense, ordinal, row, [], reason);
          continue;
        }
        if (!this.#isCurrent(target)) throw new ReimbursementError('目标 OA 页面已变化，请返回原单重新预览');
        if (entry.status === 'matched' && row) {
          result.matched += 1;
        } else {
          const id = this.#expenseIdentity(expense);
          this.#uncertain.set(id, occupied(expected));
          try {
            const written = await writeExpense(target, expected, expense, entry);
            expected = written.snapshot;
            row = written.row;
            this.#remember(expense, expected, row);
            this.#uncertain.delete(id);
            if (entry.status === 'new') result.filled += 1;
            else result.updated += 1;
          } catch (error) {
            const after = await readForm(target);
            const key = error instanceof ExpenseWriteError && error.rowKey;
            const affected = key && after?.rows.find((item) => item.key === key && !item.blank);
            const reason = issuedError(error, '未能写入当前费用，请在 OA 核对');
            uploadBlocks.set(expense.id, reason);
            finish(expense, ordinal, affected || undefined, [], reason);
            if (!after || !this.#isCurrent(target) || occupied(after, key || undefined) !== occupied(expected, key || undefined)) {
              throw new ReimbursementError(reason);
            }
            if (affected) this.#remember(expense, after, affected);
            this.#uncertain.delete(id);
            expected = after;
            continue;
          }
        }
        if (row) this.#remember(expense, expected, row);
        finish(expense, ordinal, row, entry.fields ?? [], entry.reason);
        this.#setProgress(label, index + 1, view.entries.length);
      }
      verifyFormTotal(expected);
      result.message = result.pendingRows.length ? '部分费用待在 OA 核对' :
        result.details.some(({ omitted }) => omitted.length) ? '已填写已识别字段，部分字段留空' : '已填入 OA，待人工核对';
      if (uploads.length) await this.#uploadInvoices(target, expected, uploads, includeTax, uploadBlocks);
    } catch (error) {
      result.message = issuedError(error, 'OA 填写已暂停，请核对已填行后重新预览');
      this.#failAttachments(uploads, result.message);
    } finally {
      for (const { expense, ordinal } of mapped.values()) {
        if (!detailed.has(expense.id)) finish(expense, ordinal, undefined, [], '本次尚未处理');
      }
      for (const record of this.#records) {
        if (record.status === 'excluded' || mapped.has(record.id)) continue;
        const reason = record.fields.kind === 'support' ? '行程单或支持附件不生成费用行' :
          record.warnings[0] ?? '没有可写入的费用字段';
        result.details.push({ expenseId: record.id, written: [], omitted: [], reason });
      }
      result.remaining = result.pendingRows.length;
      this.#result = result;
      this.#progress = null;
    }
  }

  async #retryAttachments(includeTax: boolean) {
    const failed = new Set(this.#attachmentResults.filter(({ status }) => status === 'failed').map(attachmentKey));
    const uploads = invoiceUploads(this.#expenses).filter((upload) => failed.has(attachmentKey(upload)));
    if (!uploads.length) return;
    this.#preview = null;
    this.#setProgress('核对 OA 附件');
    try {
      const [target] = this.targets();
      const form = target && await readForm(target);
      if (!form || !this.#isCurrent(target)) throw new ReimbursementError('请返回该发票所在的 OA 单据再重试');
      await this.#uploadInvoices(target, form, uploads, includeTax);
    } catch (error) {
      this.#failAttachments(uploads, issuedError(error, '请核对 OA 费用行后重试附件'));
    } finally {
      this.#progress = null;
    }
  }

  #recordAttachments(results: AttachmentResult[]) {
    if (!results.length) return;
    const byOriginal = new Map(this.#attachmentResults.map((result) => [attachmentKey(result), result]));
    for (const result of results) byOriginal.set(attachmentKey(result), result);
    this.#attachmentResults = [...byOriginal.values()];
  }

  #failAttachments(uploads: readonly InvoiceUpload[], message: string) {
    this.#recordAttachments(uploads.map((upload) => ({ ...upload, status: 'failed', message })));
  }

  async #uploadInvoices(target: FormTarget, form: FormState, uploads: InvoiceUpload[], includeTax: boolean,
    blocks?: ReadonlyMap<string, string>) {
    verifyFormTotal(form, true);
    const expenses = new Map(this.#expenses.map((expense) => [expense.id, expense]));
    const entries = new Map(this.#planRows(form, includeTax).map((entry) => [entry.expenseId, entry]));
    const label = '挂载电子发票到 OA';
    this.#setProgress(label, 0, uploads.length);
    for (const [index, upload] of uploads.entries()) {
      const { expenseId, sourceId } = upload;
      try {
        if (!this.#isCurrent(target)) throw new ReimbursementError('OA 单据已切换，请返回原单重试');
        const reason = blocks?.get(expenseId);
        if (reason) throw new ReimbursementError(reason);
        const expense = expenses.get(expenseId)!;
        const resolved = invoiceAttachmentRow(form, expense, entries.get(expenseId), includeTax);
        if ('reason' in resolved) throw new ReimbursementError(resolved.reason);
        const status = await this.#attachments.upload(target, form, resolved.row, this.#source(sourceId), () => this.#isCurrent(target));
        this.#recordAttachments([{ ...upload, status }]);
      } catch (error) {
        this.#failAttachments([upload], issuedError(error, 'OA 附件上传失败，请核对原单'));
      }
      this.#setProgress(label, index + 1, uploads.length);
    }
  }
}
