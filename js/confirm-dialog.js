// =====================================================================
// In-app confirmation / prompt modal — replaces window.confirm / prompt.
//
//   const ok = await confirmDialog({ title, message, confirmText, danger });
//     → true | false
//
//   const v = await confirmDialog({ title, message, fields: [{ name, label, ... }] });
//     → { [name]: string } | null (cancelled)
//
// Field options: name, label, type ('text' | 'number' | 'textarea'),
// placeholder, value, optional (shows "(optional)"), inputmode, step.
// `validate(values)` may return an error string to keep the dialog open.
// =====================================================================

const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

let dlg;
function ensureDialog() {
  if (dlg) return dlg;
  dlg = document.createElement('dialog');
  dlg.id = 'confirm-dialog';
  dlg.setAttribute('aria-labelledby', 'confirm-title');
  dlg.setAttribute('aria-describedby', 'confirm-message');
  dlg.innerHTML = `
    <form method="dialog" class="bg-surface-container-lowest rounded-[2rem] p-7 md:p-8" novalidate>
      <div class="flex items-start gap-4">
        <span id="confirm-icon" class="material-symbols-outlined shrink-0 w-11 h-11 rounded-full flex items-center justify-center" aria-hidden="true"></span>
        <div class="min-w-0 flex-1">
          <h2 id="confirm-title" class="font-serif text-2xl text-on-background"></h2>
          <p id="confirm-message" class="text-on-surface-variant text-sm mt-2 leading-relaxed" style="white-space:pre-line"></p>
        </div>
      </div>
      <div id="confirm-fields" class="space-y-5 mt-6"></div>
      <p id="confirm-error" class="text-error text-sm mt-4" role="alert" hidden></p>
      <div class="flex justify-end gap-3 mt-8">
        <button type="button" id="confirm-cancel" class="btn btn-soft"></button>
        <button type="submit" id="confirm-ok" class="btn btn-primary"></button>
      </div>
    </form>`;
  document.body.appendChild(dlg);
  return dlg;
}

export function confirmDialog({
  title = 'Are you sure?', message = '', confirmText = 'Confirm', cancelText = 'Cancel',
  danger = false, icon, fields, validate,
} = {}) {
  const d = ensureDialog();
  const q = (id) => d.querySelector('#' + id);
  const form = d.querySelector('form');
  const hasFields = Array.isArray(fields) && fields.length > 0;

  q('confirm-title').textContent = title;
  q('confirm-message').textContent = message;
  q('confirm-message').hidden = !message;
  q('confirm-cancel').textContent = cancelText;
  q('confirm-ok').textContent = confirmText;
  q('confirm-ok').style.background = danger ? '#ba1a1a' : '';
  const ic = q('confirm-icon');
  ic.textContent = icon || (danger ? 'warning' : hasFields ? 'edit' : 'help');
  ic.style.background = danger ? 'rgba(186,26,26,.1)' : 'rgba(168,42,85,.08)';
  ic.style.color = danger ? '#ba1a1a' : '#a82a55';
  q('confirm-error').hidden = true;

  q('confirm-fields').hidden = !hasFields;
  q('confirm-fields').innerHTML = (fields || []).map((f, i) => {
    const id = `confirm-f-${i}`;
    const opt = f.optional ? ' <span style="opacity:.5;font-weight:400;text-transform:none;letter-spacing:0">(optional)</span>' : '';
    const common = `id="${id}" name="${esc(f.name)}" class="e-input" placeholder="${esc(f.placeholder || '')}" autocomplete="off"`;
    const input = f.type === 'textarea'
      ? `<textarea ${common} rows="${f.rows || 3}">${esc(f.value || '')}</textarea>`
      : `<input ${common} type="${esc(f.type || 'text')}" value="${esc(f.value ?? '')}"${f.inputmode ? ` inputmode="${esc(f.inputmode)}"` : ''}${f.step ? ` step="${esc(f.step)}"` : ''}/>`;
    return `<div class="e-group"><label class="e-label mb-1" for="${id}">${esc(f.label)}${opt}</label>${input}</div>`;
  }).join('');

  return new Promise((resolve) => {
    const values = () => Object.fromEntries((fields || []).map((f, i) => [f.name, q(`confirm-f-${i}`).value]));
    let result = hasFields ? null : false;

    const onSubmit = (e) => {
      e.preventDefault();
      if (hasFields) {
        const v = values();
        const err = validate?.(v);
        if (err) { q('confirm-error').textContent = err; q('confirm-error').hidden = false; return; }
        result = v;
      } else {
        result = true;
      }
      d.close();
    };
    const onCancel = () => d.close();
    const onBackdrop = (e) => { if (e.target === d) d.close(); };
    const onClose = () => {
      form.removeEventListener('submit', onSubmit);
      q('confirm-cancel').removeEventListener('click', onCancel);
      d.removeEventListener('click', onBackdrop);
      d.removeEventListener('close', onClose);
      resolve(result);
    };

    form.addEventListener('submit', onSubmit);
    q('confirm-cancel').addEventListener('click', onCancel);
    d.addEventListener('click', onBackdrop);
    d.addEventListener('close', onClose);
    d.showModal();
    // Focus the first field, or the safe (cancel) button for destructive actions.
    (hasFields ? q('confirm-f-0') : danger ? q('confirm-cancel') : q('confirm-ok')).focus();
  });
}
