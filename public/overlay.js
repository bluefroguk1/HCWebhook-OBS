/* Overlay renderer. Used by OBS (/o/<token>) and by the live preview in the web page. */
(() => {
  'use strict';
  const NS = 'http://www.w3.org/2000/svg';
  const q = new URLSearchParams(location.search);
  const PREVIEW = q.get('preview') === '1';
  const token = location.pathname.split('/')[2];
  const root = document.getElementById('root');
  let cfg = null, data = null, timer = null, demoForce = q.get('demo') === '1';
  let rings = [], metrics = [], lastPlay = 0;

  const $ = (t, c, p) => { const e = document.createElement(t); if (c) e.className = c; if (p) p.appendChild(e); return e; };
  const S = (t, a, p) => { const e = document.createElementNS(NS, t); for (const k in a) e.setAttribute(k, a[k]); if (p) p.appendChild(e); return e; };
  const rgba = (hex, a) => { const n = parseInt((hex || '#000000').slice(1), 16); return `rgba(${n >> 16 & 255},${n >> 8 & 255},${n & 255},${a})`; };
  const FONTS = {
    system: '"Segoe UI",system-ui,sans-serif',
    rounded: '"SF Pro Rounded","Nunito","Segoe UI",system-ui,sans-serif',
    mono: 'ui-monospace,Consolas,monospace',
    condensed: '"Arial Narrow","Roboto Condensed",sans-serif',
  };
  const B = () => cfg.behavior || {};
  const hasFlow = () => !!(window.customElements && customElements.get('number-flow'));

  // ------------------------------------------------------------ animated numbers (NumberFlow)
  // num(parent, opts) -> { el, set(value, {animate}) }.  Falls back to plain text if NumberFlow didn't load.
  function num(parent, { decimals = 0, thousands = true, prefix = '', suffix = '', cls = 'num' } = {}) {
    const wrap = $('span', cls, parent), dash = $('span', 'dash', wrap); dash.textContent = '--';
    let flow = null, current = null, padT = null;
    const baseFmt = { minimumFractionDigits: decimals, maximumFractionDigits: decimals, useGrouping: !!thousands };
    if (hasFlow()) {
      flow = document.createElement('number-flow'); flow.style.display = 'none'; wrap.appendChild(flow);
      flow.format = baseFmt;
      const ms = B().numberMs || 900;
      flow.transformTiming = { duration: ms, easing: 'cubic-bezier(.2,.8,.2,1)' };
      flow.spinTiming = { duration: ms, easing: 'cubic-bezier(.2,.8,.2,1)' };
      flow.opacityTiming = { duration: Math.min(ms, 450), easing: 'ease-out' };
      if (B().numberContinuous && window.NumberFlowContinuous) flow.plugins = [window.NumberFlowContinuous];
    }
    const fmt = v => v.toLocaleString(undefined, { minimumFractionDigits: decimals, maximumFractionDigits: decimals, useGrouping: !!thousands });
    return {
      el: wrap, get value() { return current; },
      setAffixes(p, s) { prefix = p; suffix = s; if (flow) { flow.numberPrefix = p; flow.numberSuffix = s; } },
      set(v, { animate = true, from = null } = {}) {
        if (v == null || Number.isNaN(v)) { current = null; dash.style.display = ''; if (flow) flow.style.display = 'none'; return; }
        dash.style.display = 'none';
        if (!flow) { dash.style.display = ''; dash.textContent = prefix + fmt(v) + suffix; current = v; return; }
        flow.style.display = '';
        flow.numberPrefix = prefix; flow.numberSuffix = suffix;
        const on = animate && B().numberFlow !== false;
        flow.animated = on;
        if (from != null && on) {
          // Zero-pad the start value (0,000 -> 4,800) so digits roll in place instead of the number growing.
          const digits = String(Math.trunc(Math.abs(v))).length;
          flow.format = { ...baseFmt, minimumIntegerDigits: digits };
          flow.update(from);
          requestAnimationFrame(() => requestAnimationFrame(() => flow.update(v)));
          clearTimeout(padT); padT = setTimeout(() => { flow.format = baseFmt; }, (B().numberMs || 900) + 500);
        } else flow.update(v);
        current = v;
      },
    };
  }

  // ------------------------------------------------------------ values
  const statOf = r => data && data.metrics && data.metrics[r.key];
  function valueOf(r) {
    const st = statOf(r);
    return !st || st.error || st[r.agg] == null ? null : st[r.agg];
  }
  const ago = t => { const m = Math.round((Date.now() - new Date(t)) / 60000); return m < 1 ? 'just now' : m < 60 ? m + ' min ago' : Math.round(m / 60) + ' h ago'; };

  // ------------------------------------------------------------ build
  function applyStyle() {
    const st = cfg.style;
    document.body.style.padding = (st.margin ?? 30) + 'px';
    const bg = rgba(st.bg, st.bgOpacity);
    root.style.cssText = `background:${bg};border-radius:${st.radius}px;padding:${st.padding}px;` +
      `color:${st.text};font-family:${FONTS[st.font] || FONTS.rounded};zoom:${st.scale || 1}`;
  }

  function build() {
    clearTimers();
    root.innerHTML = ''; rings = []; metrics = [];
    applyStyle();
    for (const m of cfg.modules) {
      const built = m.type === 'rings' ? buildRings(m) : buildMetric(m);
      root.appendChild(built.box); (m.type === 'rings' ? rings : metrics).push(built);
    }
    reportSize();
  }

  // Lap 2 is the darker overlap drawn over lap 1 once a goal is passed.
  const lapPair = mk => { const lap1 = mk(), lap2 = mk(); lap2.style.filter = 'brightness(.7) drop-shadow(0 0 2px rgba(0,0,0,.55))'; lap2.style.opacity = 0; return [lap1, lap2]; };

  function buildRings(m) {
    const box = $('div', 'ringcol'), sz = m.size || 170, T = m.thickness || 15;
    const svg = S('svg', { viewBox: `0 0 ${sz} ${sz}`, width: sz, height: sz }, box);
    const items = m.rings.map((r, i) => {
      const rad = sz / 2 - T / 2 - 2 - i * (T + 3); if (rad <= T / 2) return null;
      const C = 2 * Math.PI * rad, base = { cx: sz / 2, cy: sz / 2, r: rad, transform: `rotate(-90 ${sz / 2} ${sz / 2})`, 'stroke-width': T };
      S('circle', { ...base, class: 'track', stroke: r.color, 'stroke-opacity': .25 }, svg);
      const mk = () => S('circle', { ...base, class: 'arc', stroke: r.color, 'stroke-dasharray': C, 'stroke-dashoffset': C }, svg);
      const [lap1, lap2] = lapPair(mk);
      return { cfg: r, C, lap1, lap2, frac: 0, val: null };
    }).filter(Boolean);
    const rm = { m, box, svg, items, sz, cap: null, played: false, idx: 0, override: null, closed: false, cycleT: null, celebT: null, introT: null, celebrateT: null };
    if (m.caption && m.caption.enabled !== false) {
      rm.cap = $('div', 'caption', box);
      rm.capLabel = $('span', '', rm.cap);
      rm.capNum = num(rm.cap, { cls: 'capnum' });
      rm.capNum.el.style.fontWeight = '700';
      rm.capText = $('span', '', rm.cap); // shown for the celebration message
      rm.capText.style.display = 'none';
      rm.cycleT = setInterval(() => nextCaption(rm), Math.max(1, m.caption.cycleSec || 4) * 1000);
    }
    items.forEach(it => setRing(it, 0, true));
    return rm;
  }

  // Lap 2 (the darker overlap) is always in the DOM, so its offset animates like lap 1 and sweeps over the
  // first lap once that has closed. d1/d2 are transition delays in seconds.
  function setRing(it, f, instant, d1 = 0, d2) {
    const sp = Math.max(0.2, B().introSpeed || 1), dur = 1.4 / sp;
    f = Math.max(0, f);
    if (d2 === undefined) d2 = it.frac < 1 && f > 1 ? 0.9 / sp : 0;   // crossing 100% live: wait for lap 1 to close
    for (const [a, d] of [[it.lap1, d1], [it.lap2, d2]]) {
      a.style.transition = instant ? 'none' : `stroke-dashoffset ${dur}s cubic-bezier(.2,.8,.2,1) ${d}s`;
    }
    it.frac = f;
    it.lap1.style.strokeDashoffset = it.C * (1 - Math.min(f, 1));
    it.lap2.style.strokeDashoffset = it.C * (1 - (f > 1 ? Math.min(f - 1, 1) : 0));
    it.lap2.style.opacity = f > 1 ? 1 : 0;   // opacity flips instantly (no transition) so nothing pops in half-drawn
  }

  function buildMetric(m) {
    const box = $('div', 'metric ' + (m.size || 'md'));
    if (m.showLabel !== false && m.label) { const l = $('div', 'label', box); l.textContent = m.label; }
    const row = $('div', 'row', box);
    const n = num(row, { thousands: m.thousands !== false });
    n.el.style.color = m.color || '';
    const sub = $('div', 'sub', box);
    return { m, box, n, sub, played: false };
  }

  // ------------------------------------------------------------ captions
  const capKeys = rm => rm.items.filter(i => i.val != null);
  function renderCaption(rm, animate = false) {
    if (!rm.cap) return;
    if (rm.override) {
      rm.capLabel.textContent = ''; rm.capNum.el.style.display = 'none'; rm.capText.style.display = '';
      rm.capText.textContent = rm.override; rm.cap.style.color = '#fff'; return;
    }
    rm.capText.style.display = 'none'; rm.capNum.el.style.display = '';
    const list = capKeys(rm);
    if (!list.length) { rm.capLabel.textContent = ''; rm.capNum.set(null); return; }
    const it = list[rm.idx % list.length], r = it.cfg;
    rm.capLabel.textContent = r.label || r.key;
    rm.cap.style.color = r.color;
    rm.capNum.setAffixes('', '/' + r.goal + (r.unit ? ' ' + r.unit : ''));
    rm.capNum.set(Math.round(it.val), { animate });
  }
  function nextCaption(rm) {
    if (rm.override || !rm.cap) return;
    rm.cap.classList.add('out');
    setTimeout(() => { rm.idx++; renderCaption(rm, false); rm.cap.classList.remove('out'); }, 300);
  }

  // ------------------------------------------------------------ celebration
  const allClosed = rm => B().celebrate !== false && rm.items.length > 0 && rm.items.every(i => i.val != null && i.frac >= 1);
  function celebrate(rm) {
    rm.svg.classList.remove('celebrate'); void rm.svg.getBoundingClientRect(); rm.svg.classList.add('celebrate');
    rm.override = B().celebrateText || 'Rings closed!'; renderCaption(rm);
    clearTimeout(rm.celebT);
    rm.celebT = setTimeout(() => { rm.override = null; rm.svg.classList.remove('celebrate'); renderCaption(rm); }, 3200);  }

  // ------------------------------------------------------------ animation entry points
  function playIntro(rm) {
    lastPlay = Date.now();
    const sweep = B().introSweep !== false;
    const sp = Math.max(0.2, B().introSpeed || 1);
    rm.items.forEach(i => setRing(i, 0, true));
    void rm.svg.getBoundingClientRect();
    rm.items.forEach((i, k) => setRing(i, i.val == null ? 0 : i.val / (i.cfg.goal || 1), !sweep, k * 0.25 / sp, (k * 0.25 + 0.9) / sp));
    rm.override = null; rm.svg.classList.remove('celebrate'); rm.idx = 0;
    renderCaption(rm, false);
    clearTimeout(rm.celebrateT);
    if (allClosed(rm)) rm.celebrateT = setTimeout(() => celebrate(rm), sweep ? 3000 / Math.max(0.2, B().introSpeed || 1) : 200);
  }
  function playMetricIntro(mm) {
    const v = valueOf(mm.m);
    mm.n.set(v == null ? null : Math.round(v), { animate: mm.m.countUp !== false, from: mm.m.countUp !== false ? 0 : null });
  }
  const replayAll = () => { rings.forEach(playIntro); metrics.forEach(playMetricIntro); };
  const replay = () => { if (Date.now() - lastPlay > 800) replayAll(); };

  // ------------------------------------------------------------ data -> DOM
  function update() {
    if (!cfg || !data) return;
    for (const rm of rings) {
      for (const it of rm.items) { it.val = valueOf(it.cfg); const st = statOf(it.cfg); if (st && st.goal) it.cfg.goal = st.goal; }   // the goal set on the Watch, when it is sent
      const closed = allClosed(rm);
      if (!rm.played) { rm.played = true; playIntro(rm); }
      else {
        rm.items.forEach(it => setRing(it, it.val == null ? 0 : it.val / (it.cfg.goal || 1), false));
        renderCaption(rm, true);
        if (closed && !rm.closed) celebrate(rm);
      }
      if (!closed && rm.override) { rm.override = null; rm.svg.classList.remove('celebrate'); renderCaption(rm); }   // a stale celebration should not outlive the data
      rm.closed = closed;
    }
    for (const mm of metrics) {
      const m = mm.m, v = valueOf(m), st = statOf(m);
      if (!mm.played) { mm.played = true; playMetricIntro(mm); }
      else mm.n.set(v == null ? null : Math.round(v), { animate: true });
      mm.sub.textContent = m.showUpdated !== false && st && st.latest ? 'updated ' + ago(st.latest.t) : '';
    }
    reportSize();
  }
  // ------------------------------------------------------------ loading
  function clearTimers() { clearInterval(timer); rings.forEach(r => { clearInterval(r.cycleT); clearTimeout(r.celebT); clearTimeout(r.introT); clearTimeout(r.celebrateT); }); }
  let busy = false, again = false;
  async function fetchData(force) {
    if (busy) { if (force) again = true; return; }   // a slow reply must not be overtaken by a newer one
    busy = true;
    try {
      const r = await fetch(`/o/${token}/data${demoForce ? '?demo=1' : ''}`, { cache: 'no-store', signal: AbortSignal.timeout(10000) });   // a hung request must not stall every later poll
      const before = data;
      data = await r.json();
      if (PREVIEW) parent.postMessage({ t: 'status', ok: data.ok }, '*');
      update();
      if (!PREVIEW && before && data.replay > (before.replay || 0)) replayAll();   // the Replay Animations button; the preview is told directly
    } catch (e) { console.error(e); }
    busy = false;
    if (again) { again = false; fetchData(); }   // a refetch asked for mid-flight
  }
  function start() {
    build(); clearInterval(timer);
    timer = setInterval(fetchData, Math.max(2, B().refreshSec || 15) * 1000);
    fetchData();
  }
  function reportSize() {
    if (!PREVIEW) return;
    requestAnimationFrame(() => { const r = document.body.getBoundingClientRect(); parent.postMessage({ t: 'size', w: Math.ceil(r.width), h: Math.ceil(r.height) }, '*'); });
  }

  window.addEventListener('obsSourceActiveChanged', e => { if (e.detail && e.detail.active) replay(); });
  document.addEventListener('visibilitychange', () => { if (!document.hidden) replay(); });
  if (PREVIEW) window.addEventListener('message', e => {
    const m = e.data || {};
    if (m.t === 'config') { cfg = m.cfg; start(); }
    else if (m.t === 'refetch') fetchData(true);
    else if (m.t === 'replay') replayAll();
    else if (m.t === 'celebrate') rings.forEach(celebrate);
    else if (m.t === 'demo') { demoForce = !!m.on; fetchData(true); }
  });

  fetch(`/o/${token}/config`, { cache: 'no-store' }).then(r => r.json()).then(c => { cfg = c; start(); }).catch(console.error);
})();
