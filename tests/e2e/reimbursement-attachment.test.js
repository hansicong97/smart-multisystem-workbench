import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { _electron } from 'playwright-core';
import { reimbursementFiles, railNumber, taxiNumber } from '../fixtures/reimbursement-files.js';
import { assistantContext, openAssistant } from './assistant-helpers.js';

const root = fileURLToPath(new URL('../../', import.meta.url));
const button = (page, name) => page.getByRole('button', { name, exact: true });

async function waitFor(read) {
  for (let attempt = 0; attempt < 150; attempt += 1) {
    const result = await read();
    if (result) return result;
    await delay(80);
  }
  assert.fail('未读到预期的费用或附件结果');
}

test('电子发票通过 CAP4 行内上传器挂载、回读并跳过已上传的原件', { timeout: 90_000 }, async (t) => {
  const cacheDirectory = join(root, '.cache');
  await mkdir(cacheDirectory, { recursive: true });
  const cache = await realpath(cacheDirectory);
  const folder = await mkdtemp(join(cache, 'attachment-e2e-'));
  let electron;
  t.after(async () => {
    if (electron?.process().exitCode === null) await electron.close();
    const resolved = await realpath(folder);
    assert.equal(dirname(resolved), cache);
    assert.match(basename(resolved), /^attachment-e2e-/u);
    await rm(resolved, { recursive: true, force: true, maxRetries: 4 });
  });
  const files = await reimbursementFiles(join(folder, '原件'));
  electron = await _electron.launch({
    cwd: root, args: ['.', '--mock-sites', '--user-data-dir=' + join(folder, 'profile')], timeout: 25_000,
  });
  const shell = await electron.firstWindow();
  await shell.locator('body[data-ready=true]').waitFor();
  await button(shell, '打开 OA').click();
  const oa = await waitFor(() => electron.context().pages().find((page) => page.url().includes('/seeyon/index.jsp')));
  await button(oa, '模拟登录').click();
  await oa.waitForURL('**/seeyon/main.do?method=main');
  await oa.goto(new URL('/oa/reimbursement?controls=cap4', oa.url()).href);
  const formReady = () => document.querySelector('#zwIframe')?.contentDocument?.body?.dataset.ready === 'true';
  await oa.waitForFunction(formReady);
  const popup = await openAssistant(electron, shell);
  const target = await assistantContext(shell);
  const state = () => shell.evaluate(async (target) =>
    (await window.workbench.reimbursement({ target, command: { type: 'state' } })).state, target);
  const readRows = () => oa.evaluate(() => {
    const doc = document.querySelector('#zwIframe').contentDocument;
    return [...doc.querySelectorAll('#reimburse-grid .data-row')].map((row) => ({
      invoice: row.querySelector('[data-field=invoiceNumber]').value,
      attachments: [...row.querySelectorAll('[data-file-id]')].map((file) => [file.title, file.dataset.fileId]),
    }));
  });
  await electron.evaluate(({ dialog }, files) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: files });
  }, [files.direct, files.zip]);
  await button(popup, '选择发票文件').click();
  const fill = button(popup, '直接填写已识别项');
  await fill.waitFor();
  const upload = popup.getByLabel('同时上传电子发票', { exact: true });
  assert.equal(await upload.isChecked(), false);
  await fill.click();
  await waitFor(async () => (await state())?.result?.filled === 2);
  assert.deepEqual(await readRows(), [{ invoice: railNumber, attachments: [] }, { invoice: taxiNumber, attachments: [] }]);

  const form = oa.frameLocator('#zwIframe');
  const railSummary = form.locator('[data-field=summary]').first();
  await railSummary.fill('原 OA 人工补录摘要');
  await oa.evaluate(() => document.querySelector('#zwIframe').contentDocument.querySelector('.affix_16').click());
  const modal = oa.frameLocator('iframe[title="上传本地文件"]');
  await button(modal, '取消').waitFor();
  await openAssistant(electron, shell);
  await upload.check();
  const busyReply = await shell.evaluate((target) => window.workbench.reimbursement({
    target, command: { type: 'fill', includeTax: false, uploadInvoices: true },
  }), target);
  assert.ifError(busyReply.error);
  assert.deepEqual(busyReply.state.attachmentResults.map(({ status, message }) => [status, message]), [
    ['failed', '请先关闭 OA 已打开的附件窗口'], ['failed', '请先关闭 OA 已打开的附件窗口'],
  ], JSON.stringify({ filled: busyReply.state.result?.filled, matched: busyReply.state.result?.matched }));
  await oa.evaluate(() => document.querySelector('iframe[title="上传本地文件"]').contentDocument.getElementById('b2').click());
  await openAssistant(electron, shell);
  await button(popup, '重试未挂载发票').click();
  let attachmentState;
  await waitFor(async () => {
    attachmentState = await state();
    return !attachmentState?.progress && attachmentState?.attachmentResults.some(({ status }) => status !== 'failed');
  }).catch(() => {});
  assert.deepEqual(attachmentState?.attachmentResults.map(({ status, message }) => [status, message]), [
    ['uploaded', undefined], ['uploaded', undefined],
  ]);
  const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
  const expected = [
    { invoice: railNumber, attachments: [[basename(files.direct), hash(await readFile(files.direct))]] },
    { invoice: taxiNumber, attachments: [['网约车.pdf', hash(files.bundledTaxi)]] },
  ];
  assert.deepEqual(await readRows(), expected);
  assert.equal(await railSummary.inputValue(), '原 OA 人工补录摘要');
  await fill.click();
  await waitFor(async () => {
    const info = await state();
    return !info?.progress && info?.attachmentResults.length === 2 &&
      info.attachmentResults.every(({ status }) => status === 'matched');
  });
  assert.deepEqual(await readRows(), expected);

  const amount = form.locator('[data-field=amount]').first();
  await amount.fill('321.50');
  await openAssistant(electron, shell);
  await button(popup, '预览 OA 填写').click();
  const preview = popup.getByRole('dialog', { name: '预览 OA 填写' });
  await button(preview, '确认填写').click();
  const mismatched = await waitFor(async () => {
    const info = await state();
    return !info?.progress && info?.attachmentResults.some(({ status }) => status === 'failed') && info;
  });
  assert.deepEqual(mismatched.attachmentResults.map(({ status }) => status), ['failed', 'matched']);
  assert.match(mismatched.attachmentResults[0].message, /价税合计/u);
  assert.deepEqual(await readRows(), expected);
  assert.equal(await railSummary.inputValue(), '原 OA 人工补录摘要');

  await amount.fill('320.50');
  await openAssistant(electron, shell);
  await button(popup, '重试未挂载发票').click();
  await waitFor(async () => {
    const info = await state();
    return !info?.progress && info?.attachmentResults.length === 2 &&
      info.attachmentResults.every(({ status }) => status === 'matched');
  });
  assert.deepEqual(await readRows(), expected);
  const total = form.locator('#reimbursement-total');
  await total.evaluate((element) => { element.textContent = '1.00'; });
  const invalidTotal = await shell.evaluate((target) => window.workbench.reimbursement({
    target, command: { type: 'fill', includeTax: false, uploadInvoices: true },
  }), target);
  assert.ifError(invalidTotal.error);
  assert.match(invalidTotal.state.result.message, /汇总与明细不同/u);
  assert.equal(invalidTotal.state.attachmentResults.length, 2);
  assert.ok(invalidTotal.state.attachmentResults.every(({ status, message }) => status === 'failed' && /汇总与明细不同/u.test(message)));
  assert.deepEqual(await readRows(), expected);

  assert.deepEqual(await oa.evaluate(() => {
    const doc = document.querySelector('#zwIframe').contentDocument;
    return ['saves', 'submits'].map((id) => doc.getElementById('reimbursement-' + id).textContent);
  }), ['0', '0']);
});
