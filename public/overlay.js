/* Overlay renderer. Used by OBS (/o/<token>) and by the live preview in the web page. */
(() => {
  'use strict';
  const NS = 'http://www.w3.org/2000/svg';
  const q = new URLSearchParams(location.search);
  const PREVIEW = q.get('preview') === '1';
  const token = location.pathname.split('/')[2];
  const root = document.getElementById('root');
  const REFRESH_MS = 15000, NUMBER_MS = 900, RING = { size: 170, thickness: 15 };
  let cfg = null, cfgText = '', data = null, demoForce = q.get('demo') === '1';
  let view = null, lastPlay = 0;   // view: the rings or the steps, as drawn

  const $ = (t, c, p) => { const e = document.createElement(t); if (c) e.className = c; if (p) p.appendChild(e); return e; };
  const S = (t, a, p) => { const e = document.createElementNS(NS, t); for (const k in a) e.setAttribute(k, a[k]); if (p) p.appendChild(e); return e; };

  // ------------------------------------------------------------ animated numbers (NumberFlow)
  // num(parent, opts) -> { el, set(value, {animate}) }.  Falls back to plain text if NumberFlow didn't load.
  function num(parent, { thousands = true, cls = 'num' } = {}) {
    const wrap = $('span', cls, parent), dash = $('span', 'dash', wrap); dash.textContent = '--';
    let flow = null, suffix = '', padT = null;
    const baseFmt = { maximumFractionDigits: 0, useGrouping: !!thousands };
    if (window.customElements && customElements.get('number-flow')) {
      flow = document.createElement('number-flow'); flow.style.display = 'none'; wrap.appendChild(flow);
      flow.format = baseFmt;
      flow.transformTiming = flow.spinTiming = { duration: NUMBER_MS, easing: 'cubic-bezier(.2,.8,.2,1)' };
      flow.opacityTiming = { duration: 450, easing: 'ease-out' };
    }
    return {
      el: wrap,
      setSuffix(x) { suffix = x; if (flow) flow.numberSuffix = x; },
      set(v, { animate = true, from = null } = {}) {
        if (v == null || Number.isNaN(v)) { dash.textContent = '--'; dash.style.display = ''; if (flow) flow.style.display = 'none'; return; }
        if (!flow) { dash.textContent = v.toLocaleString(undefined, baseFmt) + suffix; return; }
        dash.style.display = 'none'; flow.style.display = '';
        flow.animated = animate;
        if (from != null && animate) {
          // Zero-pad the start value (0,000 -> 4,800) so digits roll in place instead of the number growing.
          flow.format = { ...baseFmt, minimumIntegerDigits: String(Math.trunc(Math.abs(v))).length };
          flow.update(from);
          requestAnimationFrame(() => requestAnimationFrame(() => flow.update(v)));
          clearTimeout(padT); padT = setTimeout(() => { flow.format = baseFmt; }, NUMBER_MS + 500);
        } else flow.update(v);
      },
    };
  }

  // ------------------------------------------------------------ values
  const statOf = r => data && data.metrics && data.metrics[r.key];
  function valueOf(r) {
    const st = statOf(r);
    return st && st[r.agg] != null ? st[r.agg] : null;
  }
  const ago = t => { const m = Math.round((Date.now() - new Date(t)) / 60000); return m < 1 ? 'just now' : m < 60 ? m + ' min ago' : Math.round(m / 60) + ' h ago'; };

  // ------------------------------------------------------------ build
  function build() {
    if (view) { clearInterval(view.cycleT); clearTimeout(view.celebT); clearTimeout(view.celebrateT); }
    const m = cfg.modules[0];
    root.style.background = cfg.style.bg + Math.round(cfg.style.bgOpacity * 255).toString(16).padStart(2, '0');   // #rrggbbaa
    view = m.type === 'rings' ? buildRings(m) : buildMetric(m);
    root.replaceChildren(view.box);
    reportSize();
  }

  function buildRings(m) {
    const box = $('div', 'ringcol'), sz = RING.size, T = RING.thickness;
    const svg = S('svg', { viewBox: `0 0 ${sz} ${sz}`, width: sz, height: sz }, box);
    const items = m.rings.map((r, i) => {
      const rad = sz / 2 - T / 2 - 2 - i * (T + 3);
      const C = 2 * Math.PI * rad, base = { cx: sz / 2, cy: sz / 2, r: rad, transform: `rotate(-90 ${sz / 2} ${sz / 2})`, 'stroke-width': T };
      S('circle', { ...base, class: 'track', stroke: r.color, 'stroke-opacity': .25 }, svg);
      const mk = () => S('circle', { ...base, class: 'arc', stroke: r.color, 'stroke-dasharray': C, 'stroke-dashoffset': C }, svg);
      const lap1 = mk(), lap2 = mk();   // lap 2 is the darker overlap drawn over lap 1 once a goal is passed
      lap2.style.filter = 'brightness(.7) drop-shadow(0 0 2px rgba(0,0,0,.55))';
      return { cfg: r, C, lap1, lap2, frac: 0, val: null, goal: r.goal };
    });
    const rm = { m, box, svg, items, cap: null, played: false, idx: 0, override: null, closed: false, cycleT: null, celebT: null, celebrateT: null };
    if (m.caption.enabled) {
      rm.cap = $('div', 'caption', box);
      rm.capLabel = $('span', '', rm.cap);
      rm.capNum = num(rm.cap, { cls: 'capnum' });
      rm.capNum.el.style.fontWeight = '700';
      rm.capText = $('span', '', rm.cap); // shown for the celebration message
      rm.capText.style.display = 'none';
      rm.cycleT = setInterval(() => nextCaption(rm), 4000);
    }
    items.forEach(it => setRing(it, 0, true));
    return rm;
  }

  // Lap 2 (the darker overlap) is always in the DOM, so its offset animates like lap 1 and sweeps over the
  // first lap once that has closed. d1/d2 are transition delays in seconds.
  function setRing(it, f, instant, d1 = 0, d2) {
    f = Math.max(0, f);
    if (d2 === undefined) d2 = it.frac < 1 && f > 1 ? 0.9 : 0;   // crossing 100% live: wait for lap 1 to close
    for (const [a, d] of [[it.lap1, d1], [it.lap2, d2]]) {
      a.style.transition = instant ? 'none' : `stroke-dashoffset 1.4s cubic-bezier(.2,.8,.2,1) ${d}s`;
    }
    it.frac = f;
    it.lap1.style.strokeDashoffset = it.C * (1 - Math.min(f, 1));
    it.lap2.style.strokeDashoffset = it.C * (1 - (f > 1 ? Math.min(f - 1, 1) : 0));
    it.lap2.style.opacity = f > 1 ? 1 : 0;   // opacity flips instantly (no transition) so nothing pops in half-drawn
  }

  function buildMetric(m) {
    const box = $('div', 'metric ' + m.size);
    if (m.showLabel && m.label) { const l = $('div', 'label', box); l.textContent = m.label; }
    const row = $('div', 'row', box);
    const n = num(row, { thousands: m.thousands });
    n.el.style.color = m.color;
    const sub = $('div', 'sub', box);
    return { m, box, n, sub, played: false };
  }

  // ------------------------------------------------------------ captions
  function renderCaption(rm, animate = false) {
    if (!rm.cap) return;
    if (rm.override) {
      rm.capLabel.textContent = ''; rm.capNum.el.style.display = 'none'; rm.capText.style.display = '';
      rm.capText.textContent = rm.override; rm.cap.style.color = '#fff'; return;
    }
    rm.capText.style.display = 'none'; rm.capNum.el.style.display = '';
    const list = rm.items.filter(i => i.val != null);
    if (!list.length) { rm.capLabel.textContent = ''; rm.capNum.set(null); return; }
    const it = list[rm.idx % list.length], r = it.cfg;
    rm.capLabel.textContent = r.label || r.key;
    rm.cap.style.color = r.color;
    rm.capNum.setSuffix('/' + it.goal + (r.unit ? ' ' + r.unit : ''));
    rm.capNum.set(Math.round(it.val), { animate });
  }
  function nextCaption(rm) {
    if (rm.override) return;
    rm.cap.classList.add('out');
    setTimeout(() => { rm.idx++; renderCaption(rm, false); rm.cap.classList.remove('out'); }, 300);
  }

  // ------------------------------------------------------------ celebration
  const allClosed = rm => cfg.behavior.celebrate && rm.items.every(i => i.val != null && i.frac >= 1);
  function celebrate(rm) {
    rm.svg.classList.remove('celebrate'); void rm.svg.getBoundingClientRect(); rm.svg.classList.add('celebrate');
    rm.override = 'Rings closed!'; renderCaption(rm);
    clearTimeout(rm.celebT);
    rm.celebT = setTimeout(() => { rm.override = null; rm.svg.classList.remove('celebrate'); renderCaption(rm); }, 3200);
  }

  // ------------------------------------------------------------ animation entry points
  function playIntro(rm) {
    rm.items.forEach(i => setRing(i, 0, true));
    void rm.svg.getBoundingClientRect();
    rm.items.forEach((i, k) => setRing(i, i.val == null ? 0 : i.val / (i.goal || 1), false, k * 0.25, k * 0.25 + 0.9));
    rm.override = null; rm.svg.classList.remove('celebrate'); rm.idx = 0;
    renderCaption(rm, false);
    clearTimeout(rm.celebrateT);
    if (allClosed(rm)) rm.celebrateT = setTimeout(() => celebrate(rm), 3000);
  }
  function playMetricIntro(mm) {
    const v = valueOf(mm.m);
    mm.n.set(v == null ? null : Math.round(v), { animate: mm.m.countUp, from: 0 });
  }
  const replayAll = () => { if (!view) return; lastPlay = Date.now(); (view.items ? playIntro : playMetricIntro)(view); };
  const replay = () => { if (Date.now() - lastPlay > 800) replayAll(); };

  // ------------------------------------------------------------ data -> DOM
  function update() {
    if (!view || !data) return;
    const intro = !view.played; view.played = true;
    if (view.items) {
      const rm = view;
      for (const it of rm.items) { it.val = valueOf(it.cfg); const st = statOf(it.cfg); it.goal = (st && st.goal) || it.cfg.goal; }   // the goal set on the Watch, when it is sent
      const closed = allClosed(rm);
      if (intro) replayAll();
      else {
        rm.items.forEach(it => setRing(it, it.val == null ? 0 : it.val / (it.goal || 1), false));
        renderCaption(rm, true);
        if (closed && !rm.closed) celebrate(rm);
      }
      if (!closed && rm.override) { rm.override = null; rm.svg.classList.remove('celebrate'); renderCaption(rm); }   // a stale celebration should not outlive the data
      rm.closed = closed;
    } else {
      const m = view.m, v = valueOf(m), st = statOf(m);
      if (intro) replayAll();
      else view.n.set(v == null ? null : Math.round(v), { animate: true });
      view.sub.textContent = m.showUpdated && st && st.latest ? 'updated ' + ago(st.latest.t) : '';
    }
    reportSize();
  }

  // ------------------------------------------------------------ loading
  let busy = false, again = false;
  async function fetchData(force) {
    if (busy) { if (force) again = true; return; }   // a slow reply must not be overtaken by a newer one
    busy = true;
    try {
      const r = await fetch(`/o/${token}/data${demoForce ? '?demo=1' : ''}`, { cache: 'no-store', signal: AbortSignal.timeout(10000) });   // a hung request must not stall every later poll
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const before = data, text = JSON.stringify((data = await r.json()).config);
      if (text !== cfgText && !(PREVIEW && cfg)) { cfg = data.config; cfgText = text; build(); }   // changed on the settings page; the preview gets its changes directly
      update();
      if (!PREVIEW && before && data.replay > (before.replay || 0)) replayAll();   // the Replay Animations button; the preview is told directly
    } catch (e) { console.error(e); update(); }   // keep "updated x min ago" counting while the server can't be reached
    busy = false;
    if (again) { again = false; fetchData(); }   // a refetch asked for mid-flight
  }
  function reportSize() {
    if (!PREVIEW) return;
    requestAnimationFrame(() => { const r = document.body.getBoundingClientRect(); parent.postMessage({ t: 'size', w: Math.ceil(r.width), h: Math.ceil(r.height) }, '*'); });
  }

  window.addEventListener('obsSourceActiveChanged', e => { if (e.detail && e.detail.active) replay(); });
  document.addEventListener('visibilitychange', () => { if (!document.hidden) replay(); });
  if (PREVIEW) window.addEventListener('message', e => {
    if (e.origin !== location.origin) return;
    const m = e.data || {};
    if (m.t === 'config') { cfg = m.cfg; build(); update(); }
    else if (m.t === 'replay') replayAll();
    else if (m.t === 'demo') { demoForce = !!m.on; fetchData(true); }
  });

  setInterval(fetchData, REFRESH_MS);
  fetchData();
})();
