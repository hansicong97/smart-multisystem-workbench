import type { FormTarget } from '../oa-form-target.js';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import type { FormState } from './oa-form.js';
import { readForm, verifyFormTotal } from './oa-form.js';
import { ReimbursementError } from './batch.js';
import { IMPORT_LIMITS, verifiedPdf } from './sources.js';
import type { StoredPdf } from './sources.js';

type Row = FormState['rows'][number];
type Operation = {
  instance: string;
  reference: string;
  name: string;
  action: 'open' | 'inspect' | 'upload' | 'cancel';
  encoded?: string;
};

function attachmentInForm(operation: Operation) {
  const host = window.top;
  if (!host || host.location.origin !== location.origin) return null;
  const doc = host.document;
  const tableInstances = (window as Window & { __smswReimbursementForms?: WeakMap<HTMLTableElement, string> })
    .__smswReimbursementForms;
  const areas = document.querySelectorAll('[id="attachmentArea' + operation.reference + '"]');
  if (areas.length !== 1) return null;
  const area = areas[0];
  const cell = area.closest('td');
  const row = cell?.closest('tr');
  const table = row?.closest('table.xdRepeatingTable') as HTMLTableElement | null;
  if (!cell || !row || !table || tableInstances?.get(table) !== operation.instance) return null;
  const headers = [...table.rows].slice(0, row.rowIndex).filter((header) =>
    header.cells[cell.cellIndex]?.textContent?.replace(/\s+/gu, '') === '发票文件');
  if (headers.length !== 1) return null;
  const wrapper = area.closest('[fieldval]');
  const inputs = wrapper?.querySelectorAll<HTMLInputElement>('input[id][name]');
  const field = inputs?.length === 1 && /^field\d+$/u.test(inputs[0].id) ? inputs[0].id : '';
  if (!wrapper || !field || wrapper.querySelectorAll('[id^="attachmentArea"]').length !== 1) return null;

  // CAP4 places the button beside the file list in the same field wrapper.
  const openers = wrapper.querySelectorAll<HTMLElement>('.affix_16[onclick^="insertAttachmentPoi("]');
  const opener = openers.length === 1 && openers[0].getClientRects().length ? openers[0] : undefined;
  const entries = [...area.querySelectorAll<HTMLElement>('a[href], a[onclick], [data-file-id][title]')].flatMap((link) => {
    const title = (link.getAttribute('title') || link.textContent || '').trim();
    const identifier = link.getAttribute('data-file-id') || link.getAttribute('onclick') || link.getAttribute('href') || '';
    if (!title || !identifier || identifier === '#' || /^javascript:\s*(?:;|void\s*\(0\)\s*;?)$/iu.test(identifier)) return [];
    return [{ name: title.slice(0, 260), identifier: identifier.slice(0, 1200) }];
  });
  const modals = [...doc.querySelectorAll<HTMLIFrameElement>('iframe[src]')].flatMap((frame) => {
    const address = new URL(frame.src, doc.URL);
    return address.pathname === '/seeyon/fileUpload.do' ? [{ frame, address }] : [];
  });
  const addressMatches = (address: URL) => address.origin === location.origin &&
    address.pathname === '/seeyon/fileUpload.do' && address.searchParams.get('attachmentTrId') === operation.reference &&
    address.searchParams.get('embedInput') === field;
  const modal = modals.length === 1 && addressMatches(modals[0].address) ? modals[0] : undefined;
  const uploader = modal?.frame.contentDocument;
  const view = modal?.frame.contentWindow as (Window & typeof globalThis) | null;
  const ready = uploader?.readyState === 'complete' && view && addressMatches(new URL(uploader.URL));
  const file = ready ? uploader.querySelector<HTMLInputElement>('input[type=file]#file1') : null;
  const confirm = ready ? uploader.getElementById('b1') : null;
  const cancel = ready ? uploader.getElementById('b2') : null;
  const status = { entries, modal: modals.length > 0, ready: !!file && !!confirm, canOpen: !!opener, clicked: false };
  if (operation.action === 'open' && !modals.length && !entries.some(({ name }) => name === operation.name)) {
    if (!opener) return null;
    opener.click();
  } else if (operation.action === 'cancel' && cancel?.textContent?.trim() === '取消' && !file?.files?.length) {
    cancel.click();
  } else if (operation.action === 'upload' && file && view && !file.disabled && !file.files?.length &&
      confirm?.isConnected && confirm.textContent?.trim() === '确定' && operation.encoded &&
      !entries.some(({ name }) => name === operation.name)) {
    const decoded = view.atob(operation.encoded);
    const bytes = new Uint8Array(decoded.length);
    for (let i = 0; i < decoded.length; i += 1) bytes[i] = decoded.charCodeAt(i);
    const data = new view.DataTransfer();
    data.items.add(new view.File([bytes], operation.name, { type: 'application/pdf' }));
    file.files = data.files;
    file.dispatchEvent(new view.Event('change', { bubbles: true }));
    if (!file.isConnected || !file.files?.length || file.files[0].name !== operation.name ||
        file.files[0].size !== bytes.length || !confirm.isConnected || !area.isConnected) return null;
    confirm.click();
    status.clicked = true;
  }
  return status;
}

const stateSchema = z.object({
  entries: z.array(z.object({ name: z.string().max(260), identifier: z.string().max(1200) })).max(200),
  modal: z.boolean(), ready: z.boolean(), canOpen: z.boolean(), clicked: z.boolean(),
});
type State = z.infer<typeof stateSchema>;

function newAttachment(state: State, before: State, name: string) {
  const previous = new Set(before.entries.map(({ identifier }) => identifier));
  const added = state.entries.filter(({ name: actual, identifier }) => actual === name && !previous.has(identifier));
  return added.length === 1 ? added[0].identifier : undefined;
}

export class ReimbursementAttachments {
  #attempts = new Map<string, { before: State; identifier?: string }>();

  async upload(target: FormTarget, snapshot: FormState, row: Row, source: StoredPdf, current: () => boolean) {
    if (snapshot.kind !== 'cap4' || !/^-?\d{1,24}$/u.test(row.attachmentRef)) {
      throw new ReimbursementError('当前费用行的 OA 附件控件无法识别，请手工挂载');
    }
    if (!source.name.trim() || /[/\\\u0000-\u001F\u007F]/u.test(source.name) ||
        source.name.length > 260 || source.size > IMPORT_LIMITS.pdfBytes) {
      throw new ReimbursementError('发票文件名或大小超出上传范围，请手工挂载');
    }
    const check = async () => {
      const live = current() ? await readForm(target) : null;
      const matches = live?.rows.filter(({ key, attachmentRef }) => key === row.key && attachmentRef === row.attachmentRef);
      if (!current() || live?.instance !== snapshot.instance || matches?.length !== 1 ||
          JSON.stringify(matches[0].fields) !== JSON.stringify(row.fields)) {
        throw new ReimbursementError('OA 单据或费用行已变化，请核对原单');
      }
      if (live.rows.filter(({ fields }) => fields.invoiceNumber === row.fields.invoiceNumber).length !== 1) {
        throw new ReimbursementError('OA 存在多条同票号费用，请核对明细');
      }
      verifyFormTotal(live, true);
    };
    const run = async (action: Operation['action'], encoded?: string) => {
      if (!current()) throw new ReimbursementError('OA 单据已切换，请返回原单核对');
      const operation: Operation = { instance: snapshot.instance, reference: row.attachmentRef, name: source.name, action, encoded };
      const result = await target.frame.executeJavaScript('(' + attachmentInForm.toString() + ')(' + JSON.stringify(operation) + ')');
      return stateSchema.safeParse(result).data;
    };
    const bytes = await verifiedPdf(source);
    await check();
    const before = await run('inspect');
    if (!before) throw new ReimbursementError('未读到当前行的发票文件控件');
    const key = JSON.stringify([snapshot.accountKey, snapshot.documentId || snapshot.instance, row.attachmentRef, source.sha256]);
    const attempt = this.#attempts.get(key);
    if (attempt?.identifier && before.entries.some(({ identifier, name }) => identifier === attempt.identifier && name === source.name)) return 'matched';
    if (attempt && !attempt.identifier) {
      const identifier = newAttachment(before, attempt.before, source.name);
      if (identifier) {
        attempt.identifier = identifier;
        return 'matched';
      }
      throw new ReimbursementError('上次 OA 上传结果待核对，请查看本行附件');
    }
    if (before.entries.some(({ name }) => name === source.name)) {
      throw new ReimbursementError('本行已有同名文件，请核对原件');
    }
    if (before.modal) throw new ReimbursementError('请先关闭 OA 已打开的附件窗口');
    if (!before.canOpen) throw new ReimbursementError('未读到当前费用行可用的 OA 上传按钮');
    await check();
    const opened = await run('open');
    if (!opened || opened.modal || opened.entries.some(({ name }) => name === source.name)) {
      throw new ReimbursementError('OA 附件窗口或目标行已变化');
    }
    try {
      for (let index = 0; index < 45; index += 1) {
        const modal = await run('inspect');
        if (!modal?.ready) {
          await delay(100);
          continue;
        }
        await check();
        this.#attempts.set(key, { before });
        const dispatched = await run('upload', bytes.toString('base64'));
        if (dispatched && !dispatched.clicked) {
          this.#attempts.delete(key);
          throw new ReimbursementError('OA 文件选择控件未就绪，可稍后重试');
        }
        if (!dispatched) throw new ReimbursementError('请在原单核对 OA 附件窗口和文件选择结果');
        for (let read = 0; read < 100; read += 1) {
          if (read > 0) await delay(200);
          const state = await run('inspect');
          const identifier = state && newAttachment(state, before, source.name);
          if (identifier && !state?.modal) {
            await check();
            this.#attempts.set(key, { before, identifier });
            return 'uploaded';
          }
        }
        throw new ReimbursementError('等待 OA 附件回读超时，请先核对本行');
      }
      throw new ReimbursementError('OA 附件窗口未就绪，可稍后重试');
    } finally {
      if (!this.#attempts.has(key) && current()) await run('cancel').catch(() => undefined);
    }
  }
}
