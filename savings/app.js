// DFRNT Savings Calculator — task-based back-office workload model.
(function () {
  'use strict';

  const ROLES = {
    cs:       { label: 'Customer service' },
    despatch: { label: 'Despatch' },
    accounts: { label: 'Accounts' },
    recruit:  { label: 'Recruitment & compliance' },
  };

  // basis: 'job' = minutes per job; 'courier' = minutes per courier per month;
  // 'hire' = hours per new courier; 'fixed' = hours per month.
  const TASKS = [
    { id: 'phoneOrders', role: 'cs',     basis: 'job', channel: 'phone', label: 'Phone orders (call taken and keyed in)', how: 'Una voice agent takes and books the order', today: 3.0, dfrnt: 0.3 },
    { id: 'emailOrders', role: 'cs',     basis: 'job', channel: 'email', label: 'Email orders (read and keyed in)', how: 'CSP reads and books email orders automatically', today: 2.5, dfrnt: 0.2 },
    { id: 'tracking',  role: 'cs',       basis: 'job',     label: '"Where\'s my delivery?" calls',      how: 'Recipient ETA notifications, tracking links, Una voice agent', today: 1.5, dfrnt: 0.3 },
    { id: 'pod',       role: 'cs',       basis: 'job',     label: 'Proof-of-delivery requests',          how: 'ePOD auto-sent, customer portal', today: 0.5, dfrnt: 0.05 },
    { id: 'despatch',  role: 'despatch', basis: 'job',     label: 'Despatch & allocation',               how: 'Auto-dispatch, routing', today: 2.0, dfrnt: 0.6 },
    { id: 'invoicing', role: 'accounts', basis: 'job',     label: 'Rating & invoicing',                  how: 'Auto-rating, integrated invoicing', today: 1.0, dfrnt: 0.1 },
    { id: 'debtors',   role: 'accounts', basis: 'job',     label: 'Debtor queries & credit control',     how: 'Statements, payment gateways', today: 0.5, dfrnt: 0.2 },
    { id: 'pay',       role: 'accounts', basis: 'courier', label: 'Courier pay & reconciliation',        how: 'Auto pay calculation, BCTI', today: 60, dfrnt: 10 },
    { id: 'recon',     role: 'accounts', basis: 'fixed',   label: 'TMS ↔ accounts month-end reconciliation', how: 'One integrated ledger', today: 16, dfrnt: 2 },
    { id: 'tax',       role: 'accounts', basis: 'fixed',   label: 'GST/BCTI, contractor tax, audit prep', how: 'Accounts-integrated compliance', today: 12, dfrnt: 3 },
    { id: 'compliance',role: 'recruit',  basis: 'courier', label: 'Compliance tracking (licence, rego, insurance)', how: 'Expiry tracking & alerts', today: 30, dfrnt: 5 },
    { id: 'onboard',   role: 'recruit',  basis: 'hire',    label: 'Recruitment & onboarding per new courier', how: 'Applicant pipeline, quiz, e-sign agreements', today: 8, dfrnt: 2 },
  ];

  const BASIS = {
    job:     { group: 'Per job (orders: per phone or email job)', unit: 'min / job' },
    courier: { group: 'Per courier', unit: 'min / courier / month' },
    hire:    { group: 'Per new courier', unit: 'hours / hire' },
    fixed:   { group: 'Accounts integration & compliance', unit: 'hours / month' },
  };

  const CURRENCY = { NZD: 'NZ$', AUD: 'A$', USD: 'US$' };

  function defaults() {
    const s = {
      jobs: 8000, couriers: 40, onlinePct: 30, phonePct: 40, turnoverPct: 40, currency: 'USD',
      cs:       { hc: 3, wage: 58000 },
      despatch: { hc: 3, wage: 65000 },
      accounts: { hc: 2, wage: 65000 },
      recruit:  { hc: 1, wage: 60000 },
      hoursPerFte: 140, onCostPct: 15, untouchedPct: 30,
      tasks: {},
    };
    TASKS.forEach(t => { s.tasks[t.id] = { today: t.today, dfrnt: t.dfrnt }; });
    return s;
  }

  let state = defaults();

  // ---------- state <-> URL ----------
  function loadFromHash() {
    if (!location.hash || location.hash.length < 2) return;
    try {
      const parsed = JSON.parse(decodeURIComponent(escape(atob(location.hash.slice(1)))));
      state = deepMerge(defaults(), parsed);
    } catch (e) { /* ignore bad link */ }
  }
  function deepMerge(base, over) {
    for (const k in over) {
      if (over[k] && typeof over[k] === 'object' && !Array.isArray(over[k]) && base[k] && typeof base[k] === 'object') {
        deepMerge(base[k], over[k]);
      } else if (k in base) {
        base[k] = over[k];
      }
    }
    return base;
  }
  function shareUrl() {
    const enc = btoa(unescape(encodeURIComponent(JSON.stringify(state))));
    return location.origin + location.pathname + '#' + enc;
  }

  const get = (path) => path.split('.').reduce((o, k) => o[k], state);
  const set = (path, v) => {
    const ks = path.split('.'); const last = ks.pop();
    ks.reduce((o, k) => o[k], state)[last] = v;
  };
  const num = (v) => { const n = parseFloat(v); return isFinite(n) && n >= 0 ? n : 0; };

  // ---------- model ----------
  function compute(s) {
    const jobs = num(s.jobs), couriers = num(s.couriers);
    // Booking channel mix; email is the remainder. Scale down if online + phone exceed 100%.
    let online = num(s.onlinePct) / 100, phone = num(s.phonePct) / 100;
    if (online + phone > 1) { const k = online + phone; online /= k; phone /= k; }
    const share = { phone, email: Math.max(0, 1 - online - phone) };
    const hiresPerMonth = couriers * num(s.turnoverPct) / 100 / 12;
    const untouched = Math.min(num(s.untouchedPct), 100) / 100;
    const onCost = 1 + num(s.onCostPct) / 100;

    // Recruitment work folds into despatch when there's no dedicated role.
    const roleFor = (r) => (r === 'recruit' && num(s.recruit.hc) === 0 ? 'despatch' : r);

    const mins = {}; const taskRows = [];
    Object.keys(ROLES).forEach(r => { mins[r] = { today: 0, dfrnt: 0 }; });

    TASKS.forEach(t => {
      const a = s.tasks[t.id];
      const todayRate = num(a.today), dfrntRate = num(a.dfrnt);
      let qty, mult = 1;
      if (t.basis === 'job') qty = jobs * (t.channel ? share[t.channel] : 1);
      else if (t.basis === 'courier') qty = couriers;
      else if (t.basis === 'hire') { qty = hiresPerMonth; mult = 60; }
      else { qty = 1; mult = 60; }
      const today = todayRate * qty * mult, dfrnt = dfrntRate * qty * mult;
      const r = roleFor(t.role);
      mins[r].today += today; mins[r].dfrnt += dfrnt;
      taskRows.push({ t, savedHours: (today - dfrnt) / 60 });
    });

    const roles = Object.keys(ROLES).map(r => {
      const hc = num(s[r].hc), wage = num(s[r].wage);
      const m = mins[r];
      const ratio = m.today > 0 ? Math.min(m.dfrnt / m.today, 1) : 1;
      const modelled = hc * (untouched + (1 - untouched) * ratio);
      // Round the DFRNT requirement up to the nearest half person (half roles can be combined), never above today's headcount.
      const after = Math.min(Math.ceil(modelled * 2 - 1e-9) / 2, hc);
      const saved = hc - after;
      // Time freed that doesn't add up to a whole person.
      const spareHours = Math.max(0, after - modelled) * num(s.hoursPerFte);
      return { key: r, label: ROLES[r].label, hc, modelled, after, saved, spareHours, dollars: saved * wage * onCost, folded: r === 'despatch' && num(s.recruit.hc) === 0 };
    });

    const hcTotal = roles.reduce((a, r) => a + r.hc, 0);
    const savedTotal = roles.reduce((a, r) => a + r.saved, 0);
    const dollars = roles.reduce((a, r) => a + r.dollars, 0);
    const afterTotal = hcTotal - savedTotal;
    const spareHours = roles.reduce((a, r) => a + r.spareHours, 0);
    taskRows.sort((a, b) => b.savedHours - a.savedHours);
    return { roles, hcTotal, savedTotal, afterTotal, dollars, spareHours, taskRows, jobs, emailPct: share.email * 100 };
  }

  // ---------- render ----------
  const $ = (id) => document.getElementById(id);
  const fmtMoney = (v) => {
    const sym = CURRENCY[state.currency] || '$';
    if (v >= 1e6) return sym + (v / 1e6).toFixed(2) + 'm';
    return sym + Math.round(v / 1000).toLocaleString() + 'k';
  };
  const fmtFte = (v) => { const r = Math.round(v * 10) / 10; return Number.isInteger(r) ? String(r) : r.toFixed(1); };

  function buildTaskTables() {
    const host = $('taskTables');
    let html = '';
    Object.keys(BASIS).forEach(b => {
      const rows = TASKS.filter(t => t.basis === b);
      html += `<div class="ttable"><div class="tt-head"><span>${BASIS[b].group}</span><span>${BASIS[b].unit}</span></div>
        <div class="tt-cols"><span></span><span>Today</span><span>DFRNT</span></div>`;
      rows.forEach(t => {
        html += `<div class="tt-row">
          <span class="tt-label">${t.label}<small>${t.how}</small></span>
          <input type="number" min="0" step="any" data-key="tasks.${t.id}.today" aria-label="${t.label} today">
          <input type="number" min="0" step="any" data-key="tasks.${t.id}.dfrnt" aria-label="${t.label} on DFRNT">
        </div>`;
      });
      html += '</div>';
    });
    host.innerHTML = html;
  }

  function syncInputs() {
    document.querySelectorAll('[data-key]').forEach(el => { el.value = get(el.dataset.key); });
  }

  function render() {
    const r = compute(state);
    $('rSaving').textContent = fmtMoney(r.dollars);
    const spare = Math.round(r.spareHours);
    $('rSavingSub').textContent = (r.dollars > 0
      ? `${fmtMoney(r.dollars / 12)} a month in wages and on-costs`
      : 'No whole roles freed at this size')
      + (spare >= 10 ? `, plus ${spare.toLocaleString()} hours a month freed across the team` : '');
    $('emailPct').value = Math.round(r.emailPct);
    $('rFte').textContent = fmtFte(r.savedTotal);
    $('rPct').textContent = r.hcTotal > 0 ? Math.round(r.savedTotal / r.hcTotal * 100) + '%' : '–';
    $('rPer1k').textContent = r.jobs > 0
      ? `${(r.hcTotal / r.jobs * 1000).toFixed(2)} → ${(r.afterTotal / r.jobs * 1000).toFixed(2)}`
      : '–';

    const max = Math.max(...r.roles.map(x => x.hc), 0.0001);
    $('roleBars').innerHTML = r.roles.map(x => `
      <div class="rb">
        <div class="rb-top"><span class="rb-l">${x.label}${x.folded ? ' <small>(incl. recruitment &amp; compliance)</small>' : ''}</span>
          <span class="rb-v" title="Modelled need: ${fmtFte(x.modelled)} FTE, rounded up">${fmtFte(x.hc)} → <b>${fmtFte(x.after)}</b> people<span class="rb-d">${x.dollars > 0 ? fmtMoney(x.dollars) : ''}</span></span></div>
        ${x.spareHours >= 5 ? `<div class="rb-spare">+ ${Math.round(x.spareHours).toLocaleString()} h/month freed for other work</div>` : ''}
        <div class="rb-track"><i class="today" style="width:${x.hc / max * 100}%"></i></div>
        <div class="rb-track"><i class="dfrnt" style="width:${x.after / max * 100}%"></i></div>
      </div>`).join('');
    const halves = r.roles.filter(x => x.after % 1 !== 0 && x.after > 0);
    const list = halves.map(x => `${x.label.toLowerCase()} ${fmtFte(x.after)}`).join(', ');
    $('combine').textContent = halves.length >= 2
      ? `Half roles (${list}) can be combined into shared positions.`
      : halves.length === 1 ? `The half role (${list}) can be part-time or combined with another role.` : '';

    const top = r.taskRows.filter(x => x.savedHours > 0.5).slice(0, 5);
    $('drivers').innerHTML = top.length ? top.map(x => `
      <li><span class="d-l">${x.t.label}<small>${x.t.how}</small></span><span class="d-v">${Math.round(x.savedHours).toLocaleString()} h/mo</span></li>`).join('')
      : '<li class="empty">Enter your volumes to see where the time goes.</li>';
  }

  // ---------- events ----------
  function onInput(e) {
    const el = e.target; if (!el.dataset || !el.dataset.key) return;
    set(el.dataset.key, el.tagName === 'SELECT' ? el.value : num(el.value));
    render();
    history.replaceState(null, '', '#' + btoa(unescape(encodeURIComponent(JSON.stringify(state)))));
  }

  function toast(msg) {
    const t = $('toast'); t.textContent = msg; t.classList.add('on');
    clearTimeout(toast._t); toast._t = setTimeout(() => t.classList.remove('on'), 2200);
  }

  document.addEventListener('DOMContentLoaded', () => {
    loadFromHash();
    buildTaskTables();
    syncInputs();
    render();
    document.body.addEventListener('input', onInput);
    document.body.addEventListener('change', onInput);
    $('resetBtn').addEventListener('click', () => {
      state = defaults(); syncInputs(); render(); history.replaceState(null, '', location.pathname);
    });
    $('shareBtn').addEventListener('click', async () => {
      const url = shareUrl();
      try { await navigator.clipboard.writeText(url); toast('Link copied'); }
      catch (e) { window.prompt('Copy this link', url); }
    });
  });
})();
