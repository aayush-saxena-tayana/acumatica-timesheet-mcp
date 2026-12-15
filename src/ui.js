// The few pages people see in their browser while connecting: one clean, self-contained layout.
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const ICONS = {
  ok: '<path d="M20 6 9 17l-5-5"/>',
  error: '<path d="M12 8v5"/><path d="M12 16.5v.5"/><circle cx="12" cy="12" r="9"/>',
  info: '<path d="M12 11v6"/><path d="M12 7.5v.5"/><circle cx="12" cy="12" r="9"/>',
};

/**
 * @param {import('express').Response} res
 * @param {{ status?: number, kind?: 'ok'|'error'|'info', title: string, message: string,
 *           steps?: string[], code?: string, note?: string }} p   message/steps/note are plain text
 */
export function page(res, { status = 200, kind = 'info', title, message, steps, code, note }) {
  const color = { ok: '#1a7f37', error: '#b42318', info: '#175cd3' }[kind];
  const bg = { ok: '#e9f7ee', error: '#fdecea', info: '#e8f0fd' }[kind];
  res.status(status).type('html').set('Cache-Control', 'no-store').send(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)} · Acumatica Timesheet</title>
<style>
  *{box-sizing:border-box}
  body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px;
       font:15px/1.55 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;color:#1d2939;background:#f4f6f9}
  .card{width:100%;max-width:460px;background:#fff;border:1px solid #e4e7ec;border-radius:14px;
        padding:32px 28px;box-shadow:0 1px 3px rgba(16,24,40,.06)}
  .icon{width:44px;height:44px;border-radius:50%;display:grid;place-items:center;background:${bg};margin-bottom:16px}
  .icon svg{width:24px;height:24px;fill:none;stroke:${color};stroke-width:2.2;stroke-linecap:round;stroke-linejoin:round}
  h1{font-size:20px;line-height:1.3;margin:0 0 8px}
  p{margin:0 0 12px;color:#475467}
  ol{margin:4px 0 14px;padding-left:20px;color:#475467}
  li{margin:4px 0}
  code{display:block;margin:6px 0 14px;padding:10px 12px;background:#f2f4f7;border:1px solid #e4e7ec;border-radius:8px;
       font:13px/1.45 ui-monospace,Consolas,monospace;word-break:break-all;color:#101828;user-select:all}
  .note{font-size:13px;color:#667085;margin-top:18px;padding-top:14px;border-top:1px solid #eaecf0}
  .brand{font-size:12px;color:#98a2b3;margin-top:16px;text-align:center}
</style></head>
<body><main><div class="card">
  <div class="icon"><svg viewBox="0 0 24 24" aria-hidden="true">${ICONS[kind]}</svg></div>
  <h1>${esc(title)}</h1>
  <p>${esc(message)}</p>
  ${steps?.length ? `<ol>${steps.map((s) => `<li>${esc(s)}</li>`).join('')}</ol>` : ''}
  ${code ? `<code>${esc(code)}</code>` : ''}
  ${note ? `<p class="note">${esc(note)}</p>` : ''}
</div><div class="brand">Acumatica Timesheet connector</div></main></body></html>`);
}
