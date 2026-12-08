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
//
// Self-styled (no dependency on page CSS) so it works on every page.
// Classic scripts can load it with: (await import('./js/confirm-dialog.js')).confirmDialog
// =====================================================================

const CSS = `
#confirm-dialog { border:none; padding:0; background:transparent; width:100%; max-width:min(30rem, calc(100vw - 2rem)); font-family:Manrope,system-ui,sans-serif; color:#1b1c1b; }
#confirm-dialog [hidden] { display:none !important; }
#confirm-dialog::backdrop { background:rgba(27,28,27,.3); backdrop-filter:blur(4px); -webkit-backdrop-filter:blur(4px); }
#confirm-dialog[open] { animation:cd-in .18s ease-out; }
@keyframes cd-in { from { opacity:0; transform:translateY(8px) scale(.98); } }
#confirm-dialog .cd-card { background:#fff; border-radius:2rem; padding:1.75rem; box-shadow:0 20px 50px rgba(27,28,27,.12); }
@media (min-width:768px) { #confirm-dialog .cd-card { padding:2rem; } }
#confirm-dialog .cd-head { display:flex; align-items:flex-start; gap:1rem; }
#confirm-dialog .cd-icon { flex-shrink:0; width:2.75rem; height:2.75rem; border-radius:9999px; display:flex; align-items:center; justify-content:center; font-size:22px; }
#confirm-dialog .cd-title { font-family:'Noto Serif',serif; font-size:1.5rem; line-height:1.25; margin:0; padding-top:.35rem; }
#confirm-dialog .cd-msg { color:#574145; font-size:.875rem; line-height:1.6; margin:.5rem 0 0; white-space:pre-line; }
#confirm-dialog .cd-fields { margin-top:1.5rem; display:grid; gap:1.25rem; }
#confirm-dialog .cd-label { display:block; font-size:.7rem; font-weight:700; text-transform:uppercase; letter-spacing:.12em; color:#574145; margin-bottom:.25rem; }
#confirm-dialog .cd-group:focus-within .cd-label { color:#a82a55; }
#confirm-dialog .cd-input { width:100%; background:transparent; border:none; border-bottom:1px solid rgba(221,191,196,.6); border-radius:0; padding:.5rem 0; font:inherit; font-size:1rem; color:#1b1c1b; outline:none; box-shadow:none; resize:vertical; }
#confirm-dialog .cd-input:focus { border-bottom:2px solid #775a19; }
#confirm-dialog .cd-input::placeholder { color:rgba(87,65,69,.45); }
#confirm-dialog .cd-err { color:#ba1a1a; font-size:.875rem; margin:1rem 0 0; }
#confirm-dialog .cd-actions { display:flex; justify-content:flex-end; flex-wrap:wrap; gap:.75rem; margin-top:2rem; }
#confirm-dialog .cd-btn { display:inline-flex; align-items:center; justify-content:center; border:none; cursor:pointer; border-radius:9999px; font:inherit; font-weight:700; font-size:.8rem; letter-spacing:.06em; text-transform:uppercase; min-height:2.6rem; padding:0 1.25rem; transition:transform .15s, background .2s; }
#confirm-dialog .cd-btn:active { transform:scale(.97); }
#confirm-dialog .cd-btn:focus-visible { outline:2px solid #775a19; outline-offset:2px; }
#confirm-dialog .cd-cancel { background:#f0edeb; color:#7d4c6f; }
#confirm-dialog .cd-cancel:hover { background:#eae8e6; }
#confirm-dialog .cd-ok { background:linear-gradient(135deg,#a82a55 0%,#c9446d 100%); color:#fff; }
#confirm-dialog .cd-ok.cd-danger { background:#ba1a1a; }
`;

const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

let dlg;
function ensureDialog() {
  if (dlg) return dlg;
  const style = document.createElement('style');
  style.textContent = CSS;
  document.head.appendChild(style);
  dlg = document.createElement('dialog');
  dlg.id = 'confirm-dialog';
  dlg.setAttribute('aria-labelledby', 'confirm-title');
  dlg.setAttribute('aria-describedby', 'confirm-message');
  dlg.innerHTML = `
    <form method="dialog" class="cd-card" novalidate>
      <div class="cd-head">
        <span id="confirm-icon" class="material-symbols-outlined cd-icon" aria-hidden="true"></span>
        <div style="min-width:0;flex:1">
          <h2 id="confirm-title" class="cd-title"></h2>
          <p id="confirm-message" class="cd-msg"></p>
        </div>
      </div>
      <div id="confirm-fields" class="cd-fields"></div>
      <p id="confirm-error" class="cd-err" role="alert" hidden></p>
      <div class="cd-actions">
        <button type="button" id="confirm-cancel" class="cd-btn cd-cancel"></button>
        <button type="submit" id="confirm-ok" class="cd-btn cd-ok"></button>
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
  q('confirm-ok').classList.toggle('cd-danger', danger);
  const ic = q('confirm-icon');
  ic.textContent = icon || (danger ? 'warning' : hasFields ? 'edit' : 'help');
  ic.style.background = danger ? 'rgba(186,26,26,.1)' : 'rgba(168,42,85,.08)';
  ic.style.color = danger ? '#ba1a1a' : '#a82a55';
  q('confirm-error').hidden = true;

  q('confirm-fields').hidden = !hasFields;
  q('confirm-fields').innerHTML = (fields || []).map((f, i) => {
    const id = `confirm-f-${i}`;
    const opt = f.optional ? ' <span style="opacity:.5;font-weight:400;text-transform:none;letter-spacing:0">(optional)</span>' : '';
    const common = `id="${id}" name="${esc(f.name)}" class="cd-input" placeholder="${esc(f.placeholder || '')}" autocomplete="off"`;
    const input = f.type === 'textarea'
      ? `<textarea ${common} rows="${f.rows || 3}">${esc(f.value || '')}</textarea>`
      : `<input ${common} type="${esc(f.type || 'text')}" value="${esc(f.value ?? '')}"${f.inputmode ? ` inputmode="${esc(f.inputmode)}"` : ''}${f.step ? ` step="${esc(f.step)}"` : ''}/>`;
    return `<div class="cd-group"><label class="cd-label" for="${id}">${esc(f.label)}${opt}</label>${input}</div>`;
  }).join('');

  if (d.open) return Promise.resolve(hasFields ? null : false); // one at a time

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
