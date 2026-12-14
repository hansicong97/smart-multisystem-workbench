<template>
  <div class="reimb-panel">
    <div v-show="!reviewMode" class="reimb-body">
      <h3>差旅报销</h3>
      <p v-if="!reviewMode && error" class="reimb-alert" role="alert">{{ error }}</p>
      <p v-else-if="!reviewMode && notice" class="reimb-notice" role="status">{{ notice }}</p>
      <div v-if="state?.progress" class="reimb-progress" role="status">
        <span>{{ state.progress.label }}{{ state.progress.total ? ' ' + state.progress.done + ' / ' + state.progress.total : '' }}</span>
        <progress :max="state.progress.total || 1" :value="state.progress.total ? state.progress.done : undefined" />
        <button v-if="fileJob" type="button" class="reimb-button" @click="run({ type: 'cancel' })">取消</button>
      </div>
      <div v-if="state && !state.input" class="reimb-intake">
        <p class="reimb-muted">可同时选择发票 PDF 和含 PDF 的 ZIP。</p>
        <button type="button" class="reimb-button reimb-primary" :disabled="busy" @click="run({ type: 'importFiles' })">选择发票文件</button>
        <button type="button" class="reimb-button" :disabled="busy" @click="run({ type: 'importCsv' })">
          导入已复核清单
        </button>
      </div>
      <template v-else-if="state">
        <div class="reimb-overview">
          <div class="reimb-batch-title">
            <strong>{{ state.input === 'files' ? state.sources.length + ' 份 PDF' : '已复核清单' }}</strong>
            <small v-if="state.input === 'files'">{{ reviewed }} / {{ reviewable }} 项已复核</small>
          </div>
          <span>{{ state.expenses.length }} 条费用<template v-if="subsidyExpense"> · 含差旅补贴 1 条</template></span>
          <button v-if="state.input === 'files' && state.records.length" ref="reviewEntry" type="button" class="reimb-button" :disabled="busy"
            @click="reviewMode = 'original'"><AppIcon name="doc" :size="16" />查看原件</button>
        </div>
        <details v-if="state.issues.length" class="reimb-issues" :open="state.issues.some((issue) => issue.kind === 'failed' && !issue.excluded)">
          <summary>导入结果（{{ state.issues.length }}）</summary>
          <ul>
            <li v-for="issue in state.issues" :key="issue.id">
              <strong>{{ issue.label }}</strong>
              <small>{{ issue.message }}{{ issue.excluded ? ' · 已排除' : '' }}</small>
              <button v-if="issue.kind === 'failed'" type="button" class="reimb-button" :disabled="busy"
                @click="run({ type: 'dismissIssue', id: issue.id, excluded: !issue.excluded })">
                {{ issue.excluded ? '取消排除' : '排除此项' }}
              </button>
            </li>
          </ul>
        </details>
        <div v-if="state.blockers.length" class="reimb-check">
          <ul><li v-for="item in state.blockers" :key="item">{{ item }}</li></ul>
        </div>

        <details v-if="state.input === 'files' && state.subsidy && state.subsidy.status !== 'existing'" class="reimb-subsidy">
          <summary>差旅补贴<template v-if="subsidyExpense"> · ¥{{ subsidyExpense.amount }}</template><template v-else-if="state.subsidy.status === 'pending'"> · 待核定</template><AppIcon name="chevron" :size="16" /></summary>
          <div class="reimb-subsidy-body">
            <label class="reimb-subsidy-field">计算方式
              <select :value="state.subsidy.options.mode" :disabled="busy"
                @change="setSubsidy({ mode: ($event.target as HTMLSelectElement).value as SubsidyOptions['mode'] })">
                <option value="auto">按火车票计算</option>
                <option value="manual">手工核定</option>
                <option value="off">本次不生成</option>
              </select>
            </label>
            <template v-if="state.subsidy.options.mode === 'auto'">
              <label class="reimb-tax">
                <input type="checkbox" :checked="state.subsidy.options.includeWeekends" :disabled="busy"
                  @change="setSubsidy({ includeWeekends: ($event.target as HTMLInputElement).checked })">包括周末
              </label>
              <label class="reimb-tax">
                <input type="checkbox" :checked="state.subsidy.options.includeHolidays" :disabled="busy"
                  @change="setSubsidy({ includeHolidays: ($event.target as HTMLInputElement).checked })">包括节假日
              </label>
            </template>
            <form v-else-if="state.subsidy.options.mode === 'manual'" class="reimb-subsidy-body"
              @submit.prevent="setSubsidy({ segments: manualInputs })">
              <div v-for="(segment, index) in manualSubsidy" :key="index" class="reimb-subsidy-fields">
                <label class="reimb-subsidy-field">结束日期<input v-model="segment.end" type="date" :disabled="busy"></label>
                <label class="reimb-subsidy-field">目的地<input v-model="segment.city" maxlength="40" :disabled="busy"></label>
                <label class="reimb-subsidy-field">核定天数<input v-model="segment.days" inputmode="numeric" maxlength="6" :disabled="busy"></label>
                <label class="reimb-subsidy-field">日标准
                  <select v-model="segment.rate" :disabled="busy">
                    <option value="">选择日标准</option><option value="50">50 元/天</option>
                    <option value="60">60 元/天</option><option value="80">80 元/天</option>
                  </select>
                </label>
                <button v-if="manualSubsidy.length > 1" type="button" class="reimb-button reimb-wide" :disabled="busy"
                  :aria-label="'移除第 ' + (index + 1) + ' 段行程'" @click="manualSubsidy.splice(index, 1)">移除此段</button>
              </div>
              <div class="reimb-actions">
                <button type="submit" class="reimb-button" :disabled="busy">计算补贴</button>
                <button type="button" class="reimb-button" :disabled="busy || manualSubsidy.length >= 40"
                  @click="manualSubsidy.push(emptySubsidy())">添加行程</button>
              </div>
            </form>
            <p class="reimb-muted" role="status">{{ subsidyDirty ? '核定参数已修改，请重新计算补贴' : subsidyExpense?.summary || state.subsidy.message }}</p>
          </div>
        </details>
        <small v-else-if="state.subsidy?.status === 'existing'">{{ state.subsidy.message }}</small>

        <template v-if="state.expenses.length">
          <label class="reimb-tax">
            <input v-model="includeTax" type="checkbox" :disabled="busy">
            本次填写已知税额
          </label>
          <label v-if="hasElectronicInvoice" class="reimb-tax">
            <input v-model="uploadInvoices" type="checkbox" :disabled="busy">
            同时上传电子发票
          </label>
          <div class="reimb-actions reimb-fill-actions">
            <button ref="previewEntry" type="button" class="reimb-button reimb-primary" :aria-disabled="busy || subsidyDirty" @click="openPreview">预览 OA 填写</button>
            <button type="button" class="reimb-button" :disabled="busy || subsidyDirty" @click="fill()">直接填写已识别项</button>
          </div>
          <div v-if="state.result" class="reimb-check" :class="{ 'reimb-complete': !state.result.remaining && !needsAttachmentRetry }" role="status">
            <strong>{{ state.result.message }}</strong>
            <p>已新增 {{ state.result.filled }} 条 · 已匹配 {{ state.result.matched }} 条 · 待处理 {{ state.result.remaining }} 条</p>
            <p v-if="state.result.updated">已补填 {{ state.result.updated }} 条</p>
            <p v-if="state.result.readRows.length">已回读费用第 {{ state.result.readRows.join('、') }} 条</p>
            <p v-if="state.result.pendingRows.length">待处理费用第 {{ state.result.pendingRows.join('、') }} 条</p>
            <details v-if="state.result.details.length">
              <summary>填写明细（{{ state.result.details.length }} 项）</summary>
              <ul>
                <li v-for="item in state.result.details" :key="item.expenseId">
                  <strong>{{ expenseLabel(item.expenseId) }}</strong>
                  <p v-if="item.written.length">已写入 {{ item.written.join('、') }}</p>
                  <p v-if="item.omitted.length">留空 {{ item.omitted.join('、') }}</p>
                  <p v-if="item.reason">{{ item.reason }}</p>
                </li>
              </ul>
            </details>
          </div>
          <details v-if="state.attachmentResults.length" class="reimb-attachments" open>
            <summary>电子发票附件</summary>
            <ul>
              <li v-for="item in state.attachmentResults" :key="item.expenseId + ':' + item.sourceId">
                <strong>{{ name(item.sourceId) }}</strong>
                <p>{{ item.status === 'uploaded' ? '已上传' : item.status === 'matched' ? '已挂载' : '待挂载' }}{{ item.message ? ' · ' + item.message : '' }}</p>
              </li>
            </ul>
            <button v-if="needsAttachmentRetry" type="button" class="reimb-button" :disabled="busy"
              @click="run({ type: 'retryAttachments', includeTax })">重试未挂载发票</button>
          </details>
          <details v-if="state.expenses.length" class="reimb-attachments" open>
            <summary>费用明细（{{ state.expenses.length }} 条）</summary>
            <ol>
              <li v-for="expense in state.expenses" :key="expense.id">
                <div class="reimb-expense">
                  <strong>{{ expense.minor || '费用小类待补' }}</strong><span>{{ expense.amount ? '¥' + expense.amount : '金额待补' }}</span>
                </div>
                <small>{{ expense.sortDate.date ? expense.sortDate.date + ' · ' : '' }}{{ expense.sortDate.source }}{{ expense.invoiceNumber ? ' · ' + expense.invoiceNumber : '' }}</small>
                <ul v-if="expense.attachments.length" class="reimb-file-list">
                  <li v-for="file in expense.attachments" :key="file.sourceId + ':' + file.page">
                    <button type="button" class="reimb-button reimb-file" :title="location(file.sourceId)"
                      @click="run({ type: 'savePdf', sourceId: file.sourceId })">
                      保存 {{ name(file.sourceId) }}
                    </button>
                    <small>{{ file.role === 'original' ? '发票原件' : '支持附件' }} · 第 {{ file.page }} 页</small>
                  </li>
                </ul>
              </li>
            </ol>
          </details>
        </template>
        <div class="reimb-actions">
          <button v-if="!clearPrompt" type="button" class="reimb-button" :disabled="busy" @click="clearPrompt = true">清空批次</button>
          <template v-else>
            <button type="button" class="reimb-button" :disabled="busy" @click="clear">确认清空本地批次</button>
            <button type="button" class="reimb-button" @click="clearPrompt = false">取消</button>
          </template>
        </div>
      </template>
    </div>

    <ReimbursementPreview v-if="state && reviewMode === 'preview'" :state="state" :preview="activePreview" :visible="visible"
      :busy="busy" :error="error" :include-tax="includeTax" :can-upload="hasElectronicInvoice" :upload-invoices="uploadInvoices"
      :review-ids="reviewIds" :run="run" :adjust-order="refreshPreview" @close="returnToOa" @retry="refreshPreview()"
      @confirm="confirmPreview" />

    <section v-if="state?.input === 'files' && state.records.length" v-show="originalWindow" class="reimb-document"
      role="dialog" aria-modal="true" aria-labelledby="reimb-document-heading">
      <header class="reimb-header">
        <div>
          <h2 id="reimb-document-heading" tabindex="-1" data-review-heading>{{ reviewMode === 'original' ? '票据原件' : '发票复核' }}</h2>
          <small>{{ review?.currentPage || '当前 OA 差旅报销单' }}</small>
        </div>
        <button type="button" class="icon-button" aria-label="关闭票据窗口" title="关闭票据窗口" @click="returnToOa">
          <AppIcon name="close" />
        </button>
      </header>
      <p v-if="originalWindow && error" class="reimb-alert" role="alert">{{ error }}</p>
      <p v-else-if="originalWindow && notice" class="reimb-notice" role="status">{{ notice }}</p>
      <ReimbursementReview ref="review" :state="state" :visible="visible && originalWindow"
        :editing="reviewMode === 'review'" :run="run" />
      <footer class="reimb-footer reimb-actions">
        <small v-if="reviewMode === 'review'">修改会保存在当前导入批次。</small>
        <button type="button" class="reimb-button" @click="returnToOa">返回单据</button>
        <button v-if="reviewMode === 'original'" type="button" class="reimb-button reimb-primary" @click="enterReview">进入复核</button>
        <button v-else type="button" class="reimb-button reimb-primary" @click="finishReview">完成复核</button>
      </footer>
    </section>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import type { PageAssistant } from '../../shared/assistant.js';
import type { ExpenseOrderCommand, ManualSubsidy, ReimbursementCommand, ReimbursementReply, ReimbursementState, SubsidyOptions } from '../../shared/reimbursement.js';
import AppIcon from './AppIcon.vue';
import ReimbursementPreview from './ReimbursementPreview.vue';
import ReimbursementReview from './ReimbursementReview.vue';

const props = defineProps<{ visible: boolean; target: PageAssistant }>();
const api = window.workbench;
const reviewMode = defineModel<'original' | 'review' | 'preview' | null>('reviewMode', { required: true });
const state = ref<ReimbursementState>();
const review = ref<InstanceType<typeof ReimbursementReview>>();
const reviewEntry = ref<HTMLButtonElement>();
const previewEntry = ref<HTMLButtonElement>();
const error = ref('');
const notice = ref('');
const clearPrompt = ref(false);
const includeTax = ref(false);
const uploadInvoices = ref(false);
const previewToken = ref<string>();
const previewWorking = ref(false);
const subsidyWorking = ref(false);
const emptySubsidy = (): ManualSubsidy => ({ end: '', city: '', days: '', rate: '' });
const manualSubsidy = ref<ManualSubsidy[]>([emptySubsidy()]);
// Expense IDs that carried an OA difference in the last successful check. The
// "需核对" list stays on them while a reorder or a new check leaves the
// preview empty, so the selection and its original page survive.
const reviewIds = ref<ReadonlySet<string>>(new Set());
const busy = computed(() => previewWorking.value || subsidyWorking.value || !!state.value?.progress);
const subsidyExpense = computed(() => state.value?.expenses.find(({ generated }) => generated === 'travelSubsidy'));
const appliedSubsidy = computed(() => JSON.stringify(state.value?.subsidy?.options.segments ?? []));
const manualInputs = computed(() => manualSubsidy.value.filter((segment) => Object.values(segment).some(Boolean)));
const subsidyDirty = computed(() => state.value?.subsidy?.options.mode === 'manual' &&
  JSON.stringify(manualInputs.value) !== appliedSubsidy.value);
watch(appliedSubsidy, () => {
  const current = state.value?.subsidy?.options.segments;
  manualSubsidy.value = current?.length ? current.map((segment) => ({ ...segment })) : [emptySubsidy()];
});
const originalWindow = computed(() => reviewMode.value === 'original' || reviewMode.value === 'review');
const fileJob = computed(() => /选择报销材料|读取并识别发票材料|核验清单/u.test(state.value?.progress?.label ?? ''));
const reviewed = computed(() => state.value?.records.filter(({ status }) => status === 'reviewed').length ?? 0);
const reviewable = computed(() => state.value?.records.filter(({ status }) => status !== 'excluded').length ?? 0);
const activePreview = computed(() => {
  const preview = state.value?.preview;
  return preview && preview.token === previewToken.value && preview.pageId === props.target.pageId &&
    preview.includeTax === includeTax.value ? preview : null;
});
const hasElectronicInvoice = computed(() => state.value?.expenses.some(({ invoiceType, attachments }) =>
  invoiceType.includes('电子') && attachments.some(({ role }) => role === 'original')) ?? false);
const needsAttachmentRetry = computed(() => state.value?.attachmentResults.some(({ status }) => status === 'failed') ?? false);

function source(id: string) { return state.value?.sources.find((item) => item.id === id); }
function name(id: string) { return source(id)?.name ?? 'PDF 附件'; }
function location(id: string) { return source(id)?.locations[0] ?? ''; }
function expenseOrdinal(id: string) { return (state.value?.expenses.findIndex((expense) => expense.id === id) ?? -1) + 1; }
function expenseLabel(id: string) {
  if (id === subsidyExpense.value?.id) return '出差补贴';
  const record = state.value?.records.find((item) => item.id === id);
  return record ? name(record.sourceId) + ' · 第 ' + record.page + ' 页' : '第 ' + expenseOrdinal(id) + ' 条费用';
}

async function run(command: ReimbursementCommand): Promise<ReimbursementReply> {
  const feedback = command.type !== 'pageImage';
  const target = props.target;
  if (feedback) { error.value = ''; notice.value = ''; }
  try {
    if (!api) throw new Error();
    const reply = await api.reimbursement({ target, command });
    if (target.revision !== props.target.revision || !feedback) return reply;
    if (reply.state && reply.state.batchVersion >= (state.value?.batchVersion ?? 0)) state.value = reply.state;
    if (reply.error && feedback) error.value = reply.error;
    if (reply.saved) notice.value = '已保存 PDF 附件，可在 OA 选择该文件';
    return reply;
  } catch {
    const message = '无法完成报销操作，请重试';
    if (feedback && target.revision === props.target.revision) error.value = message;
    return { error: message };
  }
}

function previewIsOpen(revision: string) {
  return props.visible && reviewMode.value === 'preview' && props.target.revision === revision;
}

function openPreview() {
  if (busy.value || subsidyDirty.value) return;
  reviewMode.value = 'preview';
  void refreshPreview();
}

async function setSubsidy(patch: Partial<SubsidyOptions>) {
  const options = state.value?.subsidy?.options;
  if (!options || busy.value) return;
  subsidyWorking.value = true;
  try {
    const next = { ...options, ...patch };
    next.segments = next.segments.map((segment) => ({ ...segment }));
    await run({ type: 'setSubsidy', options: next });
  } finally {
    subsidyWorking.value = false;
  }
}

async function refreshPreview(order?: ExpenseOrderCommand) {
  if (busy.value) return;
  const revision = props.target.revision;
  previewWorking.value = true;
  try {
    if (order) {
      const reply = await run(order);
      if (reply.error || !previewIsOpen(revision)) return;
      if (reply.state?.batchVersion === order.batchVersion && activePreview.value) return;
    }
    previewToken.value = undefined;
    const reply = await run({ type: 'preview', includeTax: includeTax.value });
    if (!reply.error && previewIsOpen(revision)) previewToken.value = reply.state?.preview?.token;
    // Only a successful check replaces the set. A failed one keeps the last
    // good list so the detail and filter stay put while the error is shown.
    if (!reply.error && reply.state?.preview) {
      reviewIds.value = new Set(reply.state.preview.entries.filter(({ reason }) => reason).map(({ expenseId }) => expenseId));
    }
  } finally {
    previewWorking.value = false;
  }
}

function fill(token?: string) {
  return run({ type: 'fill', token, includeTax: includeTax.value,
    uploadInvoices: hasElectronicInvoice.value && uploadInvoices.value });
}

async function confirmPreview() {
  const token = activePreview.value?.token;
  if (!token || busy.value) return;
  const revision = props.target.revision;
  previewToken.value = undefined;
  previewWorking.value = true;
  try {
    const reply = await fill(token);
    if (!reply.error && previewIsOpen(revision)) await returnToOa();
  } finally {
    previewWorking.value = false;
  }
}

async function returnToOa() {
  const entry = reviewMode.value === 'preview' ? previewEntry : reviewEntry;
  if (originalWindow.value && review.value && !await review.value.saveDraft()) return;
  previewToken.value = undefined;
  reviewMode.value = null;
  reviewIds.value = new Set();
  await nextTick();
  entry.value?.focus({ preventScroll: true });
}

async function enterReview() {
  reviewMode.value = 'review';
  await nextTick();
  reviewEntry.value?.ownerDocument.querySelector<HTMLElement>('[data-review-heading]')?.focus();
}

async function finishReview() {
  await returnToOa();
}

async function clear() {
  const reply = await run({ type: 'clear' });
  if (reply.error) return;
  reviewMode.value = null;
  clearPrompt.value = false;
  uploadInvoices.value = false;
  manualSubsidy.value = [emptySubsidy()];
}

// A closed window or a changed target ends the claim of the last check on the
// filter, so a reopened window or another form never starts from a stale list.
watch(() => props.target.revision, () => {
  previewToken.value = undefined;
  reviewIds.value = new Set();
  if (props.visible) void run({ type: 'state' });
});
watch(() => props.target.documentKey, () => { manualSubsidy.value = [emptySubsidy()]; });
watch(() => props.visible, (visible) => {
  previewToken.value = undefined;
  reviewIds.value = new Set();
  if (visible) void run({ type: 'state' });
});
let unsubscribe: (() => void) | undefined;
onMounted(() => {
  if (!api) return;
  unsubscribe = api.onReimbursementState((documentKey, value) => {
    if (documentKey === props.target.documentKey) state.value = value;
  });
  if (props.visible) void run({ type: 'state' });
});
onBeforeUnmount(() => unsubscribe?.());
defineExpose({ returnToOa });
</script>
