import { ref, shallowRef, watch } from 'vue';
import type { Ref } from 'vue';
import type { ReimbursementCommand, ReimbursementReply } from '../shared/reimbursement.js';

export function useReimbursementPage(
  sourceId: () => string | undefined, page: Ref<number>, visible: () => boolean,
  run: (command: ReimbursementCommand) => Promise<ReimbursementReply>,
) {
  const image = shallowRef<ReimbursementReply['image']>();
  const imageError = ref('');
  watch([sourceId, page, visible], async ([id, number, shown], _previous, invalidate) => {
    image.value = undefined;
    imageError.value = '';
    if (!id || !shown) return;
    let current = true;
    invalidate(() => { current = false; });
    const reply = await run({ type: 'pageImage', sourceId: id, page: number });
    if (!current) return;
    image.value = reply.image;
    if (!reply.image) imageError.value = reply.error ?? '原件预览不可用';
  }, { immediate: true });
  return { image, imageError };
}
