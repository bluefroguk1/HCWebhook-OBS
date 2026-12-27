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
  const S = { st: null, info: { metrics: [], guesses: {} }, sel: null, demo: false, menu: false, size: { w: 400, h: 200 }, test: null, saveT: {}, saveErr: null, cfgT: null, openSync: new Set() };
  const cur = () => S.st.sources.find(s => s.id === S.sel);
  const getP = (o, p) => p.split('.').reduce((a, k) => (a == null ? a : a[k]), o);
  const setP = (o, p, v) => { const k = p.split('.'); let t = o; for (let i = 0; i < k.length - 1; i++) t = t[k[i]]; t[k[k.length - 1]] = v; };

  // ------------------------------------------------------------ boot / data
  async function boot() {
    await reload();
    if (!S.sel && S.st.sources[0]) S.sel = S.st.sources[0].id;
    render();
    refreshStatus();
    if (!S.poll) S.poll = setInterval(refreshStatus, 30000);
  }
  async function reload() {
    S.st = await api('/state');
    S.info = await api('/metrics').catch(() => ({ metrics: [], guesses: {} }));
  }
  async function refreshStatus() {
    try {
      S.test = await api('/test', 'POST');
      const before = S.info.metrics.map(m => m.id).join();
      S.info = await api('/metrics');
      renderStatus(); renderMenu();
      if (before !== S.info.metrics.map(m => m.id).join()) renderTab();   // names become available
    } catch (e) { if (e.message !== 'signed out') { S.test = { connected: false, reason: e.message }; renderStatus(); } }
  }
  function renderSyncs() {
    const rec = (S.test && S.test.recent) || [];
    $('syncs').innerHTML = rec.map(r => { const n = Object.values(r.kinds || {}).reduce((x, y) => x + y, 0), list = Object.entries(r.kinds || {}).sort((x, y) => y[1] - x[1]);
      return `<details class="sync" data-t="${r.t}" ${S.openSync.has(String(r.t)) ? 'open' : ''}><summary>${esc(new Date(r.t).toLocaleTimeString())} <span class="dim">· ${n.toLocaleString()} reading${n === 1 ? '' : 's'} · ${list.length} type${list.length === 1 ? '' : 's'}</span></summary>
        <div class="synclist">${list.map(([k, c]) => `<div><span>${esc(friendly(k))}</span><span class="dim">${c.toLocaleString()}</span></div>`).join('') || '<div class="dim">Nothing readable</div>'}</div></details>`; }).join('') || '<p>No sync received yet.</p>';
    $('syncs').querySelectorAll('details').forEach(d => d.addEventListener('toggle', () => { d.open ? S.openSync.add(d.dataset.t) : S.openSync.delete(d.dataset.t); }));
  }
  function renderStatus() {
    const t = S.test, el = $('status');
    const [cls, txt, tip] = S.saveErr && S.saveErr.id === S.sel ? ['bad', 'Not saved', S.saveErr.msg] : !t ? ['', 'Checking…', ''] : t.connected ? ['ok', 'Receiving', t.url || ''] : ['bad', 'No data yet', t.reason || ''];
    el.title = tip; el.innerHTML = `<span class="dot ${cls}"></span>${esc(txt)}`;
    const w = $('warn'); if (w) w.textContent = S.saveErr && S.saveErr.id === S.sel ? 'Not saved: ' + S.saveErr.msg : t && !t.connected ? t.reason : '';
    renderSyncs();
  }
  function openSettings() {
    $('hookurl').value = location.origin + S.st.hook.path; $('login').textContent = S.st.login; $('settings-error').textContent = '';
    $('settings').showModal();
  }
  const humanise = id => { const t = String(id).split('.').slice(-1)[0].replace(/_/g, ' ').trim(); return t.charAt(0).toUpperCase() + t.slice(1); };
  const friendly = id => { if (!id) return ''; const m = S.info.metrics.find(x => x.id === id); return m && m.label ? m.label : humanise(id); };

  // ------------------------------------------------------------ layout
  function render() {
    if (!S.st) return;
    renderSide(); renderEditor(); renderPreview(true);
  }

  function renderSide() {
    const el = document.getElementById('side');
    el.innerHTML = `<div class="top"><h2>Overlays</h2><button data-a="newmenu" aria-expanded="${!!S.menuNew}">New</button></div>
      <div id="newmenu"></div>
      <p id="warn" role="status"></p>
      <div>${S.st.sources.map(s => `<button class="src" aria-pressed="${s.id === S.sel}" data-a="sel:${s.id}">${esc(s.name)}
        <span class="dim small">${esc(s.modules.filter(m => m.enabled !== false).map(m => m.type === 'rings' ? 'Rings' : (m.label || 'Metric')).join(' · ') || 'Empty')}</span></button>`).join('') || '<p class="dim">No overlays yet. Choose New to make one.</p>'}</div>`;
    renderStatus(); renderNewMenu();
  }
  function renderNewMenu() {
    const el = document.getElementById('newmenu'); if (!el) return;
    el.innerHTML = S.menuNew ? `<div class="menu">${Object.entries(S.st.presets).map(([k, n]) => `<button class="opt" data-a="create:${k}">${esc(n)}</button>`).join('')}</div>` : '';
  }
  // ------------------------------------------------------------ editor
  const val = (p, o) => esc(getP(o || cur(), p) ?? '');
  const fText = (l, p, ph = '', list = '') => `<label class="f"><span>${l}</span><input type="text" data-p="${p}" data-t="s" value="${val(p)}" placeholder="${esc(ph)}" ${list ? `list="${list}"` : ''}></label>`;
  const fNum = (l, p, min, max, step = 1) => `<label class="f"><span>${l}</span><input type="number" data-p="${p}" data-t="n" value="${val(p)}" min="${min}" max="${max}" step="${step}"></label>`;
  const fColor = (l, p) => `<label class="f"><span>${l}</span><input type="color" data-p="${p}" data-t="s" value="${val(p) || '#ffffff'}"></label>`;
  const fChk = (l, p) => `<label class="chk"><input type="checkbox" data-p="${p}" data-t="b" ${getP(cur(), p) ? 'checked' : ''}>${l}</label>`;
  const fSel = (l, p, opts) => `<label class="f"><span>${l}</span><select data-p="${p}" data-t="s">${opts.map(([v, n]) => `<option value="${v}" ${String(getP(cur(), p)) === String(v) ? 'selected' : ''}>${n}</option>`).join('')}</select></label>`;
  const AGG = [['latest', 'Latest value'], ['sum', 'Total today'], ['hours', 'Hours with activity today'], ['avg', 'Average, last 24 h'], ['min', 'Lowest, last 24 h'], ['max', 'Highest, last 24 h']];
  const CONV = [['auto', 'Auto'], ['none', 'None'], ['kj_to_kcal', 'kJ → kcal'], ['s_to_min', 'seconds → min'], ['m_to_km', 'm → km'], ['min_to_h', 'min → hours']];

  // Data source picker shows friendly names; the metric id stays the stored value.
  function srcSelect(label, p, guess) {
    const curV = getP(cur(), p) || '', auto = S.info.guesses[guess];
    const ms = S.info.metrics.map(m => ({ id: m.id }));
    if (curV && !ms.some(m => m.id === curV)) ms.push({ id: curV });
    const names = ms.map(m => ({ id: m.id, f: friendly(m.id) })), dup = {};
    names.forEach(n => { dup[n.f] = (dup[n.f] || 0) + 1; });
    const opts = [];
    names.sort((a, b) => a.f.localeCompare(b.f)).forEach(n => opts.push([n.id, dup[n.f] > 1 ? `${n.f} (${n.id.split('.')[0]})` : n.f]));
    const sel = curV || auto || '';
    if (!sel) { const l = (S.st.lib || []).find(q => q.key === guess); opts.unshift(['', l ? `${l.label} (no data yet)` : 'No data received yet']); }   // an unset source still shows (and uses) the one picked for it automatically
    return `<label class="f"><span>${label}</span><select data-p="${p}" data-t="s">${opts.map(([v, n]) => `<option value="${v}" ${v === sel ? 'selected' : ''}>${n}</option>`).join('')}</select></label>`;
  }

  const fCard = () => fColor('Card colour', 'style.bg');
  // Transparency is the inverse of the stored card opacity.
  const fTrans = () => { const t = Math.round((1 - (getP(cur(), 'style.bgOpacity') ?? 0.72)) * 100);
    return `<label class="f"><span>Transparency: <b class="rv">${t}%</b></span><input type="range" data-p="style.bgOpacity" data-t="n" data-inv="1" value="${t}" min="0" max="100" step="1"></label>`; };

  function renderEditor() {
    const el = document.getElementById('editor'), s = cur();
    if (!s) { el.innerHTML = '<p class="dim">Create an overlay to get started.</p>'; return; }
    el.innerHTML = `<input type="text" id="name" aria-label="Overlay name" data-p="name" data-t="s" value="${esc(s.name)}"><div id="tabbody"></div>`;
    renderTab(); el.oninput = onInput; el.onchange = onInput;
  }

  function renderTab() {
    const s = cur(), b = document.getElementById('tabbody'); if (!b) return;
    b.innerHTML = `<div class="settings">${fCard()}${fTrans()}
        ${fSel('Layout', 'style.direction', [['row', 'Side by side'], ['column', 'Stacked']])}</div>` +
      s.modules.map((m, i) => modCard(m, i)).join('') +
      `<div class="row"><button data-a="menu">Add data</button></div><div id="menu"></div>
       <div class="mt row"><button class="danger" data-a="del">Delete overlay</button></div>`;
    renderMenu();
  }

  function modCard(m, i) {
    const base = `modules.${i}`;
    const head = (title) => `<div class="modhead"><b>${title}</b><span class="row"><button class="icon" aria-label="Move up" title="Move up" data-a="mv:${i}:-1">↑</button><button class="icon" aria-label="Move down" title="Move down" data-a="mv:${i}:1">↓</button><button class="icon danger" aria-label="Remove" title="Remove" data-a="rm:${i}">✕</button></span></div>`;
    if (m.type === 'rings') {
      return `<div class="mod ${m.enabled === false ? 'off' : ''}">${head('Fitness rings')}
        <div class="grid2">${fSel('Display', base + '.display', [['rings', 'Rings'], ['bars', 'Bar chart']])}</div>
        <div class="sub">${m.rings.map((r, k) => { const p = `${base}.rings.${k}`, g = S.info.guesses[r.guess] || '';
          return `<div class="ringrow"><input type="checkbox" aria-label="Show ${esc(r.label)}" data-p="${p}.enabled" data-t="b" ${r.enabled !== false ? 'checked' : ''}>
            ${fText('Label', p + '.label')}${srcSelect('Data source', p + '.metric', r.guess)}${fColor('Colour', p + '.color')}
            <div class="grid3" style="grid-column:2/-1">${fSel('Measure', p + '.agg', AGG)}${fNum('Goal', p + '.goal', 1, 100000)}${fText('Unit', p + '.unit')}</div></div>`; }).join('')}</div>
        <div class="checks">${m.display === 'bars' ? '' : fChk('Caption under rings', base + '.caption.enabled')}${fChk('Show goal', base + '.caption.showGoal')}${fChk('Use goals from Apple Watch', base + '.autoGoal')}${fChk('Celebrate when all rings close', 'behavior.celebrate')}</div></div>`;
    }
    if (m.type === 'text') {
      return `<div class="mod ${m.enabled === false ? 'off' : ''}">${head(esc(m.label || 'Text'))}
        <div class="grid2">${fSel('Shows', base + '.source', [['daily_briefing', 'Daily briefing'], ['weekly_summary', 'Weekly summary']])}${fText('Title', base + '.label')}
        ${fNum('Max characters', base + '.maxChars', 40, 1000)}${fNum('Width (px)', base + '.width', 120, 900)}
        ${fSel('Text size', base + '.size', [['sm', 'Small'], ['md', 'Medium'], ['lg', 'Large']])}</div>
        <div class="checks">${fChk('Show title', base + '.showTitle')}${fChk('Show updated time', base + '.showUpdated')}</div></div>`;
    }
    if (m.type === 'status') {
      return `<div class="mod ${m.enabled === false ? 'off' : ''}">${head(esc(m.label || 'Last sync'))}
        <div class="grid3">${fText('Label', base + '.label')}${fNum('Amber after (min)', base + '.warnMin', 1, 100000)}${fNum('Red after (min)', base + '.badMin', 1, 100000)}</div>
        <div class="checks">${fChk('Show status dot', base + '.showDot')}</div></div>`;
    }
    const g = S.info.guesses[m.guess] || '';
    return `<div class="mod ${m.enabled === false ? 'off' : ''}">${head(esc(m.label || 'Data item'))}
      <div class="grid2">${fText('Label', base + '.label')}${srcSelect('Data source', base + '.metric', m.guess)}
      ${fSel('Measure', base + '.agg', AGG)}${fText('Unit text', base + '.unit')}
      ${fNum('Decimals', base + '.decimals', 0, 4)}${fSel('Number size', base + '.size', [['sm', 'Small'], ['md', 'Medium'], ['lg', 'Large']])}
      ${fColor('Colour', base + '.color')}${fSel('Unit conversion', base + '.convert', CONV)}</div>
      <div class="checks">${fChk('Show label', base + '.showLabel')}${fChk('Show updated time', base + '.showUpdated')}${fChk('Sparkline', base + '.spark')}${fChk('Count up on start', base + '.countUp')}${fChk('Thousands separator', base + '.thousands')}</div></div>`;
  }

  function menuItems() {
    const items = [], used = new Set();
    for (const l of S.st.lib) { const id = S.info.guesses[l.key]; if (id) { used.add(id); items.push({ a: 'addlib:' + l.key, name: l.label, desc: l.desc }); } }
    for (const e of S.st.extras || []) if (S.test && S.test.extras && S.test.extras[e.key]) items.push({ a: 'addlib:' + e.key, name: e.label, desc: e.desc });
    const dup = {}; S.info.metrics.forEach(m => { const f = friendly(m.id); dup[f] = (dup[f] || 0) + 1; });
    for (const m of S.info.metrics) if (!used.has(m.id)) { const f = friendly(m.id); items.push({ a: 'addmetric:' + m.id, name: dup[f] > 1 ? `${f} (${m.id.split('.')[0]})` : f, desc: m.unit ? 'Unit: ' + m.unit : '' }); }
    return items;
  }
  function renderMenu() {
    const el = document.getElementById('menu'); if (!el) return;
    if (!S.menu) { el.innerHTML = ''; return; }
    el.innerHTML = `<div class="menu"><input type="text" id="msearch" aria-label="Search data" placeholder="Search data…" value="${esc(S.q || '')}" autocomplete="off"><div id="mlistbox"></div></div>`;
    const box = document.getElementById('mlistbox'), inp = document.getElementById('msearch');
    const fill = () => {
      S.q = inp.value; const q = S.q.trim().toLowerCase();
      const its = menuItems().filter(i => !q || (i.name + ' ' + i.desc).toLowerCase().includes(q));
      box.innerHTML = its.map(i => `<button class="opt" data-a="${esc(i.a)}">${esc(i.name)}${i.desc ? `<span class="dim small">${esc(i.desc)}</span>` : ''}</button>`).join('')
        || `<div class="dim small" style="padding:8px">${S.test && S.test.connected ? 'No matching data.' : 'Nothing received yet. Run a sync in the app.'}</div>`;
    };
    inp.oninput = fill; fill(); inp.focus();
  }

  // ------------------------------------------------------------ preview
  function renderPreview(rebuild) {
    const el = document.getElementById('preview'), s = cur();
    if (!s) { el.innerHTML = ''; return; }
    if (rebuild) {
      const url = location.origin + '/o/' + s.token;
      el.innerHTML = `<h2>Live preview</h2>
        <div class="stage" id="stage"><iframe id="pf" title="Overlay preview" src="/o/${s.token}?preview=1" width="${S.size.w}" height="${S.size.h}"></iframe></div>
        <label class="chk"><input type="checkbox" id="demo" ${S.demo ? 'checked' : ''}>Use sample data in preview</label>
        ${fChk('Replay animations when shown in OBS', 'behavior.replayOnActive')}
        <h2 id="u-title">Browser source URL</h2><input type="text" id="u" readonly aria-labelledby="u-title" value="${esc(url)}">
        <div class="row"><button data-a="copy">Copy URL</button><button data-a="regen">Regenerate URL</button></div>
        <p class="dim small">In OBS, set Width to <b id="osw">${S.size.w}px</b> and Height to <b id="osh">${S.size.h}px</b>.</p>`;
      el.oninput = onInput; el.onchange = onInput;
      document.getElementById('demo').onchange = e => { S.demo = e.target.checked; postPreview({ t: 'demo', on: S.demo }); };
      document.getElementById('pf').onload = () => setTimeout(() => { pushConfig(); if (S.demo) postPreview({ t: 'demo', on: true }); }, 120);
    }
    fitPreview();
  }
  function fitPreview() {
    const st = document.getElementById('stage'), f = document.getElementById('pf'); if (!st || !f) return;
    f.width = S.size.w; f.height = S.size.h;
    const k = Math.min(1, (st.clientWidth - 16) / S.size.w, (st.clientHeight - 16) / S.size.h);
    f.style.transform = `translate(-50%, -50%) scale(${k})`;
    const w = document.getElementById('osw'), h = document.getElementById('osh'); if (w) w.textContent = S.size.w + 'px'; if (h) h.textContent = S.size.h + 'px';
  }
  const postPreview = m => { const f = document.getElementById('pf'); if (f && f.contentWindow) f.contentWindow.postMessage(m, '*'); };
  function pushConfig() { const s = cur(); if (s) postPreview({ t: 'config', cfg: { id: s.id, token: s.token, name: s.name, style: s.style, behavior: { ...s.behavior, demo: false }, modules: s.modules } }); }
  window.addEventListener('message', e => {
    const m = e.data || {};
    if (m.t === 'size') { S.size = { w: Math.max(100, m.w), h: Math.max(60, m.h) }; fitPreview(); }
  });
  window.addEventListener('resize', fitPreview);

  // ------------------------------------------------------------ saving
  // One timer per overlay, so switching overlays inside the delay cannot drop an edit.
  function queueSave() {
    const id = S.sel;
    clearTimeout(S.saveT[id]);
    S.saveT[id] = setTimeout(async () => {
      const s = S.st.sources.find(x => x.id === id); if (!s) return;
      try { await api('/sources/' + id, 'PUT', { name: s.name, style: s.style, behavior: s.behavior, modules: s.modules }); if (S.saveErr && S.saveErr.id === id) S.saveErr = null; postPreview({ t: 'refetch' }); }
      catch (e) { if (e.message === 'signed out') return; S.saveErr = { id, msg: e.message }; }
      renderStatus();
    }, 400);
  }
  function changed(structural) {
    clearTimeout(S.cfgT); S.cfgT = setTimeout(pushConfig, 150);
    queueSave();
    if (structural) { renderSide(); renderTab(); }
  }
  function onInput(e) {
    const t = e.target, p = t.dataset && t.dataset.p; if (!p) return;
    let v = t.dataset.t === 'b' ? t.checked : t.dataset.t === 'n' ? (t.value === '' ? 0 : +t.value) : t.value;
    const shown = v; if (t.dataset.inv) v = (100 - v) / 100;
    setP(cur(), p, v);
    if (t.type === 'range') { const rv = t.closest('label').querySelector('.rv'); if (rv) rv.textContent = t.dataset.inv ? shown + '%' : v; }
    if (/\.display$/.test(p) && e.type === 'change') renderTab();
    if (p === 'name') renderSide(); else if (/modules\.\d+\.(label|enabled)$/.test(p) && e.type === 'change') renderSide();
    if (t.dataset.t === 'b' && /modules\.\d+\.enabled$/.test(p) && e.type === 'change') renderTab();
    changed(false);
  }

  // ------------------------------------------------------------ actions
  async function onClick(e) {
    const el = e.target.closest('[data-a]'); if (!el) return;
    const [a, x, y] = el.dataset.a.split(':'); const s = cur();
    try {
      if (a === 'logout') { await api('/logout', 'POST'); location.href = '/'; }
      else if (a === 'newmenu') { S.menuNew = !S.menuNew; el.setAttribute('aria-expanded', S.menuNew); renderNewMenu(); }
      else if (a === 'create') { const n = await api('/sources', 'POST', { preset: x }); S.st.sources.push(n); S.sel = n.id; S.menuNew = false; render(); }
      else if (a === 'sel') { S.sel = x; render(); }
      else if (a === 'menu') { S.menu = !S.menu; renderMenu(); }
      else if (a === 'addlib') { const l = S.st.lib.concat(S.st.extras || []).find(q => q.key === x); s.modules.push(structuredClone(l.module)); fresh(s); S.menu = false; changed(true); }
      else if (a === 'addmetric') { const m = structuredClone(S.st.templates.metric); m.label = friendly(x); m.metric = x; s.modules.push(m); fresh(s); S.menu = false; S.q = ''; changed(true); }
      else if (a === 'rm') { s.modules.splice(+x, 1); changed(true); }
      else if (a === 'mv') { const i = +x, j = i + +y; if (j >= 0 && j < s.modules.length) { [s.modules[i], s.modules[j]] = [s.modules[j], s.modules[i]]; changed(true); } }
      else if (a === 'copy') await copy(el, $('u'));
      else if (a === 'copyhook') await copy(el, $('hookurl'));
      else if (a === 'newhook') { if (confirm('Regenerate the address? Your phone stops sending data until you paste the new one into the app.')) { S.st.hook = await api('/hook', 'POST'); $('hookurl').value = location.origin + S.st.hook.path; } }
      else if (a === 'clearreadings') { if (confirm('Delete all stored readings?')) { await api('/clear', 'POST'); await refreshStatus(); } }
      else if (a === 'dup') { const n = await api(`/sources/${s.id}/duplicate`, 'POST'); S.st.sources.push(n); S.sel = n.id; render(); }
      else if (a === 'regen') { if (confirm('Regenerate the URL? The current one stops working until you paste the new one into OBS.')) { const n = await api(`/sources/${s.id}/regenerate`, 'POST'); s.token = n.token; render(); } }
      else if (a === 'del') { if (confirm(`Delete "${s.name}"? It will go blank in OBS.`)) { await api('/sources/' + s.id, 'DELETE'); S.st.sources = S.st.sources.filter(q => q.id !== s.id); S.sel = S.st.sources[0] && S.st.sources[0].id; render(); } }
    } catch (err) { if (err.message === 'signed out') return; if ($('settings').open) $('settings-error').textContent = err.message; else alert(err.message); }
  }
  async function copy(button, input) {
    const label = button.textContent;
    input.select();
    try { await navigator.clipboard.writeText(input.value); button.textContent = 'Copied'; } catch { button.textContent = 'Press Ctrl+C or Cmd+C'; }
    setTimeout(() => { button.textContent = label; }, 2000);
  }
  const fresh = s => { s.modules.forEach(m => { if (!m.id) m.id = Math.random().toString(16).slice(2, 10); }); };

  document.addEventListener('click', onClick);
  $('cog').onclick = $('status').onclick = () => { if (S.st) openSettings(); };
  $('close').onclick = () => $('settings').close();
  boot().catch(e => { if (e.message !== 'signed out') $('editor').textContent = 'Could not load. Check your connection, then refresh the page.'; });
})();
