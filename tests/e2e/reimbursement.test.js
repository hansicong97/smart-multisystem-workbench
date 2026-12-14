import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { _electron } from 'playwright-core';
import { attachmentOrderFiles, orderedReimbursementFiles, pdfWithText, railText, reimbursementFiles, railNumber, subsidyTravelFiles, taxiNumber } from '../fixtures/reimbursement-files.js';
import { ATTACHMENT_HEADERS } from '../../dist/main/reimbursement/csv-v2.js';
import { assistantContext, assistantEntry, openAssistant } from './assistant-helpers.js';

const root = fileURLToPath(new URL('../../', import.meta.url));
const cache = join(root, '.cache');
const button = (page, name) => page.getByRole('button', { name, exact: true });
const state = async (shell) => {
  const target = await assistantContext(shell);
  return target ? shell.evaluate(async (target) => (await window.workbench.reimbursement({ target, command: { type: 'state' } })).state, target) : null;
};
const rowValues = (form, field) => form.locator('[data-field=' + field + ']').evaluateAll((rows) => rows.map((row) => row.value));

async function waitFor(check) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const result = await check();
    if (result) return result;
    await delay(60);
  }
  throw new Error('waiting for reimbursement state');
}

async function assertPreviewCounts(popup, added, matched, conflicts) {
  const summary = popup.locator('.reimb-preview-summary');
  await summary.waitFor();
  const actual = await summary.locator('div').evaluateAll((items) => Object.fromEntries(
    items.map((item) => [item.querySelector('dt').textContent, item.querySelector('dd').textContent]),
  ));
  assert.equal(actual['待新增'], added + ' 条');
  assert.equal(actual['已匹配'], matched + ' 条');
  assert.equal(actual['冲突'], conflicts + ' 条');
  assert.match(actual['已识别金额小计'], /^¥[\d,]+\.\d{2}$/u);
}

// The modal view starts below the native window buttons. Its dialog is
// centered in the window and has the same width in both sidebar states.
async function assertModalBounds(electron, popup, maxWidth) {
  await waitFor(async () => {
    const { size, view } = await electron.evaluate(({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows()[0];
      const modal = win.contentView.children.find((child) =>
        child.getVisible() && child.webContents?.getURL() === 'about:blank');
      return { size: win.getContentSize(), view: modal?.getBounds() };
    });
    const panel = await popup.locator('.assistant-panel-large').boundingBox();
    if (!panel || !view || view.x !== 0 || view.y !== 43) return false;
    const expected = Math.min(maxWidth, size[0] - (view.height <= 705 ? 58 : 64));
    return view.width === size[0] && view.height === size[1] - 43 &&
      Math.abs(panel.width - expected) <= 1 && Math.abs(panel.x * 2 + panel.width - size[0]) <= 1 &&
      panel.y >= 7 && panel.y + panel.height < view.height;
  });
}

async function setDialogs(electron, opens, saves = []) {
  await electron.evaluate(({ dialog }, { opens, saves }) => {
    dialog.showOpenDialog = async () => {
      const filePaths = opens.shift() ?? [];
      return { filePaths, canceled: filePaths.length === 0 };
    };
    dialog.showSaveDialog = async () => {
      const filePath = saves.shift();
      return { filePath, canceled: !filePath };
    };
  }, { opens, saves });
}

test('报销助手实窗验证 v2 导入、PDF/ZIP 复核、OA 逐行回读及安全重试', { timeout: 130_000 }, async (t) => {
  await mkdir(cache, { recursive: true });
  const temp = await mkdtemp(join(cache, 'reimbursement-e2e-'));
  let electron;
  t.after(async () => {
    if (electron?.process().exitCode === null) await electron.close();
    await rm(temp, { recursive: true, force: true, maxRetries: 4 });
  });
  const inputs = join(temp, '测试发票材料');
  const files = await reimbursementFiles(inputs);
  const savedAttachment = join(temp, '保存的行程单.pdf');
  const deviceScale = process.env.SMSW_TEST_SCALE;
  electron = await _electron.launch({
    cwd: root, args: ['.', '--mock-sites', '--user-data-dir=' + join(temp, 'profile'),
      ...(deviceScale ? ['--force-device-scale-factor=' + deviceScale] : [])], timeout: 25_000,
  });
  t.diagnostic('Electron scaleFactor ' + await electron.evaluate(({ screen }) => screen.getPrimaryDisplay().scaleFactor));
  const shell = await electron.firstWindow();
  shell.setDefaultTimeout(12_000);
  await shell.locator('body[data-ready=true]').waitFor();
  await button(shell, '打开 OA').click();
  const oa = await waitFor(() => electron.context().pages().find((page) => page.url().includes('/seeyon/index.jsp')));
  await button(oa, '模拟登录').click();
  await oa.getByRole('link', { name: '差旅报销', exact: true }).click();
  await oa.waitForURL('**/oa/reimbursement');
  const form = oa.frameLocator('iframe#zwIframe');
  await form.locator('body[data-ready=true]').waitFor();
  const popup = await openAssistant(electron, shell);
  assert.equal(await popup.evaluate(() => typeof window.workbench), 'undefined');
  assert.equal(await oa.evaluate(() => typeof window.workbench), 'undefined');

  await t.test('清单入口只称「已复核清单」，表头不符的清单给出新提示', async () => {
    // The intake only shows before a batch is loaded, so this runs first.
    const intake = popup.locator('.reimb-intake');
    await intake.waitFor();
    assert.equal(await intake.getByText('SM-ISA', { exact: false }).count(), 0);
    assert.equal(await button(intake, '选择发票文件').count(), 1);
    assert.equal(await button(intake, '导入已复核清单').count(), 1);
    // A header mismatch surfaces readV2's message in the panel without touching the OA form.
    const broken = join(temp, '表头不符');
    await mkdir(broken, { recursive: true });
    const csvPath = join(broken, '可填写清单.csv');
    await writeFile(csvPath, '序号,费用大类\n1,差旅费\n');
    // readV2 reads the attachment manifest beside the list in parallel, so it must be readable too.
    await writeFile(join(broken, '附件清单.csv'), ATTACHMENT_HEADERS.join(',') + '\n');
    const saves = await form.locator('#reimbursement-saves').textContent();
    await setDialogs(electron, [[csvPath]]);
    await button(popup, '导入已复核清单').click();
    await popup.getByRole('alert').filter({ hasText: '可填写清单.csv 的表头或列数与清单格式 v2 不符' }).waitFor();
    assert.equal(await form.locator('#reimbursement-saves').textContent(), saves);
    // A failed import leaves the batch empty, so the intake is still offered.
    await intake.waitFor();
  });

  await t.test('读取同批正式 CSV 并空白新增，字段写入后读取表单模型', async () => {
    await form.locator('[data-field=invoiceNumber]').fill('88990011');
    await form.locator('[data-field=amount]').fill('20.00');
    await setDialogs(electron, [[files.ready], [inputs]]);
    await button(popup, '导入已复核清单').click();
    await popup.getByText('已复核清单', { exact: true }).waitFor();
    await popup.getByLabel('本次填写已知税额', { exact: true }).check();
    await button(popup, '预览 OA 填写').click();
    await popup.getByText('模拟报销用户', { exact: false }).waitFor();
    await button(popup, '确认填写').click();
    await popup.getByText('已填入 OA，待人工核对', { exact: true }).waitFor();
    assert.deepEqual(await rowValues(form, 'invoiceNumber'), ['88990011', taxiNumber]);
    assert.deepEqual(await rowValues(form, 'tax'), ['', '0.00']);
    assert.deepEqual(await rowValues(form, 'summary'), ['', '出行，例子 "A"\n第二行']);
    assert.equal(await form.locator('#reimbursement-total').textContent(), '76.20');
    assert.equal(await form.locator('#reimbursement-saves').textContent(), '0');
    assert.equal(await form.locator('#reimbursement-submits').textContent(), '0');
    await button(popup, '清空批次').click();
    await button(popup, '确认清空本地批次').click();
    await button(popup, '选择发票文件').waitFor();
  });

  await t.test('混合导入识别并复核，按行保存 ZIP 内的原始 PDF', async () => {
    await oa.goto(new URL('/oa/reimbursement?add=clone', oa.url()).href);
    await form.locator('body[data-ready=true]').waitFor();
    await openAssistant(electron, shell);
    await setDialogs(electron, [[files.direct, files.zip]], [savedAttachment]);
    await button(popup, '选择发票文件').click();
    await button(popup, '查看原件').click();
    await popup.getByRole('heading', { name: '票据原件', exact: true }).waitFor();
    await popup.getByRole('img', { name: '发票原件第 1 页', exact: true }).waitFor();
    assert.equal(await popup.locator('.reimb-editor').isVisible(), false);
    await shell.locator('.tab-select[aria-pressed=true]').waitFor();
    const originalContext = await assistantContext(shell);
    await button(popup, '进入复核').click();
    await popup.getByRole('heading', { name: '发票复核', exact: true }).waitFor();
    assert.deepEqual(await assistantContext(shell), originalContext);
    const imported = await state(shell);
    assert.equal(imported.sources.length, 3);
    assert.equal(imported.records.length, 3);
    assert.equal(imported.sources[0].locations.length, 2);
    assert.equal(imported.issues[0].kind, 'skipped');
    for (const category of ['高铁票', '出租车电子票', '支持附件']) {
      const current = popup.locator('.reimb-record').filter({ hasText: category });
      await current.click();
      await button(popup, '确认复核').click();
      await current.getByText('已复核', { exact: true }).waitFor();
    }
    await button(popup, '完成复核').click();
    await waitFor(() => button(popup, '查看原件').evaluate((entry) => entry.ownerDocument.activeElement === entry));
    assert.deepEqual(await assistantContext(shell), originalContext);
    const ready = await state(shell);
    assert.deepEqual(ready.blockers, []);
    assert.deepEqual(ready.expenses.map(({ invoiceNumber, attachments }) => [invoiceNumber, attachments.length]),
      [[railNumber, 1], [taxiNumber, 2]]);
    await button(popup, '保存 滴滴行程单.pdf').click();
    await popup.getByText('已保存 PDF 附件，可在 OA 选择该文件', { exact: true }).waitFor();
    assert.deepEqual(await readFile(savedAttachment), files.bundledSupport);
  });

  await t.test('已有行保留，金额变更后暂停，纠正并重试仍只有原来的三行', async () => {
    await form.locator('[data-field=invoiceNumber]').fill('88990011');
    await form.locator('[data-field=amount]').fill('20.00');
    await button(popup, '预览 OA 填写').click();
    await button(popup, '确认填写').waitFor();
    await form.locator('[data-field=amount]').fill('21.00');
    await button(popup, '确认填写').click();
    await popup.getByText('OA 明细在确认后发生变化，请重新预览', { exact: true }).waitFor();
    assert.deepEqual(await rowValues(form, 'amount'), ['21.00']);
    await form.locator('[data-field=amount]').fill('20.00');
    await form.locator('body').evaluate((body) => { body.dataset.clamp = 'true'; });
    await button(popup, '预览 OA 填写').click();
    await assertPreviewCounts(popup, 2, 0, 0);
    await button(popup, '确认填写').click();
    await popup.getByText('部分费用待在 OA 核对', { exact: true }).waitFor();
    await popup.getByText(/填写明细（/u).click();
    await popup.getByText(/第 3 行回读不一致/u).waitFor();
    await popup.getByText('已回读费用第 1 条').waitFor();
    await popup.getByText('待处理费用第 2 条').waitFor();
    assert.deepEqual(await rowValues(form, 'invoiceNumber'), ['88990011', railNumber, taxiNumber]);
    assert.deepEqual(await rowValues(form, 'amount'), ['20.00', '320.50', '56.00']);
    assert.equal((await rowValues(form, 'summary'))[1], '北京南站-上海虹桥站');
    await button(popup, '预览 OA 填写').click();
    await assertPreviewCounts(popup, 0, 1, 1);
    assert.equal(await button(popup, '确认填写').isEnabled(), false);
    await button(popup, '返回助手').click();
    await form.locator('body').evaluate((body) => { body.dataset.clamp = 'false'; });
    await form.locator('[data-field=amount]').nth(2).fill('56.20');
    await button(popup, '预览 OA 填写').click();
    await assertPreviewCounts(popup, 0, 2, 0);
    await button(popup, '确认填写').click();
    await popup.getByText('已新增 0 条 · 已匹配 2 条 · 待处理 0 条', { exact: true }).waitFor();
    assert.equal(await form.locator('#reimbursement-total').textContent(), '396.70');
    assert.equal(await form.locator('#reimbursement-saves').textContent(), '0');
    assert.equal(await form.locator('#reimbursement-submits').textContent(), '0');
  });

  await t.test('刷新使预览失效，原单的报销批次仍可继续', async () => {
    await button(popup, '预览 OA 填写').click();
    const target = await assistantContext(shell);
    const preview = await waitFor(async () => (await state(shell))?.preview);
    await oa.reload();
    await form.locator('body[data-ready=true]').waitFor();
    const command = { type: 'fill', token: preview.token, includeTax: preview.includeTax };
    const reply = await shell.evaluate((request) => window.workbench.reimbursement(request), { target, command });
    assert.match(reply.error, /目标 OA 表单已变化/u);
    assert.deepEqual(await rowValues(form, 'invoiceNumber'), ['']);
    await assistantEntry(shell).waitFor();
    assert.equal(await assistantEntry(shell).getAttribute('aria-expanded'), 'false');
    await openAssistant(electron, shell);
    await popup.getByText('3 份 PDF', { exact: true }).waitFor();
    assert.equal(await button(popup, '确认填写').count(), 0);
  });

  await t.test('两种逻辑尺寸和侧栏形态下浮窗对齐、原页可点、Esc 与大窗返回', async (t) => {
    for (const size of [[1130, 780], [860, 650]]) {
      await electron.evaluate(async ({ BrowserWindow }, [width, height]) => {
        const win = BrowserWindow.getAllWindows()[0];
        if (win.isMaximized()) {
          const restored = new Promise((resolve) => win.once('unmaximize', resolve));
          win.unmaximize();
          await restored;
        }
        win.setContentSize(width, height);
      }, size);
      await waitFor(async () => {
        const slot = await shell.locator('.web-slot').boundingBox();
        const actual = await electron.evaluate(({ BrowserWindow }) => {
          const win = BrowserWindow.getAllWindows()[0];
          const view = win.contentView.children.find((view) => view.webContents?.getURL().includes('/oa/reimbursement'));
          return view?.getVisible() ? view.getBounds() : null;
        });
        return slot && actual && ['x', 'y', 'width', 'height'].every((key) => Math.abs(slot[key] - actual[key]) <= 1);
      });
      for (const label of ['收起侧栏', '展开侧栏']) {
        await button(shell, label).click();
        await openAssistant(electron, shell);
        let measurement;
        await waitFor(async () => {
          const anchor = await assistantEntry(shell).boundingBox();
          const panel = await popup.locator('.assistant-panel').boundingBox();
          const slot = await shell.locator('.web-slot').boundingBox();
          const views = await electron.evaluate(({ BrowserWindow }) => {
            const win = BrowserWindow.getAllWindows()[0];
            return {
              size: win.getContentSize(),
              oa: win.contentView.children.find((view) => view.getVisible() && view.webContents?.getURL().includes('/oa/reimbursement'))?.getBounds(),
              assistant: win.contentView.children.find((view) => view.getVisible() && view.webContents?.getURL() === 'about:blank')?.getBounds(),
            };
          });
          measurement = { requested: size, label, anchor, panel, slot, views };
          if (!anchor || !panel || !slot || !views.oa || !views.assistant) return false;
          // Windows rounds the requested minimum through the non-client area
          // at fractional DPI. Compare the actual native slot separately.
          if (!views.size.every((value, index) => Math.abs(value - size[index]) <= 2)) return false;
          if (Math.abs(slot.x - (label === '收起侧栏' ? 80 : 198)) > 1) return false;
          const surfaceX = views.assistant.x + panel.x;
          const surfaceY = views.assistant.y + panel.y;
          return Math.abs(panel.width - 350) < 0.5 && Math.abs(anchor.x + anchor.width - (surfaceX + panel.width)) <= 1 &&
            Math.abs(surfaceY - (anchor.y + anchor.height) - 8) <= 1 &&
            ['x', 'y', 'width', 'height'].every((key) => Math.abs(slot[key] - views.oa[key]) <= 1);
        }).catch((failure) => assert.fail(`${failure.message} ${JSON.stringify(measurement)}`));
        t.diagnostic(JSON.stringify(measurement));
        assert.equal(await popup.locator('.assistant-tools').evaluate((element) => getComputedStyle(element).overflowY), 'auto');
        await button(popup, '预览 OA 填写').click();
        const preview = popup.getByRole('dialog', { name: '预览 OA 填写' });
        await preview.locator('.reimb-preview-summary').waitFor();
        await assertModalBounds(electron, popup, 1066);
        const list = preview.locator('.reimb-preview-list');
        const detail = preview.locator('.reimb-preview-detail');
        assert.equal(await detail.isVisible(), size[0] === 1130);
        if (size[0] === 860) {
          await list.locator('.reimb-preview-select').first().focus();
          await popup.keyboard.press('Enter');
          await detail.waitFor();
          assert.equal(await list.isVisible(), false);
          await detail.getByRole('img', { name: '发票原件第 1 页' }).waitFor();
          await button(detail, '返回票据表格').click();
          await waitFor(() => list.locator('[aria-current=true]').evaluate((entry) => entry.ownerDocument.activeElement === entry));
        } else {
          await detail.getByRole('img', { name: '发票原件第 1 页' }).waitFor();
        }
        assert.equal(await list.locator('.reimb-preview-table-scroll').evaluate((element) => element.scrollWidth <= element.clientWidth + 1), true);
        await button(preview, '确认填写').focus();
        await popup.keyboard.press('Tab');
        await waitFor(() => button(preview, '关闭预览').evaluate((entry) => entry.ownerDocument.activeElement === entry));
        await popup.keyboard.press('Escape');
        await preview.waitFor({ state: 'hidden' });
        await waitFor(() => button(popup, '预览 OA 填写').evaluate((entry) => entry.ownerDocument.activeElement === entry));
        await popup.keyboard.press('Escape');
        await popup.locator('.assistant-panel').waitFor({ state: 'hidden' });
        await waitFor(() => assistantEntry(shell).evaluate((entry) => entry.ownerDocument.activeElement === entry));
      }
      await openAssistant(electron, shell);
      await oa.locator('#subject').click();
      await popup.locator('.assistant-panel').waitFor({ state: 'hidden' });
      assert.equal(await oa.locator('#subject').evaluate((input) => input.ownerDocument.activeElement === input), true);
      await openAssistant(electron, shell);
      await button(popup, '查看原件').click();
      await popup.getByRole('heading', { name: '票据原件', exact: true }).waitFor();
      await assertModalBounds(electron, popup, 1046);
      await button(popup, '关闭票据窗口').click();
      await waitFor(() => button(popup, '查看原件').evaluate((entry) => entry.ownerDocument.activeElement === entry));
      await assistantEntry(shell).click();
      await popup.locator('.assistant-panel').waitFor({ state: 'hidden' });
    }
  });

  await t.test('切换 OA 单据收起助手，不串用批次与确认，返回保留原单草稿', async () => {
    await openAssistant(electron, shell);
    await button(popup, '预览 OA 填写').click();
    const first = await assistantContext(shell);
    const preview = await waitFor(async () => (await state(shell))?.preview);
    await oa.evaluate(() => { window.open('/oa/reimbursement?document=043', '_blank'); });
    const other = await waitFor(async () => {
      const context = await assistantContext(shell);
      return context && context.pageId !== first.pageId ? context : null;
    });
    assert.notEqual(other.documentKey, first.documentKey);
    assert.equal(await assistantEntry(shell).getAttribute('aria-expanded'), 'false');
    await openAssistant(electron, shell);
    await button(popup, '选择发票文件').waitFor();
    const invalid = await shell.evaluate((request) => window.workbench.reimbursement(request), {
      target: first, command: { type: 'fill', token: preview.token, includeTax: preview.includeTax },
    });
    assert.match(invalid.error, /目标 OA 表单已变化/u);
    await shell.locator('.tab').filter({ has: shell.locator('.tab-select[aria-pressed=true]') }).locator('.tab-close').click();
    await waitFor(async () => (await assistantContext(shell))?.pageId === first.pageId);
    assert.equal(await assistantEntry(shell).getAttribute('aria-expanded'), 'false');
    await openAssistant(electron, shell);
    await popup.getByText('3 份 PDF', { exact: true }).waitFor();
    assert.equal(await button(popup, '确认填写').count(), 0);
    const afterReturn = await shell.evaluate((request) => window.workbench.reimbursement(request), {
      target: first, command: { type: 'fill', token: preview.token, includeTax: preview.includeTax },
    });
    assert.match(afterReturn.error, /重新预览/u);
  });

  await t.test('CAP4 使用原生选择值和显示控件，汇总计算后恢复费用小类', async () => {
    await oa.goto(new URL('/oa/reimbursement?controls=cap4', oa.url()).href);
    await oa.waitForFunction(() => document.querySelector('iframe#zwIframe')?.contentDocument?.body?.dataset.ready === 'true');
    await openAssistant(electron, shell);
    await button(popup, '预览 OA 填写').click();
    await assertPreviewCounts(popup, 2, 0, 0);
    await button(popup, '确认填写').click();
    const result = await waitFor(async () => (await state(shell))?.result);
    assert.equal(result.filled, 2, JSON.stringify(result));
    assert.equal(result.remaining, 0, JSON.stringify(result));
    const live = await oa.evaluate(() => {
      const doc = document.querySelector('iframe#zwIframe').contentDocument;
      const values = (field) => [...doc.querySelectorAll('[data-field=' + field + ']')].map((input) => input.value);
      return { numbers: values('invoiceNumber'), minors: values('minor'), statuses: ['total', 'saves', 'submits']
        .map((id) => doc.getElementById('reimbursement-' + id).textContent) };
    });
    assert.deepEqual(live, { numbers: [railNumber, taxiNumber], minors: ['minor-0', 'minor-4'], statuses: ['376.70', '0', '0'] });
  });

  await t.test('待复核票据可直接填已识别字段，缺票号时补录后续填原行', async () => {
    const partial = join(inputs, '待补金额的铁路票.pdf');
    const unread = join(inputs, '无法识别的材料.pdf');
    const support = join(inputs, '单独导入的行程单.pdf');
    await writeFile(partial, pdfWithText(railText.filter((line) => !/票价|发票号码/u.test(line))));
    await writeFile(unread, pdfWithText(['普通文字']));
    await writeFile(support, files.bundledSupport);
    await oa.goto(new URL('/oa/reimbursement?add=clone&document=043', oa.url()).href);
    await form.locator('body[data-ready=true]').waitFor();
    await openAssistant(electron, shell);
    await setDialogs(electron, [[partial, unread, files.taxiFile, support]]);
    await button(popup, '选择发票文件').click();
    await button(popup, '直接填写已识别项').click();
    await popup.getByText('已填写已识别字段，部分字段留空', { exact: true }).waitFor();
    assert.deepEqual(await rowValues(form, 'invoiceNumber'), ['', taxiNumber]);
    assert.deepEqual(await rowValues(form, 'amount'), ['', '56.20']);
    await button(popup, '直接填写已识别项').click();
    await popup.getByText('已新增 0 条 · 已匹配 2 条 · 待处理 0 条', { exact: true }).waitFor();
    await button(popup, '查看原件').click();
    await button(popup, '进入复核').click();
    await popup.locator('.reimb-record').filter({ hasText: '待补金额的铁路票.pdf' }).click();
    await popup.getByLabel('价税合计', { exact: true }).fill('123.40');
    await popup.getByLabel('发票号码', { exact: true }).fill(railNumber);
    await button(popup, '完成复核').click();
    await button(popup, '直接填写已识别项').click();
    await popup.getByText('已补填 1 条', { exact: true }).waitFor();
    assert.deepEqual(await rowValues(form, 'invoiceNumber'), [railNumber, taxiNumber]);
    assert.deepEqual(await rowValues(form, 'amount'), ['123.40', '56.20']);
    assert.equal(await form.locator('#reimbursement-total').textContent(), '179.60');
    assert.equal(await form.locator('#reimbursement-saves').textContent(), '0');
    assert.equal(await form.locator('#reimbursement-submits').textContent(), '0');
  });

  await t.test('大窗日期分组、拖动和恢复默认共用 OA 回读顺序', async () => {
    const ordered = await orderedReimbursementFiles(join(inputs, '排序批次'));
    const [late, issuedOnly, early] = ordered.tickets;
    const defaultOrder = [early.number, late.number, issuedOnly.number];
    const manualOrder = [early.number, issuedOnly.number, late.number, taxiNumber];
    const preview = popup.getByRole('dialog', { name: '预览 OA 填写' });
    const openPreview = () => button(popup, '预览 OA 填写').click();
    const numbers = (batch) => batch?.expenses.map(({ invoiceNumber }) => invoiceNumber);
    const waitForOrder = (expected) => waitFor(async () => {
      const batch = await state(shell);
      return batch?.preview && numbers(batch).join() === expected.join() ? batch : null;
    });
    const row = (id) => preview.locator('tr[data-expense-id="' + id + '"]');

    async function openDraft(document, add) {
      await oa.goto(new URL('/oa/reimbursement?add=' + add + '&document=' + document, oa.url()).href);
      await form.locator('body[data-ready=true]').waitFor();
      await openAssistant(electron, shell);
      if ((await state(shell))?.input) {
        await button(popup, '清空批次').click();
        await button(popup, '确认清空本地批次').click();
      }
      await button(popup, '选择发票文件').waitFor();
    }

    await openDraft('042', 'blank');
    await setDialogs(electron, [[ordered.ready], [ordered.folder]]);
    await button(popup, '导入已复核清单').click();
    await openPreview();
    const csvBatch = await waitForOrder(defaultOrder);
    assert.deepEqual(csvBatch.preview.entries.map(({ expenseId }) => expenseId), csvBatch.expenses.map(({ id }) => id));
    await button(preview, '确认填写').click();
    await waitFor(async () => (await state(shell))?.result?.filled === 3);
    assert.deepEqual(await rowValues(form, 'invoiceNumber'), defaultOrder);
    assert.deepEqual(await rowValues(form, 'date'), ['2026-10-26', '2026-10-30', '2026-12-02']);

    for (const [document, add, throughPreview] of [['042', 'blank', true], ['043', 'clone', false]]) {
      await openDraft(document, add);
      await setDialogs(electron, [[ordered.direct, ordered.zip, files.taxiFile]]);
      await button(popup, '选择发票文件').click();
      await button(popup, '查看原件').click();
      await button(popup, '进入复核').click();
      await popup.locator('.reimb-record').filter({ hasText: late.name }).click();
      await popup.locator('.reimb-editor label').filter({ hasText: 'OA 日期来源' }).getByRole('combobox').selectOption('手动日期');
      await popup.getByLabel('手动日期', { exact: true }).fill('2026-12-01');
      await button(popup, '完成复核').click();
      await popup.getByLabel('本次填写已知税额', { exact: true }).uncheck();
      await openPreview();
      const initial = await waitForOrder([...defaultOrder, taxiNumber]);
      const [, lateRow, issuedRow, taxiRow] = initial.expenses;
      assert.deepEqual(initial.expenses.slice(0, 3).map(({ summary }) => summary),
        ['上海虹桥站-北京南站', '北京南站-上海虹桥站', '北京南站-上海虹桥站']);
      if (throughPreview) {
        assert.deepEqual(initial.expenses.slice(0, 3).map(({ sortDate }) => sortDate.date), ['2026-10-26', '2026-10-30', '2026-10-28']);
        assert.match(await row(issuedRow.id).locator('td.reimb-preview-date').innerText(), /2026-10-28[\s\S]*开票日期/u);
        await button(preview, '需核对 1').click();
        assert.deepEqual(await preview.locator('tbody tr').evaluateAll((rows) => rows.map((row) => row.dataset.expenseId)), [issuedRow.id]);
        await preview.locator('footer').getByText(/本次待写入 4 条/u).waitFor();
        await button(preview, '全部 5').click();
        await row(lateRow.id).locator('.reimb-preview-select').click();
        const detail = preview.locator('.reimb-preview-detail');
        await detail.getByRole('img', { name: '发票原件第 1 页' }).waitFor();
        assert.match(await detail.locator('dl').innerText(), /OA 发票日期[\s\S]*2026-12-01.*手动日期/u);
        if (await button(preview, '返回票据表格').isVisible()) await button(preview, '返回票据表格').click();
        await preview.getByRole('button', { name: /排序样例行程单\.pdf/u }).click();
        await detail.getByRole('img', { name: '发票原件第 1 页' }).waitFor();
        await button(detail, '下一页').click();
        await detail.getByRole('img', { name: '发票原件第 2 页' }).waitFor();
        if (await button(preview, '返回票据表格').isVisible()) await button(preview, '返回票据表格').click();
      }

      const grip = row(issuedRow.id).locator('.reimb-preview-grip');
      const drag = () => grip.dragTo(row(lateRow.id), { targetPosition: { x: 45, y: 8 } });
      await drag();
      const moved = await waitForOrder(manualOrder);
      assert.equal(moved.manuallyOrdered, true);
      assert.notEqual(moved.preview.token, initial.preview.token);
      if (throughPreview) {
        const target = await assistantContext(shell);
        const invalid = (command) => shell.evaluate((request) => window.workbench.reimbursement(request), { target, command });
        const stale = await invalid({ type: 'fill', token: initial.preview.token, includeTax: initial.preview.includeTax });
        assert.match(stale.error, /重新预览/u);
        const changed = await invalid({ type: 'reorderExpense', expenseId: issuedRow.id, targetId: lateRow.id,
          position: 'after', batchVersion: initial.batchVersion });
        assert.match(changed.error, /本批费用已变化/u);
        const otherCategory = await invalid({ type: 'reorderExpense', expenseId: issuedRow.id, targetId: taxiRow.id,
          position: 'after', batchVersion: moved.batchVersion });
        assert.match(otherCategory.error, /同一票据分类/u);
        assert.equal((await state(shell)).preview.token, moved.preview.token);
        await grip.press('Alt+ArrowUp');
        await waitForOrder([issuedOnly.number, early.number, late.number, taxiNumber]);
        await waitFor(() => grip.evaluate((element) => element.ownerDocument.activeElement === element));
        await button(preview, '恢复默认排序').click();
        assert.equal((await waitForOrder([...defaultOrder, taxiNumber])).manuallyOrdered, false);
        await drag();
        await waitForOrder(manualOrder);
      }

      await popup.keyboard.press('Escape');
      await preview.waitFor({ state: 'hidden' });
      if (throughPreview) {
        await openPreview();
        await waitForOrder(manualOrder);
        await button(preview, '确认填写').click();
      } else {
        await button(popup, '直接填写已识别项').click();
      }
      await waitFor(async () => (await state(shell))?.result?.filled === 4);
      assert.deepEqual(await rowValues(form, 'invoiceNumber'), manualOrder);
      assert.deepEqual(await rowValues(form, 'date'), ['2026-10-26', '', '2026-12-01', '2026-11-23']);
      assert.equal(await form.locator('#reimbursement-saves').textContent(), '0');
      assert.equal(await form.locator('#reimbursement-submits').textContent(), '0');
    }
  });
});

test('差旅补贴实窗核定、设置变更和 CAP4 写入回读', { timeout: 85_000 }, async (t) => {
  await mkdir(cache, { recursive: true });
  const temp = await mkdtemp(join(cache, 'travel-subsidy-e2e-'));
  let electron;
  t.after(async () => {
    if (electron?.process().exitCode === null) await electron.close();
    await rm(temp, { recursive: true, force: true, maxRetries: 4 });
  });
  const files = await subsidyTravelFiles(join(temp, '票据'));
  const deviceScale = process.env.SMSW_TEST_SCALE;
  electron = await _electron.launch({ cwd: root, timeout: 25_000, args: [
    '.', '--mock-sites', '--user-data-dir=' + join(temp, 'profile'),
    ...(deviceScale ? ['--force-device-scale-factor=' + deviceScale] : []),
  ] });
  t.diagnostic('Electron scaleFactor ' + await electron.evaluate(({ screen }) => screen.getPrimaryDisplay().scaleFactor));
  const shell = await electron.firstWindow();
  await shell.locator('body[data-ready=true]').waitFor();
  await button(shell, '打开 OA').click();
  const oa = await waitFor(() => electron.context().pages().find((page) => page.url().includes('/seeyon/index.jsp')));
  await button(oa, '模拟登录').click();
  await oa.goto(new URL('/oa/reimbursement?controls=cap4', oa.url()).href);
  const form = oa.frameLocator('iframe#zwIframe');
  // The CAP4 fixture supplies its legacy Set in the page's main world.
  const read = (field) => oa.evaluate((name) => {
    const doc = document.querySelector('#zwIframe').contentDocument;
    return [...doc.querySelectorAll('[data-field=' + name + ']')].map((element) => element.value);
  }, field);
  await form.locator('body[data-ready=true]').waitFor();
  const popup = await openAssistant(electron, shell);
  await setDialogs(electron, [[files.direct, files.zip]]);
  await button(popup, '选择发票文件').click();
  const reward = popup.locator('.reimb-subsidy');
  const summary = reward.locator('summary');
  const link = button(popup, '预览 OA 填写');
  const preview = popup.getByRole('dialog', { name: '预览 OA 填写' });
  const confirm = button(preview, '确认填写');
  const check = () => waitFor(async () => (await state(shell))?.preview);
  const fill = button(popup, '直接填写已识别项');
  const amountIs = (amount) => summary.filter({ hasText: '¥' + amount }).waitFor();

  await amountIs('300.00');
  await summary.click();
  const weekends = reward.getByLabel('包括周末', { exact: true });
  const holidays = reward.getByLabel('包括节假日', { exact: true });
  assert.equal(await weekends.isChecked(), true);
  assert.equal(await holidays.isChecked(), true);
  for (const size of [[1130, 780], [860, 650]]) {
    await electron.evaluate(async ({ BrowserWindow }, [width, height]) => {
      const window = BrowserWindow.getAllWindows()[0];
      if (window.isMaximized()) {
        const restored = new Promise((resolve) => window.once('unmaximize', resolve));
        window.unmaximize();
        await restored;
      }
      window.setContentSize(width, height);
    }, size);
    await waitFor(async () => (await electron.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0].getContentSize())).every((side, index) => Math.abs(side - size[index]) <= 2));
    await weekends.scrollIntoViewIfNeeded();
    await holidays.scrollIntoViewIfNeeded();
    assert.equal(await reward.evaluate((element) => element.scrollWidth <= element.clientWidth + 1), true);
  }

  await link.click();
  const old = await check();
  assert.equal(old.total, '500.00');
  await button(preview, '返回助手').click();
  await weekends.uncheck();
  await amountIs('180.00');
  const target = await assistantContext(shell);
  const stale = await shell.evaluate((request) => window.workbench.reimbursement(request), {
    target, command: { type: 'fill', token: old.token, includeTax: false },
  });
  assert.match(stale.error, /重新预览/u);
  assert.deepEqual(await read('amount'), ['']);
  await holidays.uncheck();
  await amountIs('60.00');
  await weekends.check();
  await holidays.check();
  await amountIs('300.00');

  await link.click();
  const current = await check();
  assert.notEqual(current.token, old.token);
  await preview.getByText('¥300.00', { exact: true }).waitFor();
  await confirm.click();
  await waitFor(async () => (await state(shell))?.result?.filled === 3);
  assert.deepEqual(await read('invoiceNumber'), [...files.numbers, '']);
  assert.deepEqual(await read('minor'), ['minor-0', 'minor-0', 'minor-3']);
  assert.equal((await read('invoiceType'))[2], 'invoiceType-4');
  assert.equal((await read('date'))[2], '2026-10-04');
  assert.equal((await read('amount'))[2], '300.00');
  assert.equal((await read('tax'))[2], '');
  assert.match((await read('summary'))[2], /南京 5 天×60 元/u);
  assert.equal(await form.locator('#reimbursement-total').textContent(), '500.00');
  await fill.click();
  await waitFor(async () => (await state(shell))?.result?.matched === 3);
  assert.equal((await read('amount')).length, 3);

  await oa.goto(new URL('/oa/reimbursement?add=clone&document=043', oa.url()).href);
  await form.locator('body[data-ready=true]').waitFor();
  await openAssistant(electron, shell);
  await setDialogs(electron, [[files.direct]]);
  await button(popup, '选择发票文件').click();
  await summary.filter({ hasText: '待核定' }).waitFor();
  await summary.click();
  await reward.getByText(/需要可配对/u).waitFor();
  await reward.getByLabel('计算方式').selectOption('manual');
  await reward.getByLabel('结束日期').fill('2026-10-04');
  await reward.getByLabel('目的地').fill('南京');
  await reward.getByLabel('核定天数').fill('5');
  await reward.getByLabel('日标准').selectOption('60');
  assert.equal(await fill.isEnabled(), false);
  await button(reward, '计算补贴').click();
  await amountIs('300.00');
  await fill.click();
  await waitFor(async () => (await state(shell))?.result?.filled === 2);
  assert.deepEqual(await read('invoiceNumber'), [files.numbers[0], '']);
  assert.deepEqual(await read('minor'), ['minor-0', 'minor-3']);
  assert.equal(await form.locator('#reimbursement-total').textContent(), '400.00');
  assert.equal(await form.locator('#reimbursement-saves').textContent(), '0');
  assert.equal(await form.locator('#reimbursement-submits').textContent(), '0');
});

test('大窗在「需核对」内重排时保留选中费用，CSV 支持附件沿用清单行序', { timeout: 150_000 }, async (t) => {
  await mkdir(cache, { recursive: true });
  const temp = await mkdtemp(join(cache, 'reimbursement-review-e2e-'));
  let electron;
  t.after(async () => {
    if (electron?.process().exitCode === null) await electron.close();
    await rm(temp, { recursive: true, force: true, maxRetries: 4 });
  });
  const inputs = join(temp, '出租车批次');
  const files = await attachmentOrderFiles(inputs);
  // A's consumption date (11-20) is earlier than B's (11-21), so A sorts first.
  const [a, b] = files.tickets;
  electron = await _electron.launch({
    cwd: root, args: ['.', '--mock-sites', '--user-data-dir=' + join(temp, 'profile')], timeout: 25_000,
  });
  const shell = await electron.firstWindow();
  shell.setDefaultTimeout(12_000);
  await shell.locator('body[data-ready=true]').waitFor();
  await button(shell, '打开 OA').click();
  const oa = await waitFor(() => electron.context().pages().find((page) => page.url().includes('/seeyon/index.jsp')));
  await button(oa, '模拟登录').click();
  await oa.getByRole('link', { name: '差旅报销', exact: true }).click();
  await oa.waitForURL('**/oa/reimbursement');
  // Clone-add gives a second pre-filled row to hold the pre-existing OA rows.
  await oa.goto(new URL('/oa/reimbursement?add=clone', oa.url()).href);
  const form = oa.frameLocator('iframe#zwIframe');
  await form.locator('body[data-ready=true]').waitFor();
  // Touching the OA page dismisses the assistant popover, so pre-fill two
  // same-category rows with these ticket numbers but other amounts first.
  await form.locator('[data-field=invoiceNumber]').fill(a.number);
  await form.locator('[data-field=amount]').fill('10.00');
  await button(form, '克隆新增').click();
  await form.locator('[data-field=invoiceNumber]').nth(1).fill(b.number);
  await form.locator('[data-field=amount]').nth(1).fill('11.00');
  const popup = await openAssistant(electron, shell);
  const expenseIds = (batch) => batch.expenses.map(({ id }) => id);
  // Waits for a checked preview in the given expense order. A timeout reports
  // the order and preview state that were actually reached.
  const waitForOrder = async (expected, label) => {
    let last;
    try {
      return await waitFor(async () => {
        const batch = await state(shell);
        last = batch;
        return batch?.preview && expenseIds(batch).join() === expected.join() ? batch : null;
      });
    } catch (failure) {
      assert.fail(`${label}: expected ${expected.join()}, reached ${last ? JSON.stringify({
        order: expenseIds(last), manuallyOrdered: last.manuallyOrdered, preview: !!last.preview, progress: last.progress,
        alerts: await popup.locator('.reimb-alert').allTextContents(),
      }) : 'no batch'} (${failure.message})`);
    }
  };
  const listOrder = () => popup.locator('.reimb-preview-table tbody tr').evaluateAll((rows) =>
    rows.map(({ dataset }) => dataset.expenseId));

  await t.test('两条同类费用仅因 OA 金额差异进入筛选，重排与恢复默认都保留选中项和原件页', async () => {
    // The panel loads its state after the assistant window opens.
    await button(popup, '导入已复核清单').waitFor();
    await setDialogs(electron, [[files.ready], [files.folder]]);
    await button(popup, '导入已复核清单').click();
    await popup.getByText('已复核清单', { exact: true }).waitFor();
    const preview = popup.getByRole('dialog', { name: '预览 OA 填写' });
    await button(popup, '预览 OA 填写').click();
    const checked = await waitFor(async () => {
      const batch = await state(shell);
      return batch?.preview ? batch : null;
    });
    // Both differ from OA only in amount, which OA keeps: every other empty
    // field is filled, and the amount difference is the sole reason to review.
    assert.deepEqual(checked.preview.entries.map(({ status }) => status), ['update', 'update']);
    assert.ok(checked.preview.entries.every(({ reason, fields }) => /原有价税合计与票据不同/u.test(reason ?? '') &&
      !fields?.includes('amount')), JSON.stringify(checked.preview.entries));
    await button(preview, '需核对 2').click();
    const row = (id) => preview.locator('tr[data-expense-id="' + id + '"]');
    const detail = preview.locator('.reimb-preview-detail');
    const initial = await waitForOrder(['order-taxi-a', 'order-taxi-b'], 'initial default order');
    assert.equal(initial.manuallyOrdered, false);
    // Select A. Its support attachment is on page 1 of its own trip sheet.
    await row('order-taxi-a').locator('.reimb-preview-select').click();
    await detail.getByRole('img', { name: '发票原件第 1 页' }).waitFor();
    assert.match(await detail.locator('.reimb-preview-filename').innerText(), /甲的发票\.pdf/u);

    // Drag A after B: drop in the lower half of B, which is the only other row.
    const dropRow = await row('order-taxi-b').boundingBox();
    await row('order-taxi-a').locator('.reimb-preview-grip').dragTo(row('order-taxi-b'),
      { targetPosition: { x: 45, y: dropRow.height - 6 } });
    const moved = await waitForOrder(['order-taxi-b', 'order-taxi-a'], 'after dragging A below B');
    assert.equal(moved.manuallyOrdered, true);
    assert.notEqual(moved.preview.token, initial.preview.token);
    // After the check completes the list is B, A and the detail still shows A.
    assert.deepEqual(await listOrder(), ['order-taxi-b', 'order-taxi-a']);
    await detail.getByRole('img', { name: '发票原件第 1 页' }).waitFor();
    assert.match(await detail.locator('.reimb-preview-filename').innerText(), /甲的发票\.pdf/u);
    assert.equal(await row('order-taxi-a').getAttribute('data-current'), '');

    // Restore the default order: the detail keeps A.
    await button(preview, '恢复默认排序').click();
    const restored = await waitForOrder(['order-taxi-a', 'order-taxi-b'], 'restoring default order');
    assert.equal(restored.manuallyOrdered, false);
    await detail.getByRole('img', { name: '发票原件第 1 页' }).waitFor();
    assert.match(await detail.locator('.reimb-preview-filename').innerText(), /甲的发票\.pdf/u);
    // The old token cannot write; only the latest check can be confirmed.
    const target = await assistantContext(shell);
    const invalid = (command) => shell.evaluate((request) => window.workbench.reimbursement(request), { target, command });
    for (const stale of [initial, moved]) {
      const reply = await invalid({ type: 'fill', token: stale.preview.token, includeTax: stale.preview.includeTax });
      assert.match(reply.error, /重新预览|已变化/u);
    }
    assert.deepEqual(await rowValues(form, 'amount'), ['10.00', '11.00']);
  });

  await t.test('键盘移动按费用 ID 把焦点交回抓手', async () => {
    const preview = popup.getByRole('dialog', { name: '预览 OA 填写' });
    await button(preview, '需核对 2').click();
    const row = (id) => preview.locator('tr[data-expense-id="' + id + '"]');
    // Default order is A, B. Select B and move it above A with the keyboard.
    await row('order-taxi-b').locator('.reimb-preview-select').click();
    const grip = row('order-taxi-b').locator('.reimb-preview-grip');
    await grip.focus();
    await popup.keyboard.press('Alt+ArrowUp');
    await waitFor(async () => {
      const batch = await state(shell);
      return batch?.preview && batch.expenses[0].id === 'order-taxi-b' ? batch : null;
    });
    await waitFor(() => grip.evaluate((element) => element.ownerDocument.activeElement === element));
    assert.match(await preview.locator('.reimb-preview-filename').innerText(), /乙的发票\.pdf/u);
    // Put the default order back for the attachment case.
    await button(preview, '恢复默认排序').click();
    await waitFor(async () => {
      const batch = await state(shell);
      return batch?.preview && !batch.manuallyOrdered ? batch : null;
    });
  });

  await t.test('CSV 支持附件始终按清单行序 A 后接 B，并各自指向所属费用和原件页', async () => {
    const preview = popup.getByRole('dialog', { name: '预览 OA 填写' });
    await button(preview, '全部 4').click();
    const detail = preview.locator('.reimb-preview-detail');
    const tableRows = () => preview.locator('tbody tr').evaluateAll((rows) => rows.map((row) => ({
      id: row.dataset.expenseId ?? '', name: row.querySelector('.reimb-preview-select strong').textContent,
    })));
    // Expense rows in their current order, then A's support before B's.
    const readSupportOrder = async () => (await tableRows()).slice(2).map(({ name }) => name);
    assert.deepEqual((await tableRows()).map(({ id }) => id), ['order-taxi-a', 'order-taxi-b', '', '']);
    assert.deepEqual(await readSupportOrder(), ['甲的行程单.pdf', '乙的行程单.pdf']);
    // Each support row opens its own trip sheet and page, and names its expense.
    await preview.getByRole('button', { name: /甲的行程单\.pdf/u }).click();
    await detail.getByRole('img', { name: '发票原件第 1 页' }).waitFor();
    assert.match(await detail.locator('.reimb-preview-filename').innerText(), /甲的行程单\.pdf[\s\S]*第 1 页/u);
    assert.match(await detail.innerText(), /已关联 甲的发票\.pdf/u);
    await preview.getByRole('button', { name: /乙的行程单\.pdf/u }).click();
    await detail.getByRole('img', { name: '发票原件第 2 页' }).waitFor();
    assert.match(await detail.locator('.reimb-preview-filename').innerText(), /乙的行程单\.pdf[\s\S]*第 2 页/u);
    assert.match(await detail.innerText(), /已关联 乙的发票\.pdf/u);
    // Drag A after B: expense rows reverse, the support rows do not move.
    const row = (id) => preview.locator('tr[data-expense-id="' + id + '"]');
    const before = await tableRows();
    const target = await row('order-taxi-b').boundingBox();
    await row('order-taxi-a').locator('.reimb-preview-grip').dragTo(row('order-taxi-b'),
      { targetPosition: { x: 45, y: target.height - 6 } });
    const moved = await waitForOrder(['order-taxi-b', 'order-taxi-a'], 'attachment case, dragging A below B');
    assert.equal(moved.manuallyOrdered, true);
    const after = await tableRows();
    assert.deepEqual(after.map(({ id }) => id), ['order-taxi-b', 'order-taxi-a', '', '']);
    assert.deepEqual(after.slice(2), before.slice(2));
    await button(preview, '恢复默认排序').click();
    const restored = await waitForOrder(['order-taxi-a', 'order-taxi-b'], 'attachment case, restoring default order');
    assert.equal(restored.manuallyOrdered, false);
    assert.deepEqual((await tableRows()).slice(2), before.slice(2));
    assert.deepEqual(await readSupportOrder(), ['甲的行程单.pdf', '乙的行程单.pdf']);
    assert.equal(await form.locator('#reimbursement-saves').textContent(), '0');
    assert.equal(await form.locator('#reimbursement-submits').textContent(), '0');
  });
});

test('同一 OA 表单暂时只读时保留大窗，恢复后生成新令牌，换单、刷新或替换表格使旧令牌失效', { timeout: 170_000 }, async (t) => {
  await mkdir(cache, { recursive: true });
  const temp = await mkdtemp(join(cache, 'reimbursement-readonly-e2e-'));
  let electron;
  t.after(async () => {
    if (electron?.process().exitCode === null) await electron.close();
    await rm(temp, { recursive: true, force: true, maxRetries: 4 });
  });
  const ordered = await orderedReimbursementFiles(join(temp, '只读批次'));
  const [late, issuedOnly, early] = ordered.tickets;
  const defaultOrder = [early.number, late.number, issuedOnly.number];
  electron = await _electron.launch({
    cwd: root, args: ['.', '--mock-sites', '--user-data-dir=' + join(temp, 'profile')], timeout: 25_000,
  });
  const shell = await electron.firstWindow();
  shell.setDefaultTimeout(12_000);
  await shell.locator('body[data-ready=true]').waitFor();
  await button(shell, '打开 OA').click();
  const oa = await waitFor(() => electron.context().pages().find((page) => page.url().includes('/seeyon/index.jsp')));
  await button(oa, '模拟登录').click();
  await oa.getByRole('link', { name: '差旅报销', exact: true }).click();
  await oa.waitForURL('**/oa/reimbursement');
  const form = oa.frameLocator('iframe#zwIframe');
  const popup = await openAssistant(electron, shell);
  const preview = popup.getByRole('dialog', { name: '预览 OA 填写' });
  const detail = preview.locator('.reimb-preview-detail');
  const checked = () => waitFor(async () => (await state(shell))?.preview);
  const fillWith = (target, token) => shell.evaluate((request) => window.workbench.reimbursement(request), {
    target, command: { type: 'fill', token, includeTax: false },
  });
  // Opens a blank-add draft and imports the ordered manifest into it.
  const openDraft = async (document = '042') => {
    await oa.goto(new URL('/oa/reimbursement?add=blank&document=' + document, oa.url()).href);
    await form.locator('body[data-ready=true]').waitFor();
    await openAssistant(electron, shell);
    if ((await state(shell))?.input) {
      await button(popup, '清空批次').click();
      await button(popup, '确认清空本地批次').click();
    }
    await button(popup, '选择发票文件').waitFor();
    await setDialogs(electron, [[ordered.ready], [ordered.folder]]);
    await button(popup, '导入已复核清单').click();
    // The import runs in a worker; wait for the batch and its expenses.
    await waitFor(async () => {
      const batch = await state(shell);
      return batch?.input === 'csv' && batch.expenses.length === 3 && !batch.progress ? batch : null;
    });
    await button(popup, '预览 OA 填写').waitFor();
    await button(popup, '预览 OA 填写').click();
    await checked();
  };
  const setReadOnly = (readOnly) => form.locator('[data-field=amount]').evaluateAll((inputs, value) => {
    for (const input of inputs) input.readOnly = value;
  }, readOnly);
  let staleToken;

  await t.test('控件暂时只读：大窗保留票据、原件、错误和重试，确认不可用，旧令牌不能写', async () => {
    await openDraft();
    staleToken = (await checked()).token;
    // Back to the assistant, make the amount control read-only, and preview again.
    await button(preview, '返回助手').click();
    await preview.waitFor({ state: 'hidden' });
    await setReadOnly(true);
    await button(popup, '预览 OA 填写').click();
    await preview.getByRole('alert').filter({ hasText: /未识别到唯一可编辑的差旅报销表单/u }).waitFor();
    // The large preview stays open with its tickets, the error and the retry entry.
    assert.equal(await preview.isVisible(), true);
    assert.equal(await button(preview, '重新核对 OA').isVisible(), true);
    assert.equal(await button(preview, '确认填写').isEnabled(), false);
    assert.equal((await assistantContext(shell))?.tool, 'reimbursement');
    // Another local original can still be opened while the form is read-only.
    await preview.locator('.reimb-preview-select').nth(1).click();
    await detail.getByRole('img', { name: '发票原件第 1 页' }).waitFor();
    assert.match(await detail.locator('.reimb-preview-filename').innerText(), /铁路票_10月30日\.pdf/u);
    // The old token cannot write.
    const target = await assistantContext(shell);
    const stale = await fillWith(target, staleToken);
    assert.match(stale.error, /重新预览|已变化/u);
    assert.deepEqual(await rowValues(form, 'invoiceNumber'), ['']);
  });

  await t.test('同一实例恢复可写：重试生成新令牌，核对明细后可填写并回读', async () => {
    await setReadOnly(false);
    await button(preview, '重新核对 OA').click();
    const fresh = await checked();
    assert.notEqual(fresh.token, staleToken);
    // The check is against the same document, with every ticket still to add.
    assert.equal(fresh.document, 'OA-DEMO-042');
    assert.deepEqual(fresh.entries.map(({ status }) => status), ['new', 'new', 'new']);
    await waitFor(() => button(preview, '确认填写').isEnabled());
    assert.equal(await preview.getByRole('alert').count(), 0);
    await button(preview, '确认填写').click();
    await waitFor(async () => (await state(shell))?.result?.filled === 3);
    assert.deepEqual(await rowValues(form, 'invoiceNumber'), defaultOrder);
    assert.equal(await form.locator('#reimbursement-total').textContent(), '300.00');
    assert.equal(await form.locator('#reimbursement-saves').textContent(), '0');
    assert.equal(await form.locator('#reimbursement-submits').textContent(), '0');
  });

  await t.test('替换表格实例、换单和刷新：旧大窗关闭，旧令牌失效', async () => {
    // A replaced table, a reload or another document leaves no writable form
    // that is the one the page was bound to. The page is then rebound, which
    // closes the large preview, and the token of the old preview cannot write.
    // Rebinding is asynchronous, so each step waits for the new binding first
    // and only then checks that the large preview is gone.
    const gone = async (label, previous) => {
      const current = await waitFor(async () => {
        const context = await assistantContext(shell);
        return context && context.revision !== previous.revision ? context : null;
      }).catch((failure) => assert.fail(`${label}: the page was not rebound (${failure.message})`));
      await preview.waitFor({ state: 'hidden' });
      assert.deepEqual(await rowValues(form, 'invoiceNumber'), [''], label);
      return current;
    };
    await openDraft();
    const bound = await assistantContext(shell);
    const token = (await checked()).token;
    // Replace the table element with an identical clone: a different instance.
    // A check then re-probes the form, as it does after every preview or fill.
    await form.locator('body').evaluate((body) => {
      const table = body.querySelector('table.xdRepeatingTable');
      table.replaceWith(table.cloneNode(true));
    });
    await shell.evaluate((request) => window.workbench.reimbursement(request), {
      target: bound, command: { type: 'preview', includeTax: false },
    });
    await gone('table replaced', bound);
    assert.match((await fillWith(bound, token)).error, /已变化|重新打开助手|重新预览/u, 'table replaced: stale token');
    // The batch survives by its document number and can be previewed again.
    await openAssistant(electron, shell);
    assert.ok((await state(shell))?.input, 'the batch is restored for the same document');

    // Reload the same document: the same number, a new table instance.
    await openDraft();
    const beforeReload = await assistantContext(shell);
    const reloadToken = (await checked()).token;
    await oa.reload();
    await form.locator('body[data-ready=true]').waitFor();
    await gone('reloaded', beforeReload);
    assert.match((await fillWith(beforeReload, reloadToken)).error, /已变化|重新打开助手|重新预览/u, 'reloaded: stale token');

    // Another document: the old target and token no longer apply.
    await openDraft();
    const beforeSwitch = await assistantContext(shell);
    const switchToken = (await checked()).token;
    await oa.goto(new URL('/oa/reimbursement?add=blank&document=043', oa.url()).href);
    await form.locator('body[data-ready=true]').waitFor();
    await gone('another document', beforeSwitch);
    assert.match((await fillWith(beforeSwitch, switchToken)).error, /已变化|重新打开助手|重新预览/u, 'another document: stale token');
  });
});
