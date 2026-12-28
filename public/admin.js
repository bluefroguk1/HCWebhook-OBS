(() => {
  'use strict';
  const $ = id => document.getElementById(id);
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const api = async (path, method = 'GET', body) => {
    const r = await fetch('/api' + path, { method, headers: method !== 'GET' ? { 'Content-Type': 'application/json' } : {}, body: method !== 'GET' ? JSON.stringify(body || {}) : undefined });
    const j = await r.json().catch(() => ({}));
    if (r.status === 401) { location.href = '/'; throw new Error('signed out'); }
    if (!r.ok) throw new Error(j.error || 'HTTP ' + r.status);
    return j;
  };
  const S = { st: null, sel: 0, size: { w: 400, h: 200 }, syncs: null, loadErr: null, saveT: {}, saveErr: null, cfgT: null, openSync: new Set() };
  const cur = () => S.st.sources[S.sel];
  const getP = (o, p) => p.split('.').reduce((a, k) => a[k], o);
  const setP = (o, p, v) => { const k = p.split('.'), last = k.pop(); k.reduce((a, x) => a[x], o)[last] = v; };
  const fields = document.querySelectorAll('[data-p]');

  // ------------------------------------------------------------ status and syncs
  const humanise = id => { const t = String(id).replace(/_/g, ' ').trim(); return t.charAt(0).toUpperCase() + t.slice(1); };
  function renderSyncs() {
    const rec = S.syncs ? S.syncs.recent : [];
    $('syncs').innerHTML = rec.map(r => { const list = Object.entries(r.kinds || {}).sort((x, y) => y[1] - x[1]), n = list.reduce((x, y) => x + y[1], 0);
      return `<details class="sync" data-t="${r.t}" ${S.openSync.has(String(r.t)) ? 'open' : ''}><summary>${esc(new Date(r.t).toLocaleTimeString())} <span class="dim">· ${n.toLocaleString()} reading${n === 1 ? '' : 's'} · ${list.length} type${list.length === 1 ? '' : 's'}</span></summary>
        <div class="synclist">${list.map(([k, c]) => `<div><span>${esc(humanise(k))}</span><span class="dim">${c.toLocaleString()}</span></div>`).join('') || '<div class="dim">Nothing readable</div>'}</div></details>`; }).join('') || '<p>No sync received yet.</p>';
    $('syncs').querySelectorAll('details').forEach(d => d.addEventListener('toggle', () => { d.open ? S.openSync.add(d.dataset.t) : S.openSync.delete(d.dataset.t); }));
  }
  function renderStatus() {
    const last = S.syncs && S.syncs.last, err = S.saveErr ? 'Not saved: ' + S.saveErr : S.loadErr;
    const [cls, txt] = S.saveErr ? ['bad', 'Not saved'] : err ? ['bad', 'Offline'] : !S.syncs ? ['', 'Checking…'] : last ? ['ok', 'Receiving'] : ['bad', 'No data yet'];
    $('status').title = last ? 'Last data ' + new Date(last.t).toLocaleString() : ''; $('status').innerHTML = `<span class="dot ${cls}"></span>${esc(txt)}`;
    $('warn').textContent = err || (S.syncs && !last ? 'No data yet. Copy your webhook address from Settings into the Health Webhook app, then run a sync.' : '');
  }
  async function refreshStatus() {
    try { S.syncs = await api('/syncs'); S.loadErr = null; } catch (e) { if (e.message === 'signed out') return; S.loadErr = 'Could not reach the server: ' + e.message; }
    renderStatus(); renderSyncs();
  }

  // ------------------------------------------------------------ page
  function render() {
    const s = cur();
    $('tabs').innerHTML = S.st.sources.map((x, i) => `<button data-a="sel:${i}" aria-pressed="${i === S.sel}">${esc(x.name)}</button>`).join('');
    for (const el of document.querySelectorAll('[data-for]')) el.hidden = el.dataset.for !== s.kind;
    for (const f of fields) {
      if (f.closest('[hidden]')) continue;
      const v = getP(s, f.dataset.p);
      if (f.type === 'checkbox') f.checked = v; else f.value = f.type === 'range' ? Math.round((1 - v) * 100) : v;   // transparency is the inverse of the stored opacity
    }
    $('trans').textContent = Math.round((1 - s.style.bgOpacity) * 100) + '%';
    $('u').value = location.origin + '/o/' + s.token;
    $('pf').src = `/o/${s.token}?preview=1`;
    renderStatus();
  }
  function fitPreview() {
    const st = $('stage'), f = $('pf'), { w, h } = S.size;
    f.width = w; f.height = h;
    f.style.transform = `translate(-50%, -50%) scale(${Math.min(1, (st.clientWidth - 16) / w, (st.clientHeight - 16) / h)})`;
    $('osw').textContent = w + 'px'; $('osh').textContent = h + 'px';
  }
  const postPreview = m => $('pf').contentWindow.postMessage(m, location.origin);
  $('pf').onload = () => { if (S.st && $('demo').checked) postPreview({ t: 'demo', on: true }); };
  $('demo').onchange = e => postPreview({ t: 'demo', on: e.target.checked });
  window.addEventListener('message', e => {
    if (e.origin !== location.origin || !e.data || e.data.t !== 'size') return;
    const up = n => Math.ceil(n / 10) * 10;
    S.size = { w: Math.max(100, up(e.data.w)), h: Math.max(60, up(e.data.h)) }; fitPreview();
  });
  window.addEventListener('resize', fitPreview);

  // ------------------------------------------------------------ saving
  // One timer per overlay, so switching overlays inside the delay cannot drop an edit.
  function queueSave(s) {
    clearTimeout(S.saveT[s.id]);
    S.saveT[s.id] = setTimeout(async () => {
      try { await api('/sources/' + s.id, 'PUT', { style: s.style, behavior: s.behavior, modules: s.modules }); S.saveErr = null; }
      catch (e) { if (e.message === 'signed out') return; S.saveErr = e.message; }
      renderStatus();
    }, 400);
  }
  for (const f of fields) f.oninput = () => {
    setP(cur(), f.dataset.p, f.type === 'checkbox' ? f.checked : f.type === 'range' ? (100 - f.value) / 100 : f.value);
    if (f.type === 'range') $('trans').textContent = f.value + '%';
    clearTimeout(S.cfgT); S.cfgT = setTimeout(() => postPreview({ t: 'config', cfg: cur() }), 150);
    queueSave(cur());
  };

  // ------------------------------------------------------------ actions
  async function copy(button, input) {
    const label = button.textContent;
    input.select();
    try { await navigator.clipboard.writeText(input.value); button.textContent = 'Copied'; } catch { button.textContent = 'Press Ctrl+C or Cmd+C'; }
    setTimeout(() => { button.textContent = label; }, 2000);
  }
  const showHook = () => { $('hookurl').value = location.origin + S.st.hook.path; };
  const actions = {
    sel: (el, i) => { S.sel = +i; render(); $('tabs').children[S.sel].focus(); },
    copy: el => copy(el, $('u')),
    regen: async () => { if (confirm('Regenerate the URL? The current one stops working until you paste the new one into OBS.')) { const s = cur(); s.token = (await api(`/sources/${s.id}/regenerate`, 'POST')).token; render(); } },
    replay: async () => { postPreview({ t: 'replay' }); await api(`/sources/${cur().id}/replay`, 'POST'); },
    copyhook: el => copy(el, $('hookurl')),
    newhook: async () => { if (confirm('Regenerate the address? You will need to update the Health Webhook app with the new URL once it is generated.')) { S.st.hook = await api('/hook', 'POST'); showHook(); } },
    clearreadings: async () => { if (confirm('Delete all stored readings? You can’t undo this.')) { await api('/clear', 'POST'); await refreshStatus(); } },
    logout: async () => { await api('/logout', 'POST'); location.href = '/'; },
  };
  document.addEventListener('click', async e => {
    const el = e.target.closest('[data-a]'); if (!el || !S.st) return;
    const [a, x] = el.dataset.a.split(':');
    try { await actions[a](el, x); }
    catch (err) { if (err.message === 'signed out') return; if ($('settings').open) $('settings-error').textContent = err.message; else alert(err.message); }
  });
  $('cog').onclick = $('status').onclick = () => {
    if (!S.st) return;
    showHook(); $('login').textContent = S.st.login; $('open').hidden = !!S.st.login; $('who').hidden = $('logout').hidden = !S.st.login; $('settings-error').textContent = '';
    $('settings').showModal();
  };
  $('close').onclick = () => $('settings').close();

  (async () => {
    S.st = await api('/state');
    render(); refreshStatus(); setInterval(refreshStatus, 30000);
  })().catch(e => { if (e.message !== 'signed out') $('warn').textContent = 'Could not load. Check your connection, then refresh the page.'; });
})();
