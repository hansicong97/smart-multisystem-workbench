import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { _electron } from 'playwright-core';
import { openAssistant } from './assistant-helpers.js';

const root = fileURLToPath(new URL('../../', import.meta.url));
const cache = join(root, '.cache');
const oaLogin = '/seeyon/index.jsp';

async function retry(check) {
  const deadline = Date.now() + 8_000;
  let lastError;
  do {
    try {
      return await check();
    } catch (error) {
      lastError = error;
      await delay(50);
    }
  } while (Date.now() < deadline);
  throw lastError;
}

const byName = (page, role, name) => page.getByRole(role, { name, exact: true });
const shellState = (page) => page.evaluate(() => window.workbench.snapshot());

async function start(profile) {
  const scale = process.env.SMSW_TEST_SCALE;
  const electron = await _electron.launch({
    cwd: root, args: ['.', '--mock-sites', `--user-data-dir=${profile}`,
      ...(scale ? [`--force-device-scale-factor=${scale}`] : [])], timeout: 25_000,
  });
  try {
    const shell = await electron.firstWindow({ timeout: 10_000 });
    shell.setDefaultTimeout(8_000);
    await shell.locator('body[data-ready=true]').waitFor();
    return { electron, shell };
  } catch (error) {
    await electron.close();
    throw error;
  }
}

function waitForPage(electron, paths) {
  return retry(() => {
    const match = electron.context().pages().find((page) =>
      page.url().startsWith('http://127.0.0.1:') && paths.includes(new URL(page.url()).pathname),
    );
    assert.ok(match, `缺少网页视图 ${paths.join(', ')}`);
    match.setDefaultTimeout(8_000);
    return match;
  });
}

// 收起/展开时全部侧栏图标（首页、应用徽章、设置）的纵向位置必须逐一不变：
// 分组标题带、品牌行与底部提示在图标栏中同高保留。
const iconTops = (shell) => shell.locator('.sidebar .side-icon').evaluateAll(
  (elements) => elements.map((element) => Math.round(element.getBoundingClientRect().top)),
);

const slotRect = (shell) => shell.locator('.web-slot').evaluate((element) => {
  const rect = element.getBoundingClientRect();
  const x = Math.round(rect.left);
  const y = Math.round(rect.top);
  return { x, y, width: Math.round(rect.right) - x, height: Math.round(rect.bottom) - y };
});

const activeBounds = (electron) => electron.evaluate(({ BrowserWindow }) => {
  const window = BrowserWindow.getAllWindows()[0];
  const view = window.contentView.children.find((child) =>
    child.webContents?.id !== window.webContents.id && child.getVisible(),
  );
  return view ? view.getBounds() : null;
});

const visibleViewCount = (electron) => electron.evaluate(({ BrowserWindow }) => {
  const window = BrowserWindow.getAllWindows()[0];
  return window.contentView.children.filter((child) =>
    child.webContents?.id !== window.webContents.id && child.getVisible(),
  ).length;
});

// 窗口默认最大化打开；像素级验收需先还原为普通窗口，setContentSize 才能生效。
const setContentSize = (electron, width, height) => electron.evaluate(
  ({ BrowserWindow }, size) => {
    const window = BrowserWindow.getAllWindows()[0];
    if (window.isMaximized()) window.unmaximize();
    window.setContentSize(size.width, size.height);
  },
  { width, height },
);

// 分数 DPI 下 getContentSize() 与渲染层视口有 ≤1px 的系统舍入差（125% 时 861 对 862），
// 主进程按前者夹取，故仅该场景允许 1px 余量；整数落位尺寸要求逐像素一致。
async function assertBoundsFollowSlot(electron, shell, slack = 0) {
  const rect = await slotRect(shell);
  const bounds = await activeBounds(electron);
  assert.ok(bounds, '活动网页视图不可见');
  assert.equal(bounds.x, rect.x);
  assert.equal(bounds.y, rect.y);
  assert.ok(Math.abs(bounds.width - rect.width) <= slack, `视图宽 ${bounds.width} 偏离槽位宽 ${rect.width} 超过 ${slack}px`);
  assert.ok(Math.abs(bounds.height - rect.height) <= slack, `视图高 ${bounds.height} 偏离槽位高 ${rect.height} 超过 ${slack}px`);
  return rect;
}

async function openOa({ electron, shell }) {
  await byName(shell, 'button', '打开 OA').click();
  const page = await waitForPage(electron, [oaLogin]);
  await byName(page, 'heading', 'OA 模拟登录').waitFor();
  return page;
}

test('统一界面边界、侧栏、设置与偏好持久化', { timeout: 150_000 }, async (t) => {
  await mkdir(cache, { recursive: true });
  const profile = await mkdtemp(join(cache, 'ui-profile-'));
  let instance;
  t.after(async () => {
    if (instance?.electron.process().exitCode === null) await instance.electron.close();
    if (dirname(profile) === cache) await rm(profile, { recursive: true, force: true, maxRetries: 4 });
  });

  instance = await start(profile);
  const { electron, shell } = instance;

  t.diagnostic('Electron scaleFactor ' + await electron.evaluate(({ screen }) => screen.getPrimaryDisplay().scaleFactor));
  await t.test('工作台首页显示双列应用卡片，保留网页槽位并隐藏空导航条', async () => {
    await setContentSize(electron, 1130, 780);
    const cards = shell.locator('#cards .card');
    await retry(async () => {
      assert.deepEqual(await cards.locator('strong').allTextContents(), ['OA', '工时', 'GitLab', '禅道']);
      const rects = await cards.evaluateAll((items) => items.map((item) => item.getBoundingClientRect().toJSON()));
      assert.equal(rects[0].x, 244);
      assert.equal(rects[0].y, 243);
      // Grid tracks can have fractional CSS widths at 125% display scaling.
      assert.equal(Math.round(rects[0].width), 406);
      assert.equal(Math.round(rects[0].height), 146);
      assert.equal(Math.round(rects[1].x - rects[0].right), 16);
      assert.equal(Math.round(rects[2].y - rects[0].bottom), 16);
      assert.equal(rects[3].x, rects[1].x);
    });
    assert.equal(await shell.locator('.chrome').isVisible(), false);
    assert.equal(await shell.locator('#address').textContent(), '尚未打开页面');
    assert.equal(await cards.locator('.mark .icon').evaluateAll((icons) =>
      icons.length === 4 && icons.every((icon) => getComputedStyle(icon).maskImage.includes('data:image/svg+xml'))), true);
  });

  await t.test('网页视图边界等于渲染层实测矩形，随窗口缩放收敛', async () => {
    await openOa(instance);
    // 初始窗口在分数 DPI 下有创建期舍入（125% 时内容高 782），先显式设定验收尺寸。
    await setContentSize(electron, 1130, 780);
    // 标题栏 43 + 间隙 11 + 标签 44 + 命令栏 47，侧栏两侧各留 12px。
    await retry(async () => {
      const rect = await assertBoundsFollowSlot(electron, shell);
      assert.deepEqual(rect, { x: 198, y: 145, width: 920, height: 623 });
    });
    await setContentSize(electron, 1000, 700);
    await retry(async () => {
      const rect = await assertBoundsFollowSlot(electron, shell, 1);
      // 侧栏不再按宽度自动收起，1000px 下保持展开。
      assert.equal(rect.x, 198);
      assert.ok(Math.abs(rect.width - (1000 - rect.x - 12)) <= 1, `槽位宽 ${rect.width} 未收敛到内容宽`);
    });
    await setContentSize(electron, 1130, 780);
    await retry(() => assertBoundsFollowSlot(electron, shell));
  });

  await t.test('侧栏收起为图标栏保留应用图标，展开恢复，窄窗不再自动切换', async () => {
    const topsExpanded = await iconTops(shell);
    await byName(shell, 'button', '收起侧栏').click();
    await retry(async () => {
      const rect = await assertBoundsFollowSlot(electron, shell);
      assert.equal(rect.x, 80);
    });
    assert.equal(await shell.locator('.sidebar .mark:visible').count(), 4);
    assert.equal(await shell.locator('.sidebar .label:visible').count(), 0);
    await shell.locator('.sidebar .settings-entry').waitFor({ state: 'visible' });
    assert.equal(await shell.locator('.collapsed-footer').count(), 0);
    // 分组标题带换成同高分隔线：所有图标纵向零位移。
    assert.deepEqual(await iconTops(shell), topsExpanded);
    await byName(shell, 'button', '展开侧栏').click();
    await retry(async () => assert.equal((await slotRect(shell)).x, 198));
    assert.deepEqual(await iconTops(shell), topsExpanded);
    assert.equal(await shell.locator('#mode').textContent(), '本地模拟站');

    // 最小内容尺寸下展开侧栏仍放得下，形态只由按钮决定。
    await setContentSize(electron, 860, 650);
    await retry(async () => {
      const rect = await assertBoundsFollowSlot(electron, shell, 1);
      assert.equal(rect.x, 198);
    });
    await byName(shell, 'button', '收起侧栏').click();
    await retry(async () => assert.equal((await slotRect(shell)).x, 80));
    await byName(shell, 'button', '展开侧栏').click();
    await retry(async () => assert.equal((await slotRect(shell)).x, 198));
    await setContentSize(electron, 1130, 780);
    await retry(() => assertBoundsFollowSlot(electron, shell));
  });

  await t.test('高对比度回退为实色，减少动态效果时切换侧栏仍保持网页边界', async () => {
    const original = (await shellState(shell)).ui.material;
    t.diagnostic('初始窗口材质 ' + original);
    try {
      await shell.emulateMedia({ contrast: 'more', reducedMotion: 'reduce' });
      await retry(async () => {
        assert.equal((await shellState(shell)).ui.material, 'solid');
        assert.equal(await shell.evaluate(() => document.documentElement.dataset.material), 'solid');
      });
      await byName(shell, 'button', '收起侧栏').click();
      await retry(async () => assert.equal((await assertBoundsFollowSlot(electron, shell)).x, 80));
      assert.equal(await shell.locator('.workbench').evaluate((root) => getComputedStyle(root).transitionDuration), '0s');
      await byName(shell, 'button', '展开侧栏').click();
      await retry(async () => assert.equal((await assertBoundsFollowSlot(electron, shell)).x, 198));
    } finally {
      await shell.emulateMedia({ contrast: null, reducedMotion: null });
    }
    await retry(async () => assert.equal((await shellState(shell)).ui.material, original));
  });

  await t.test('网页加载失败时显示工作台重试按钮，重载后恢复原标签和视图', async () => {
    const oa = await waitForPage(electron, [oaLogin]);
    const initial = await shellState(shell);
    await oa.route('**' + oaLogin, (route) => route.abort('connectionfailed'), { times: 1 });
    await byName(shell, 'button', '刷新').click();
    const retryButton = byName(shell, 'button', '重新加载');
    await retryButton.waitFor();
    assert.equal(await shell.locator('.load-error .icon').evaluate((icon) =>
      getComputedStyle(icon).backgroundColor !== getComputedStyle(icon.parentElement).backgroundColor), true);
    await retry(async () => assert.equal(await visibleViewCount(electron), 0));
    await byName(shell, 'button', '工作台').click();
    assert.equal(await shell.locator('#address').textContent(), '1 个页面已打开');
    await byName(shell, 'button', '打开 OA').click();
    await retryButton.waitFor();
    await retryButton.click();
    await byName(oa, 'heading', 'OA 模拟登录').waitFor();
    await retryButton.waitFor({ state: 'hidden' });
    assert.equal((await shellState(shell)).active, initial.active);
    await retry(() => assertBoundsFollowSlot(electron, shell));
  });

  await t.test('设置覆盖网页时隐藏视图，Esc 恢复边界与焦点', async () => {
    await byName(shell, 'button', '设置').click();
    const settings = byName(shell, 'dialog', '设置');
    await settings.waitFor();
    assert.deepEqual(await settings.getByRole('heading', { level: 3 }).allTextContents(), ['外观', '字号']);
    assert.equal(await byName(settings, 'checkbox', '承担人同申请人').count(), 0);
    await retry(async () => assert.equal(await visibleViewCount(electron), 0));
    await shell.keyboard.press('Escape');
    await shell.getByRole('dialog').waitFor({ state: 'hidden' });
    await retry(async () => {
      assert.equal(await visibleViewCount(electron), 1);
      await assertBoundsFollowSlot(electron, shell);
    });
    assert.equal(await shell.evaluate(() => document.activeElement?.getAttribute('aria-label')), '设置');
  });

  await t.test('字号与外观即时生效并保留标签，侧栏开关唯一', async () => {
    const tabsBefore = await shell.locator('#tabs .tab-select').allTextContents();
    await byName(shell, 'button', '设置').click();
    await byName(shell, 'button', '较大').click();
    await retry(async () => assert.equal(
      await shell.evaluate(() => getComputedStyle(document.documentElement).fontSize), '16.1px',
    ));
    await byName(shell, 'button', '深色').click();
    await retry(async () => {
      assert.equal(await shell.evaluate(() => document.documentElement.dataset.appearance), 'dark');
      assert.equal(await electron.evaluate(({ nativeTheme }) => nativeTheme.themeSource), 'dark');
    });
    assert.deepEqual(await shell.locator('#tabs .tab-select').allTextContents(), tabsBefore);
    await shell.keyboard.press('Escape');
    await retry(async () => {
      assert.equal(await visibleViewCount(electron), 1);
      await assertBoundsFollowSlot(electron, shell);
    });

    // 侧栏开关唯一入口在标题条，收起后保留 56px 图标栏和两侧间隙。
    assert.equal(await shell.locator('.caption-toggle').count(), 1);
    assert.equal(await shell.locator('.sidebar-toggle').count(), 0);
    const tops = await iconTops(shell);
    await shell.locator('.caption-toggle').click();
    await retry(async () => assert.equal((await slotRect(shell)).x, 80));
    assert.deepEqual(await iconTops(shell), tops);
    await shell.locator('.caption-toggle').click();
    await retry(async () => assert.equal((await slotRect(shell)).x, 198));
  });

  await t.test('标签键盘路径：方向键、Home/End 与 Delete', async () => {
    const oa = await openOa(instance);
    // 弹窗按钮在 OA 门户首页，先从模拟登录页进入。
    await byName(oa, 'button', '模拟登录').click();
    await oa.waitForURL(new URL('/seeyon/main.do?method=main', oa.url()).href);
    await byName(oa, 'button', '打开弹窗').click();
    await waitForPage(electron, ['/oa/popup']);
    await retry(async () => assert.deepEqual(await shell.locator('#tabs .tab-select').allTextContents(), ['OA', 'OA 模拟弹窗']));
    const selected = shell.locator('#tabs .tab-select[aria-pressed="true"]');
    await selected.focus();
    await shell.keyboard.press('ArrowLeft');
    await retry(async () => assert.equal(await selected.textContent(), 'OA'));
    await shell.keyboard.press('End');
    await retry(async () => assert.equal(await selected.textContent(), 'OA 模拟弹窗'));
    await shell.keyboard.press('Home');
    await retry(async () => assert.equal(await selected.textContent(), 'OA'));
    await shell.keyboard.press('End');
    await retry(async () => assert.equal(await selected.textContent(), 'OA 模拟弹窗'));
    await shell.keyboard.press('Delete');
    await retry(async () => assert.deepEqual(await shell.locator('#tabs .tab-select').allTextContents(), ['OA']));
  });

  await t.test('工作台与误餐助手的偏好重启恢复', async () => {
    await byName(shell, 'button', '设置').click();
    await byName(shell, 'button', '浅色').click();
    await retry(async () => assert.equal(await shell.evaluate(() => document.documentElement.dataset.appearance), 'light'));
    await shell.keyboard.press('Escape');
    await retry(async () => assert.equal(await visibleViewCount(electron), 1));

    const oa = await waitForPage(electron, ['/seeyon/main.do']);
    await byName(oa, 'link', '误餐补贴').click();
    const assistant = await openAssistant(electron, shell);
    await byName(assistant, 'checkbox', '承担人同申请人').uncheck();
    await retry(async () => assert.equal((await shellState(shell)).ui.mealUndertakerIsApplicant, false));
    await byName(assistant, 'button', '关闭助手').click();
    await assistant.locator('.assistant-panel').waitFor({ state: 'hidden' });

    await byName(shell, 'button', '收起侧栏').click();
    // 等主进程回显收起状态，确保偏好已处理后再关闭。
    await retry(async () => assert.equal((await shellState(shell)).ui.sidebarCollapsed, true));
    await electron.close();

    instance = await start(profile);
    const state = await shellState(instance.shell);
    assert.equal(state.ui.appearancePreference, 'light');
    assert.equal(state.ui.appearance, 'light');
    assert.equal(state.ui.fontSize, 'large');
    assert.equal(state.ui.fontScale, 1.15);
    assert.equal(state.ui.host, 'win32');
    assert.equal(state.ui.sidebarCollapsed, true);
    assert.equal(state.ui.mealUndertakerIsApplicant, false);
    const saved = JSON.parse(await readFile(join(profile, 'preferences.json'), 'utf8'));
    assert.deepEqual(saved, { appearance: 'light', fontSize: 'large', sidebarCollapsed: true, mealUndertakerIsApplicant: false });
    assert.equal(await instance.shell.evaluate(() => document.documentElement.dataset.appearance), 'light');
    // 重启后保持图标栏，直到用户主动展开。
    assert.equal((await slotRect(instance.shell)).x, 80);
    await byName(instance.shell, 'button', '展开侧栏').click();
    await retry(async () => assert.equal((await slotRect(instance.shell)).x, 198));

    await byName(instance.shell, 'button', '打开 OA').click();
    const restoredOa = await waitForPage(instance.electron, ['/seeyon/main.do']);
    await byName(restoredOa, 'link', '误餐补贴').click();
    const restoredAssistant = await openAssistant(instance.electron, instance.shell);
    assert.equal(await byName(restoredAssistant, 'checkbox', '承担人同申请人').isChecked(), false);
    assert.equal(await restoredOa.frameLocator('#zwIframe').locator('#field0073_txt').inputValue(), '');
  });
});
