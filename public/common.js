// Small shared helpers for every page.
async function api(method, url, body) {
  const r = await fetch(url, { method, headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const data = await r.json().catch(() => ({}));
  if (r.status === 401 && location.pathname.startsWith('/app')) { location.href = '/?next=' + encodeURIComponent(location.pathname + location.search); throw new Error('Not logged in'); }
  if (!r.ok) throw new Error(data.error || `Request failed (${r.status})`);
  return data;
}
const $ = (s, el = document) => el.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function toast(msg) {
  let t = $('.toast'); if (!t) { t = document.createElement('div'); t.className = 'toast'; document.body.appendChild(t); }
  t.textContent = msg; t.classList.add('show'); clearTimeout(t._h); t._h = setTimeout(() => t.classList.remove('show'), 2200);
}
async function copy(text) { await navigator.clipboard.writeText(text); toast('Copied'); }
const fmtDate = (d) => new Date(d).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
// Render plain lesson text: lines starting with "- " become bullets.
function renderBody(text) {
  const out = []; let list = null;
  for (const line of String(text).split('\n')) {
    const m = line.match(/^\s*[-•*]\s+(.*)/);
    if (m) { if (!list) { list = []; out.push(list); } list.push(m[1]); }
    else { list = null; if (line.trim()) out.push(line); }
  }
  return out.map((b) => Array.isArray(b) ? `<ul>${b.map((i) => `<li>${esc(i)}</li>`).join('')}</ul>` : `<p>${esc(b)}</p>`).join('');
}
async function logout() { await api('POST', '/api/logout'); location.href = '/'; }
