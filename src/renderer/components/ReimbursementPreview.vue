<template>
  <section class="reimb-document reimb-preview" role="dialog" aria-modal="true" aria-labelledby="reimb-preview-heading">
    <header class="reimb-header reimb-preview-header">
      <div>
        <h2 id="reimb-preview-heading" tabindex="-1" data-review-heading>预览 OA 填写</h2>
        <small>
          <template v-if="preview">{{ preview.document }} · 账号 {{ preview.account }}</template>
          <template v-else>当前 OA 差旅报销单</template>
          · {{ state.input === 'csv' ? '已复核清单' : state.sources.length + ' 份 PDF' }} · {{ state.expenses.length }} 条费用
        </small>
      </div>
      <button type="button" class="icon-button" aria-label="关闭预览" title="关闭预览" @click="$emit('close')">
        <AppIcon name="close" />
      </button>
    </header>

    <dl v-if="preview" class="reimb-preview-summary" aria-label="OA 核对结果" aria-live="polite">
      <div><dt>待新增</dt><dd>{{ counts.new }} 条</dd></div>
      <div><dt>已匹配</dt><dd>{{ counts.matched }} 条</dd></div>
      <div :class="{ 'has-conflicts': counts.conflict }"><dt>冲突</dt><dd>{{ counts.conflict }} 条</dd></div>
      <div v-if="counts.update"><dt>可补填</dt><dd>{{ counts.update }} 条</dd></div>
      <div class="reimb-preview-total"><dt>已识别金额小计</dt><dd>¥{{ preview.total }}</dd></div>
    </dl>
    <p v-if="busy" class="reimb-progress" role="status">
      {{ state.progress?.label || '核对 OA 表单' }}
      <template v-if="state.progress?.total">{{ state.progress.done }} / {{ state.progress.total }}</template>
    </p>
    <div v-if="error" class="reimb-alert" role="alert">{{ error }}</div>

    <div class="reimb-preview-body" :data-inspecting="inspecting">
      <section ref="list" class="reimb-preview-list" aria-labelledby="reimb-preview-list-heading">
        <header class="reimb-preview-toolbar">
          <h3 id="reimb-preview-list-heading" class="visually-hidden">票据表格</h3>
          <div class="segments reimb-preview-filters" role="group" aria-label="筛选票据">
            <button type="button" :aria-pressed="!needsReview" @click="setFilter(false)">全部 {{ rows.length }}</button>
            <button type="button" :aria-pressed="needsReview" @click="setFilter(true)">需核对 {{ reviewCount }}</button>
          </div>
          <div class="reimb-preview-order">
            <small v-if="state.manuallyOrdered">手动顺序</small>
            <button type="button" class="reimb-button" :disabled="busy || !state.manuallyOrdered"
              @click="adjustOrder({ type: 'restoreExpenseOrder', batchVersion: state.batchVersion })">恢复默认排序</button>
          </div>
        </header>
        <div class="reimb-preview-table-scroll">
          <table class="reimb-preview-table" aria-labelledby="reimb-preview-list-heading">
            <colgroup><col><col class="reimb-preview-date"><col class="reimb-preview-amount"><col class="reimb-preview-action"></colgroup>
            <thead><tr>
              <th scope="col">文件 / 费用项</th><th scope="col" class="reimb-preview-date">排序日期</th>
              <th scope="col" class="reimb-preview-number">价税合计</th><th scope="col">OA 处理</th>
            </tr></thead>
            <tbody>
              <tr v-for="row in visibleRows" :key="row.key" :data-expense-id="row.expense?.id"
                :data-current="row.key === selectedKey ? '' : undefined" :data-drop="dropTarget?.id === row.expense?.id ? dropTarget?.position : undefined"
                @click="selectRow(row.key)" @dragover="dragOver($event, row)" @drop="drop($event, row)">
                <td>
                  <div class="reimb-preview-file">
                    <button v-if="row.expense" type="button" class="icon-button reimb-preview-grip"
                      :data-order-id="row.expense.id" :draggable="!busy && canMove(row.expense)" :disabled="busy || !canMove(row.expense)"
                      :aria-label="'调整 ' + row.name + ' 的顺序'" aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown"
                      title="拖动调整顺序，也可用 Alt + 方向键"
                      @click.stop @dragstart="startDrag($event, row.expense)" @dragend="endDrag"
                      @keydown.alt.up.prevent="moveWithKeyboard(row.expense, 'before')"
                      @keydown.alt.down.prevent="moveWithKeyboard(row.expense, 'after')">
                      <span aria-hidden="true"></span>
                    </button>
                    <button type="button" class="reimb-preview-select" :aria-current="row.key === selectedKey ? 'true' : undefined"
                      aria-controls="reimb-preview-detail" :title="row.name" @click.stop="selectRow(row.key)">
                      <strong>{{ row.name }}</strong>
                      <small>{{ row.category }}<template v-if="row.source"> · 第 {{ row.page }} 页</template></small>
                    </button>
                  </div>
                </td>
                <td class="reimb-preview-date">
                  <span v-if="row.expense?.sortDate.date">{{ row.expense.sortDate.date }}</span>
                  <small v-if="row.expense">{{ row.expense.sortDate.source }}</small>
                  <span v-else>—</span>
                </td>
                <td class="reimb-preview-number">{{ row.expense?.amount ? '¥' + row.expense.amount : '—' }}</td>
                <td><span class="reimb-preview-status" :data-status="row.entry?.status">{{ status(row) }}</span></td>
              </tr>
            </tbody>
          </table>
          <div v-if="!visibleRows.length" class="reimb-preview-empty">
            <p>{{ needsReview ? '当前没有需核对的票据' : '本批次没有票据' }}</p>
            <button v-if="needsReview" type="button" class="reimb-button" @click="setFilter(false)">查看全部</button>
          </div>
        </div>
        <small v-if="visibleRows.some(row => row.expense && canMove(row.expense))" class="reimb-sort-hint">同类费用可以拖动排序，也可以用 Alt + 方向键。</small>
      </section>

      <section id="reimb-preview-detail" class="reimb-preview-detail" aria-label="当前票据详情">
        <template v-if="selected">
          <header class="reimb-preview-detail-head">
            <button ref="detailBack" type="button" class="reimb-button reimb-preview-back" aria-label="返回票据表格"
              @click="backToList"><AppIcon name="left" /> 票据表格</button>
            <div class="reimb-preview-filename">
              <h3 ref="detailHeading" tabindex="-1" :title="selected.name">{{ selected.name }}</h3>
              <small v-if="selected.source" :title="selected.source.locations[0]">
                <template v-if="selected.source.locations[0] && selected.source.locations[0] !== selected.name">{{ selected.source.locations[0] }} · </template>第 {{ page }} 页
              </small>
              <small v-else>未关联原件</small>
            </div>
            <span class="reimb-preview-status" :data-status="selected.entry?.status">{{ status(selected) }}</span>
          </header>
          <div class="reimb-preview-detail-content">
            <div v-if="selected.source" class="reimb-preview-original">
              <div class="reimb-preview-original-bar">
                <small>原件预览</small>
                <div class="reimb-preview-pages">
                  <button type="button" class="icon-button" aria-label="上一页" :disabled="page <= 1" @click="page -= 1">
                    <AppIcon name="left" />
                  </button>
                  <small role="status">{{ page }}<template v-if="image"> / {{ image.pages }}</template> 页</small>
                  <button type="button" class="icon-button" aria-label="下一页" :disabled="!image || page >= image.pages" @click="page += 1">
                    <AppIcon name="right" />
                  </button>
                </div>
              </div>
              <div class="reimb-paper">
                <img v-if="image" :src="'data:image/png;base64,' + image.png" :alt="'发票原件第 ' + page + ' 页'">
                <p v-else role="status">{{ imageError || '正在读取原件…' }}</p>
              </div>
            </div>

            <div class="reimb-preview-fields">
              <template v-if="selected.expense">
                <header>
                  <h3>识别字段</h3>
                  <small v-if="selected.entry?.fields?.length">本次拟写 {{ selected.entry.fields.length }} 项</small>
                </header>
                <p v-if="selected.entry?.reason" class="reimb-preview-reason">{{ selected.entry.reason }}</p>
                <dl>
                  <div v-for="field in previewFields" :key="field">
                    <dt>{{ field === 'date' ? 'OA 发票日期' : OA_FIELD_LABELS[field] }}</dt>
                    <dd :class="{ 'reimb-preview-missing': !selected.expense[field] && requiredField(selected.expense, field) }">
                      {{ displayField(selected.expense, field, selected.entry?.status) }}
                      <small v-if="field === 'date' && selected.expense.date">{{ selected.expense.actualDateSource }}</small>
                      <small v-if="field === 'tax' && !includeTax && selected.expense.tax">本次跳过</small>
                      <small v-else-if="selected.entry?.status === 'update' && selected.entry.fields?.includes(field)">拟补填</small>
                    </dd>
                  </div>
                  <div class="reimb-preview-detail-date">
                    <dt>排序日期</dt><dd>{{ selected.expense.sortDate.date }} {{ selected.expense.sortDate.source }}</dd>
                  </div>
                </dl>
                <small v-if="selected.expense.attachments.some(({ role }) => role === 'support')">
                  支持附件 {{ selected.expense.attachments.filter(({ role }) => role === 'support').length }} 份
                </small>
              </template>
              <template v-else-if="selected.support">
                <h3>附件关联</h3>
                <p>{{ linkedExpense ? (selected.record?.status === 'pending' ? '建议关联 ' : '已关联 ') + linkedExpense : '待关联费用' }}</p>
                <p v-if="selected.record?.fields.travelStart">{{ selected.record.fields.travelStart }} 至 {{ selected.record.fields.travelEnd }}</p>
              </template>
              <template v-else>
                <h3>待补录票据</h3>
                <ul v-if="selected.record?.warnings.length" class="reimb-warnings">
                  <li v-for="warning in selected.record.warnings" :key="warning">{{ warning }}</li>
                </ul>
                <p v-else>请对照原件补录费用字段</p>
              </template>
            </div>
          </div>
        </template>
        <p v-else class="reimb-preview-empty">请选择一条票据</p>
      </section>
    </div>

    <footer class="reimb-footer reimb-preview-footer">
      <small>
        <span class="reimb-submit-hint">填写后在 OA 原页保存或提交。</span>
        <template v-if="preview">本次待写入 {{ counts.new + counts.update }} 条 · </template>
        已知税额 {{ includeTax ? '填写' : '跳过' }}<template v-if="canUpload"> · 电子发票 {{ uploadInvoices ? '自动挂载' : '手动挂载' }}</template>
      </small>
      <div class="reimb-actions">
        <button type="button" class="reimb-button" @click="$emit('close')">返回助手</button>
        <button v-if="error || !preview && !busy" type="button" class="reimb-button" :disabled="busy"
          @click="$emit('retry')">重新核对 OA</button>
        <button type="button" class="reimb-button reimb-primary" :disabled="!canConfirm"
          @click="$emit('confirm')">确认填写</button>
      </div>
    </footer>
  </section>
</template>

<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue';
import { OA_FIELD_LABELS } from '../../shared/reimbursement.js';
import type {
  ExpenseOrderCommand, FillEntry, FormPreview, InvoiceRecord, OaFields, PdfSource,
  ReimbursementCommand, ReimbursementExpense, ReimbursementReply, ReimbursementState,
} from '../../shared/reimbursement.js';
import { useReimbursementPage } from '../reimbursement-page.js';
import AppIcon from './AppIcon.vue';

const props = defineProps<{
  state: ReimbursementState; preview: FormPreview | null; visible: boolean; busy: boolean;
  error: string; includeTax: boolean; canUpload: boolean; uploadInvoices: boolean;
  // Expense IDs that carried an OA difference in the last successful check.
  // They keep the "需核对" list stable while a reorder or a new check briefly
  // leaves the preview empty.
  reviewIds: ReadonlySet<string>;
  run: (command: ReimbursementCommand) => Promise<ReimbursementReply>;
  adjustOrder: (command: ExpenseOrderCommand) => Promise<void>;
}>();
defineEmits<{ close: []; retry: []; confirm: [] }>();

interface Row {
  key: string;
  name: string;
  category: string;
  source?: PdfSource;
  page: number;
  expense?: ReimbursementExpense;
  entry?: FillEntry;
  record?: InvoiceRecord;
  support?: boolean;
  linkedExpenseId?: string;
}

type Position = 'before' | 'after';
const statusLabels = { new: '待新增', update: '可补填', matched: '已匹配', conflict: '冲突' };
const previewFields: Array<keyof OaFields> = ['major', 'minor', 'date', 'invoiceType', 'amount', 'invoiceNumber', 'tax', 'summary'];
const list = ref<HTMLElement>();
const detailHeading = ref<HTMLElement>();
const detailBack = ref<HTMLButtonElement>();
const selectedKey = ref('');
const inspecting = ref(false);
const needsReview = ref(false);
const page = ref(1);
const dragging = ref<{ expense: ReimbursementExpense; version: number }>();
const dropTarget = ref<{ id: string; position: Position }>();
const counts = computed(() => {
  const result = { new: 0, update: 0, matched: 0, conflict: 0 };
  for (const { status } of props.preview?.entries ?? []) result[status] += 1;
  return result;
});
const canConfirm = computed(() => !!props.preview && !props.busy &&
  (counts.value.new > 0 || counts.value.update > 0 || counts.value.conflict === 0 || (props.canUpload && props.uploadInvoices)));

const rows = computed(() => {
  const sources = new Map(props.state.sources.map((source) => [source.id, source]));
  const entries = new Map(props.preview?.entries.map((entry) => [entry.expenseId, entry]));
  const expenseIds = new Set(props.state.expenses.map(({ id }) => id));
  const result: Row[] = props.state.expenses.map((expense) => {
    const original = expense.attachments.find(({ role }) => role === 'original');
    const source = original && sources.get(original.sourceId);
    return {
      key: 'expense:' + expense.id, expense, source, page: original?.page ?? 1, entry: entries.get(expense.id),
      name: source?.name ?? (expense.summary || expense.minor || '费用明细'),
      category: expense.category || '待分类票据',
    };
  });
  for (const record of props.state.records) {
    if (record.status === 'excluded' || expenseIds.has(record.id)) continue;
    const support = record.fields.kind === 'support';
    const source = sources.get(record.sourceId);
    result.push({
      key: 'record:' + record.id, record, source, support, page: record.page, name: source?.name ?? '票据原件',
      category: support ? '支持附件' : record.fields.category || '待补录票据',
      linkedExpenseId: record.fields.linkedExpense,
    });
  }
  if (props.state.input === 'csv') {
    // Support attachments follow the attachment manifest's own row order, not
    // the (reorderable) expense rows. Each row still points at its own expense
    // and original page.
    const supportRows: Array<Row & { manifestIndex: number | undefined }> = [];
    for (const expense of props.state.expenses) {
      for (const [index, attachment] of expense.attachments.entries()) {
        if (attachment.role !== 'support') continue;
        const source = sources.get(attachment.sourceId);
        supportRows.push({
          key: 'support:' + expense.id + ':' + index, source, page: attachment.page, name: source?.name ?? '支持附件',
          category: '支持附件', support: true, linkedExpenseId: expense.id, manifestIndex: attachment.manifestIndex,
        });
      }
    }
    // Every CSV support attachment carries its manifest row. One that somehow
    // has no index sorts after the rows that do, keeping their relative order.
    const manifestIndex = (value: number | undefined) => value ?? Number.MAX_SAFE_INTEGER;
    supportRows.sort((a, b) => manifestIndex(a.manifestIndex) - manifestIndex(b.manifestIndex));
    result.push(...supportRows);
  }
  return result;
});
const reviewRows = computed(() => rows.value.filter(({ expense, entry, support }) =>
  expense ? !!entry?.reason || props.reviewIds.has(expense.id) ||
    previewFields.some((field) => requiredField(expense, field) && !expense[field]) : !support));
const reviewCount = computed(() => reviewRows.value.length);
const visibleRows = computed(() => needsReview.value ? reviewRows.value : rows.value);
// The detail always resolves from the whole batch by key, so reordering, the
// start of a check and a briefly empty preview keep the selection and its
// original page. It follows the latest expense order.
const selected = computed(() => rows.value.find(({ key }) => key === selectedKey.value));
const selectedVisible = computed(() => visibleRows.value.some(({ key }) => key === selectedKey.value));
const linkedExpense = computed(() => rows.value.find((row) => row.expense?.id && row.expense.id === selected.value?.linkedExpenseId)?.name);
const visibleCategoryCounts = computed(() => {
  const result = new Map<ReimbursementExpense['category'], number>();
  for (const { expense } of visibleRows.value) {
    if (expense) result.set(expense.category, (result.get(expense.category) ?? 0) + 1);
  }
  return result;
});

// A replacement is picked only for a real reason to leave the list: the
// expense is gone from the batch, the user switches the filter, or a fresh
// check result drops it from the filter that is active. Reordering, the start
// of a check and a briefly empty preview all keep the selection, because the
// "需核对" list is held up by the last successful check meanwhile.
watch([selectedKey, rows, needsReview], () => {
  if (rows.value.some(({ key }) => key === selectedKey.value)) return;
  selectedKey.value = visibleRows.value[0]?.key ?? '';
}, { immediate: true });
// A new check result may move the selection out of the active filter.
watch(reviewRows, (value) => {
  if (needsReview.value && props.preview && !value.some(({ key }) => key === selectedKey.value)) {
    selectedKey.value = value[0]?.key ?? '';
  }
});

// Switching the filter is the one case where a still-present expense gives
// way: the selection moves to the first visible row unless it stays visible.
function setFilter(review: boolean) {
  needsReview.value = review;
  if (visibleRows.value.some(({ key }) => key === selectedKey.value)) return;
  selectedKey.value = visibleRows.value[0]?.key ?? '';
}
watch(() => selected.value?.key, () => { page.value = selected.value?.page ?? 1; }, { immediate: true });
const { image, imageError } = useReimbursementPage(() => selected.value?.source?.id, page, () => props.visible, props.run);

function status(row: Row) {
  if (row.entry) return statusLabels[row.entry.status];
  if (row.support) return '支持附件';
  return row.expense ? '待核对 OA' : '待补录';
}

function requiredField(expense: ReimbursementExpense, field: keyof OaFields) {
  return (field !== 'invoiceNumber' || expense.category !== '差旅补贴') && (field !== 'tax' || props.includeTax);
}

function displayField(expense: ReimbursementExpense, field: keyof OaFields, status?: FillEntry['status']) {
  const value = expense[field];
  if (!value) {
    if (!requiredField(expense, field)) return '—';
    return status === 'new' ? '未识别 · 本次留空' : '未识别';
  }
  return field === 'amount' || field === 'tax' ? '¥' + value : value;
}

async function selectRow(key: string) {
  selectedKey.value = key;
  inspecting.value = true;
  await nextTick();
  if (detailBack.value?.getClientRects().length) detailHeading.value?.focus({ preventScroll: true });
}

async function backToList() {
  inspecting.value = false;
  await nextTick();
  list.value?.querySelector<HTMLElement>('[aria-current="true"]')?.focus();
}

function canMove(expense: ReimbursementExpense) {
  return (visibleCategoryCounts.value.get(expense.category) ?? 0) > 1;
}

function startDrag(event: DragEvent, expense: ReimbursementExpense) {
  if (props.busy || !canMove(expense) || !event.dataTransfer) {
    event.preventDefault();
    return;
  }
  event.dataTransfer.effectAllowed = 'move';
  event.dataTransfer.setData('application/x-smsw-expense-order', 'move');
  dragging.value = { expense, version: props.state.batchVersion };
}

function positionAt(event: DragEvent, row: Row): Position | undefined {
  const drag = dragging.value;
  if (!drag || props.busy || drag.version !== props.state.batchVersion || !row.expense ||
      drag.expense.id === row.expense.id || drag.expense.category !== row.expense.category) return;
  const bounds = (event.currentTarget as HTMLElement).getBoundingClientRect();
  return event.clientY < bounds.top + bounds.height / 2 ? 'before' : 'after';
}

function dragOver(event: DragEvent, row: Row) {
  const position = positionAt(event, row);
  dropTarget.value = position && row.expense ? { id: row.expense.id, position } : undefined;
  if (!position) return;
  event.preventDefault();
  if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
}

function endDrag() {
  dragging.value = undefined;
  dropTarget.value = undefined;
}

function drop(event: DragEvent, row: Row) {
  const drag = dragging.value;
  const position = positionAt(event, row);
  endDrag();
  if (!drag || !row.expense || !position) return;
  event.preventDefault();
  void props.adjustOrder({
    type: 'reorderExpense', expenseId: drag.expense.id, targetId: row.expense.id, position, batchVersion: drag.version,
  });
}

async function moveWithKeyboard(expense: ReimbursementExpense, position: Position) {
  if (props.busy) return;
  const group = visibleRows.value.flatMap(({ expense: candidate }) => candidate?.category === expense.category ? [candidate] : []);
  const index = group.findIndex(({ id }) => id === expense.id);
  const target = group[index + (position === 'before' ? -1 : 1)];
  if (!target) return;
  await props.adjustOrder({
    type: 'reorderExpense', expenseId: expense.id, targetId: target.id, position, batchVersion: props.state.batchVersion,
  });
  await nextTick();
  list.value?.querySelector<HTMLElement>('[data-order-id="' + CSS.escape(expense.id) + '"]')?.focus();
}
</script>
