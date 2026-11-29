const file = document.getElementById('file1');
const confirm = document.getElementById('b1');
file.addEventListener('change', () => { file.dataset.selected = 'true'; });
confirm.addEventListener('click', async () => {
  if (!file.files.length || file.dataset.selected !== 'true' || confirm.disabled) return;
  confirm.disabled = true;
  const original = file.files[0];
  const response = await fetch(location.href, { method: 'POST', body: original });
  if (response.ok) parent.fixtureCompleteReimbursementUpload(original.name, await response.text());
  else confirm.disabled = false;
});
document.getElementById('b2').addEventListener('click', () => parent.fixtureCancelReimbursementUpload());
