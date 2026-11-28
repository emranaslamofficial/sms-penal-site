import { api, h, icon, hydrateIcons, money, setCurrency, setDisplayCurrency, displayCode, toast, dateTime, countdown, copy, busy, badge, logout, modal, initThemeToggles, codeChime, soundOn, setSound } from '/common.js';
import { serviceIcon, flag, goldBadge, POPULAR, ICON_CODES } from '/icons.js';

const $ = id => document.getElementById(id);
const $$ = sel => [...document.querySelectorAll(sel)];
hydrateIcons();
initThemeToggles();

let me = null;
let settings = null;
let stats = null;
let services = [];
let selected = null;      // { code, name }
let rank = 'all';
let offers = [];
let openPartners = null;  // country id whose partner list is expanded
let active = [];
let activeLoaded = false; // don't toast codes that arrived before the page was opened
let orders = [];
let chosenCurrency = (() => { try { return localStorage.getItem('currency'); } catch { return null; } })();
let server = (() => { try { return localStorage.getItem('server'); } catch { return null; } })();

const shortName = n => n.split(/[,(]/)[0].trim();

function emptyState(ic, title, text) {
  return h('div', { class: 'empty' }, h('div', { class: 'art' }, icon(ic, 28, 1.8)), h('b', {}, title), text);
}

/** Table that turns into stacked cards on phones (each cell shows its column name). */
function table(headers, rows, empty) {
  if (!rows.length) return empty;
  for (const tr of rows) [...tr.children].forEach((td, i) => { td.dataset.label = headers[i] || ''; });
  return h('table', { class: 'resp' }, h('thead', {}, h('tr', {}, headers.map(x => h('th', {}, x)))), h('tbody', {}, rows));
}

// ======================================================================= router
const PAGES = {
  dashboard: { title: 'Dashboard', sub: 'Overview of your account', load: () => Promise.all([loadStats(), loadOrders()]) },
  buy: { title: 'Buy Number', sub: 'Pick a service and a country', load: async () => { if (!services.length) await loadServices(); } },
  email: { title: 'Buy Email', sub: 'Gmail, Outlook & iCloud addresses for verification codes', load: () => loadEmailServices() },
  rent: { title: 'Rent Number', sub: 'Keep one number for days and receive every SMS', load: () => loadRent() },
  numbers: { title: 'My Numbers', sub: 'Active numbers and order history', load: () => loadOrders() },
  wallet: { title: 'Wallet', sub: 'Balance, deposits and transactions', load: () => Promise.all([loadStats(), loadDeposits(), loadTransactions()]) },
  profile: { title: 'Profile', sub: 'Your account details', load: () => loadStats() },
  help: { title: 'Help & Support', sub: 'Answers and contact', load: async () => renderHelp() },
};

function route() {
  const name = PAGES[location.hash.slice(1)] ? location.hash.slice(1) : 'dashboard';
  const p = PAGES[name];
  $$('[data-page]').forEach(s => s.classList.toggle('hidden', s.dataset.page !== name));
  $$('[data-nav]').forEach(a => a.classList.toggle('active', a.dataset.nav === name));
  document.querySelector('.page-head').classList.toggle('hidden', name === 'dashboard');
  $('page-title').textContent = p.title;
  $('page-sub').textContent = p.sub;
  document.title = `${p.title} – ${settings?.siteName || 'SMS Panel'}`;
  $('user-menu').classList.add('hidden');
  window.scrollTo({ top: 0 });
  p.load().catch(e => toast(e.message, 'error'));
}

// ======================================================================= account
async function loadMe() {
  const d = await api('/me');
  me = d.user;
  settings = d.settings;
  setCurrency(settings.currency);
  setDisplayCurrency((settings.currencies || []).find(c => c.code === chosenCurrency));
  renderCurrencyMenu();
  const bal = money(me.balance);
  ['balance', 'hero-balance', 'w-balance', 'offer-balance'].forEach(id => { if ($(id)) $(id).textContent = bal; });
  const first = (me.name || me.email.split('@')[0]).split(' ')[0];
  const initial = (me.name || me.email).slice(0, 1).toUpperCase();
  ['avatar', 'p-avatar'].forEach(id => { $(id).textContent = initial; });
  $('side-name').textContent = me.name || first;
  $('side-email').textContent = me.email;
  const hr = new Date().getHours();
  $('greet').textContent = hr < 12 ? 'Good morning' : hr < 18 ? 'Good afternoon' : 'Good evening';
  $('hello').textContent = `Hello, ${first}!`;
  $('p-name').textContent = me.name || first;
  $('p-email').textContent = me.email;
  if (document.activeElement !== $('p-name-input')) $('p-name-input').value = me.name || '';
  $$('.site-name').forEach(e => { e.textContent = settings.siteName; });
  $('mock-notice').classList.toggle('hidden', !settings.mock);
  $$('.rent-nav').forEach(e => e.classList.toggle('hidden', !settings.rent));
  $$('.mtabs .no-rent').forEach(e => e.classList.toggle('hidden', !!settings.rent));
  $('admin-link').classList.toggle('hidden', me.role !== 'admin');
  const ann = $('announcement');
  ann.classList.toggle('hidden', !settings.announcement);
  ann.replaceChildren(icon('sparkle', 16), settings.announcement);
}

function level(n) {
  if (n >= 50) return { name: 'VIP member', cls: 'tone-gold', ic: 'star' };
  if (n >= 10) return { name: 'Pro member', cls: 'tone-violet', ic: 'zap' };
  return { name: 'Starter', cls: 'tone-sky', ic: 'sparkle' };
}

async function loadStats() {
  stats = await api('/stats');
  const s = stats;
  const card = (label, value, ic, tone, foot, feature) =>
    h('div', { class: `card stat ${feature ? 'feature' : ''}` },
      h('div', { class: 'top' }, h('span', { class: `chip ${tone}` }, icon(ic, 20)), h('div', { class: 'label' }, label)),
      h('div', { class: 'value' }, value),
      h('div', { class: 'foot' }, foot));
  $('stat-cards').replaceChildren(
    card('Balance', money(me.balance), 'wallet', '', 'Ready to spend', true),
    card('Total spent', money(s.spent), 'coin', 'tone-pink', `${money(s.refunded)} refunded`),
    card('Success rate', s.successRate == null ? '—' : `${s.successRate}%`, 'percent', 'tone-green', s.successRate == null ? 'No finished orders yet' : 'Orders with a code'),
    card('Numbers bought', String(s.orders), 'phone', 'tone-sky', `${s.success} codes received`));
  $('hero-sub').textContent = `${s.orders} numbers · ${s.success} codes received`;

  renderChart(s.daily);
  renderTop(s.topServices);
  renderMonthCompare(s);
  renderDonut(s.breakdown);
  renderTopCountries(s.topCountries);
  renderTopProviders(s.byProvider);
  renderActivity().catch(() => {});

  // wallet summary
  $('w-deposited').textContent = money(s.deposited);
  $('w-spent').textContent = money(s.spent);
  $('w-refunded').textContent = money(s.refunded);

  // profile
  const lv = level(s.orders);
  $('p-level').className = `level ${lv.cls}`;
  $('p-level').replaceChildren(icon(lv.ic, 13), lv.name);
  const since = new Date(me.createdAt).toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
  const kv = (k, v) => h('div', {}, h('div', { class: 'k' }, k), h('div', { class: 'v' }, v));
  $('p-kv').replaceChildren(kv('Member since', since), kv('Numbers bought', String(s.orders)), kv('Codes received', String(s.success)),
    kv('Success rate', s.successRate == null ? '—' : `${s.successRate}%`), kv('Balance', money(me.balance)));
}

function renderChart(daily) {
  const W = 640, H = 220, pad = { l: 8, r: 8, t: 22, b: 26 };
  const max = Math.max(1, ...daily.map(d => d.spent));
  const bw = (W - pad.l - pad.r) / daily.length;
  const ih = H - pad.t - pad.b;
  const total = daily.reduce((n, d) => n + d.spent, 0);
  if ($('chart-total')) $('chart-total').textContent = money(total);
  let svg = `<svg class="chart" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="Spending over the last 14 days">
    <defs><linearGradient id="barGrad" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#8b5cf6"/><stop offset="1" stop-color="#5b47f5"/></linearGradient></defs>`;
  for (let i = 0; i <= 3; i++) {
    const y = pad.t + (ih / 3) * i;
    svg += `<line class="gridline" x1="${pad.l}" x2="${W - pad.r}" y1="${y}" y2="${y}"/>`;
  }
  daily.forEach((d, i) => {
    const bh = d.spent ? Math.max(4, (d.spent / max) * ih) : 2;
    const x = pad.l + i * bw + bw * 0.22;
    const y = pad.t + ih - bh;
    const day = new Date(d.date);
    const label = day.toLocaleDateString(undefined, { day: 'numeric' });
    svg += `<rect class="bar" x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${(bw * 0.56).toFixed(1)}" height="${bh.toFixed(1)}" rx="6" ${d.spent ? '' : 'opacity=".25"'}>
      <title>${day.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' })}: ${money(d.spent)} · ${d.orders} orders</title></rect>`;
    svg += `<text x="${(x + bw * 0.28).toFixed(1)}" y="${H - 8}" text-anchor="middle">${label}</text>`;
  });
  svg += '</svg>';
  const t = document.createElement('template');
  t.innerHTML = svg; // built only from numbers and formatted dates
  $('chart').replaceChildren(t.content.firstChild);
}

function renderTop(list) {
  const box = $('top-services');
  if (!list.length) return box.replaceChildren(emptyState('trend', 'No data yet', 'Buy your first number to see stats.'));
  const max = Math.max(...list.map(x => x.n));
  box.replaceChildren(...list.map(x =>
    h('div', { class: 'topitem' }, serviceIcon(x.service, x.name),
      h('div', { class: 'grow' },
        h('div', { class: 'name' }, h('span', {}, x.name), h('span', { class: 'muted' }, `${x.n}`)),
        h('div', { class: 'meter' }, h('i', { style: `width:${Math.round((x.n / max) * 100)}%` }))))));
}

// ----------------------------------------------------------------------- dashboard extras
function renderMonthCompare(s) {
  const diff = s.lastMonth ? Math.round(((s.thisMonth - s.lastMonth) / s.lastMonth) * 100) : null;
  $('month-cmp').replaceChildren(
    h('div', { class: 'mc-v num' }, money(s.thisMonth)),
    h('div', { class: 'mc-l' }, 'This month',
      diff == null ? null : h('span', { class: `mc-d ${diff > 0 ? 'up' : 'down'}` }, `${diff > 0 ? '▲' : '▼'} ${Math.abs(diff)}%`)));
}

function renderDonut(b) {
  const parts = [
    ['Code received', b.received, '#6047ec'],
    ['Refunded (no SMS)', b.refunded, '#f59e0b'],
    ['Active now', b.active, '#0ea5e9'],
    ['Failed (refunded)', b.failed, '#e0384f'],
  ];
  const total = parts.reduce((n, p) => n + p[1], 0);
  const R = 52, C = 2 * Math.PI * R;
  let off = 0;
  const arcs = total ? parts.filter(p => p[1]).map(([, n, color]) => {
    const len = (n / total) * C;
    const a = `<circle r="${R}" cx="70" cy="70" fill="none" stroke="${color}" stroke-width="16" stroke-dasharray="${len.toFixed(2)} ${(C - len).toFixed(2)}" stroke-dashoffset="${(-off).toFixed(2)}" transform="rotate(-90 70 70)" stroke-linecap="butt"/>`;
    off += len;
    return a;
  }).join('') : '';
  const t = document.createElement('template');
  t.innerHTML = `<svg viewBox="0 0 140 140" class="donut" role="img" aria-label="Order results"><circle r="${R}" cx="70" cy="70" fill="none" stroke="#eef0f6" stroke-width="16"/>${arcs}</svg>`;
  const pct = total ? Math.round((b.received / Math.max(1, b.received + b.refunded + b.failed)) * 100) : 0;
  $('donut').replaceChildren(
    h('div', { class: 'donut-box' }, t.content.firstChild,
      h('div', { class: 'donut-c' }, h('b', { class: 'num' }, total ? `${pct}%` : '—'), h('small', {}, 'success'))),
    h('div', { class: 'legend' }, parts.map(([label, n, color]) =>
      h('div', { class: 'lg' }, h('i', { style: `background:${color}` }), h('span', {}, label), h('b', { class: 'num' }, String(n))))));
}

function meterList(box, rows, empty) {
  if (!rows.length) return box.replaceChildren(emptyState(empty[0], empty[1], empty[2]));
  const max = Math.max(...rows.map(r => r.n));
  box.replaceChildren(...rows.map(r =>
    h('div', { class: 'topitem' }, r.icon,
      h('div', { class: 'grow' },
        h('div', { class: 'name' }, h('span', {}, r.name), h('span', { class: 'muted' }, r.right ?? String(r.n))),
        h('div', { class: 'meter' }, h('i', { style: `width:${Math.round((r.n / max) * 100)}%;${r.color ? `background:${r.color}` : ''}` }))))));
}

const PROV_COLORS = ['#6047ec', '#0ea5e9', '#10b981', '#ec4899'];

function renderTopCountries(list) {
  meterList($('top-countries'), list.map(c => ({ icon: flag(c.iso, c.name), name: c.name, n: c.n })),
    ['globe', 'No data yet', 'Your countries will show here.']);
}

function renderTopProviders(list) {
  meterList($('top-providers'), list.map(p => {
    const x = (settings.servers || []).find(s => s.id === p.id) || { id: p.id, name: p.name };
    return { icon: provAvatar(x, 'sm'), name: p.name, n: p.orders, right: `${p.orders} · ${p.orders ? Math.round((p.success / p.orders) * 100) : 0}%`, color: PROV_COLORS[provIndex(p.id) % 4] };
  }), ['grid', 'No data yet', 'Buy from any provider to see stats.']);
}

async function renderActivity() {
  const list = (await api('/transactions')).slice(0, 6);
  const meta = { purchase: ['bag', 'tone-violet', 'Number bought'], refund: ['refresh', 'tone-gold', 'Refund'], deposit: ['plus', 'tone-green', 'Deposit'], adjust: ['wallet', 'tone-sky', 'Balance update'] };
  $('activity').replaceChildren(...(list.length ? list.map(t => {
    const [ic, tone, label] = meta[t.type] || ['receipt', '', t.type];
    return h('div', { class: 'tl' },
      h('span', { class: `tl-ic ${tone}` }, icon(ic, 16)),
      h('div', { class: 'grow' }, h('b', {}, label), h('small', {}, t.note || ''), h('small', { class: 'tl-t' }, dateTime(t.created_at))),
      h('span', { class: `num ${t.amount >= 0 ? 'pos' : 'neg'}` }, (t.amount >= 0 ? '+' : '') + money(t.amount)));
  }) : [emptyState('receipt', 'No activity yet', 'Deposits, purchases and refunds show here.')]));
}

/** Provider cards on the dashboard: pick one and jump straight to buying */
function renderProvStrip() {
  const list = settings.servers || [];
  $('prov-strip').classList.toggle('hidden', list.length < 2);
  $('prov-strip').replaceChildren(
    h('div', { class: 'ps-head' }, h('div', {}, h('h2', {}, 'Choose your provider'), h('div', { class: 'muted small' }, `${list.length} providers · different prices and stock · one wallet`))),
    h('div', { class: 'ps-grid' }, list.map(x => h('button', { class: `ps-card s${provIndex(x.id) % 4}`, onclick: () => { location.hash = 'buy'; setServer(x.id); } },
      provAvatar(x, 'lg'),
      h('div', { class: 'pc-txt' }, h('b', {}, x.name), h('small', {}, x.tagline || 'Virtual numbers')),
      h('span', { class: 'ps-go' }, icon('right', 16))))));
}

// ======================================================================= providers (dropdown)
const serverName = () => (settings.servers || []).find(x => x.id === server)?.name || 'this provider';
const provIndex = id => Math.max(0, (settings.servers || []).findIndex(x => x.id === id));
const provLetter = x => x.letter || (x.id === 'sbmail' ? '@' : x.name.slice(-1).toUpperCase());

function ensureServer() {
  const list = settings.servers || [];
  if (!list.some(x => x.id === server)) server = list[0]?.id || 'sb';
}

function provAvatar(x, size = '') {
  return h('span', { class: `prov-av s${provIndex(x.id) % 4} ${size}` }, provLetter(x));
}

function renderServerTabs() {
  const list = settings.servers || [];
  const cur = list.find(x => x.id === server) || list[0];
  if (!cur) return;
  $('prov-current').replaceChildren(
    provAvatar(cur),
    h('span', { class: 'pc-txt' }, h('b', {}, cur.name), h('small', {}, cur.tagline || 'Virtual numbers')),
    list.length > 1 ? h('span', { class: 'pc-switch' }, `${list.length} providers`, icon('right', 14)) : null);
  $('prov-menu').replaceChildren(
    h('div', { class: 'pm-head' }, 'Choose a provider', h('small', {}, 'Prices and stock differ by provider')),
    ...list.map(x => h('button', { class: `pm-item ${x.id === server ? 'active' : ''}`, role: 'option', onclick: () => { closeProvMenu(); setServer(x.id); } },
      provAvatar(x, 'lg'),
      h('span', { class: 'pc-txt' }, h('b', {}, x.name, x.id === 'sb' ? goldBadge() : null), h('small', {}, x.tagline || 'Virtual numbers')),
      x.id === server ? h('span', { class: 'pm-check' }, icon('check', 14)) : null)));
}

function closeProvMenu() {
  $('prov-menu').classList.add('hidden');
  $('prov-current').setAttribute('aria-expanded', 'false');
  $('prov-select').classList.remove('open');
}

async function setServer(id) {
  if (id === server) return;
  server = id;
  try { localStorage.setItem('server', id); } catch { /* private mode */ }
  renderServerTabs();
  const keep = selected;
  services = [];
  $('popular').replaceChildren(h('div', { class: 'empty' }, h('span', { class: 'spinner' }), '  Loading services…'));
  await loadServices();
  // Stay on the same service if this provider has it, otherwise go back to the service list
  if (keep && services.some(x => x.code === keep.code)) selectService(keep);
  else if (keep) {
    selected = null; setStep(1);
    $('country-step').classList.add('hidden'); $('service-step').classList.remove('hidden');
    toast(`${serverName()} doesn't have ${keep.name}. Choose another service.`);
  }
}

// ======================================================================= services
let showAll = false;

async function loadServices() {
  try {
    services = await api(`/services?server=${encodeURIComponent(server)}`);
    renderPopular();
    renderServices();
  } catch (e) {
    $('popular').replaceChildren(h('div', { class: 'empty' }, e.message));
  }
}

/** Compact icon cards for services */
function chips(list, limit) {
  return list.slice(0, limit).map(s => h('button', { class: 'svc-card', title: s.name, onclick: () => { location.hash = 'buy'; selectService(s); } },
    serviceIcon(s.code, s.name), h('span', { class: 'name' }, shortName(s.name))));
}

function renderPopular() {
  // Services with a real logo first (most popular order), then the rest A-Z
  const byCode = new Map(services.map(s => [s.code, s]));
  const first = [...new Set([...POPULAR, ...ICON_CODES])].map(c => byCode.get(c)).filter(Boolean);
  $('popular').replaceChildren(...(first.length ? chips(first, 18) : [h('div', { class: 'empty' }, 'No services on this provider right now')]));
  $('quick').replaceChildren(...chips(first, 12));
  $('svc-count').textContent = `${services.length.toLocaleString()} services`;
  const btn = $('more-services');
  btn.classList.toggle('hidden', services.length <= first.slice(0, 18).length);
  btn.querySelector('span').textContent = showAll ? 'Hide full list' : `More services (${services.length.toLocaleString()})`;
}

function renderServices() {
  const q = $('service-search').value.trim().toLowerCase();
  const box = $('services');
  $('popular-wrap').classList.toggle('hidden', !!q);
  box.classList.toggle('hidden', !q && !showAll);
  if (!q && !showAll) return;
  const list = services.filter(s => !q || s.name.toLowerCase().includes(q) || s.code.toLowerCase() === q);
  if (!list.length) return box.replaceChildren(emptyState('search', 'No services found', 'Try a different name.'));
  // Same compact cards as the popular grid, every service A-Z
  box.replaceChildren(
    h('div', { class: 'svc-head', style: 'margin-top:4px' }, h('span', { class: 'eyebrow' }, q ? 'Search results' : 'All services A–Z'), h('span', { class: 'muted small' }, `${list.length.toLocaleString()} services`)),
    h('div', { class: 'svc-grid' }, chips(list, 5000)));
}

function setStep(n) {
  [1, 2, 3].forEach(i => { $('st' + i).classList.toggle('on', i === n); $('st' + i).classList.toggle('done', i < n); });
}

// ======================================================================= countries & partners
function selectService(s) {
  selected = s;
  rank = 'all';
  setStep(2);
  $$('#rank button').forEach(b => b.classList.toggle('active', b.dataset.rank === 'all'));
  $('service-step').classList.add('hidden');
  $('country-step').classList.remove('hidden');
  $('sel-icon').replaceChildren(serviceIcon(s.code, s.name, 'lg'));
  $('sel-name').textContent = s.name;
  $('country-search').value = '';
  $('rank').classList.toggle('hidden', server !== 'sb');
  loadOffers();
}

async function loadOffers(quiet = false) {
  const s = selected;
  if (!quiet) openPartners = null;
  $('rank-hint').replaceChildren(...(rank === 'gold'
    ? [goldBadge(), 'Top-ranked partners with the best delivery rate.']
    : [icon('zap', 14), `Prices on ${serverName()}. Tap `, h('b', {}, 'Select'), ' to see every price level.']));
  if (!quiet) $('countries').replaceChildren(h('div', { class: 'empty' }, h('span', { class: 'spinner' }), '  Loading live prices…'));
  try {
    const d = await api(`/services/${encodeURIComponent(s.code)}/offers?rank=${rank}&server=${encodeURIComponent(server)}`);
    if (selected !== s) return;
    offers = d.offers;
    if (!(quiet && openPartners)) renderOffers(); // don't close an open price list while prices fill in
    if (d.partial) {
      const left = d.offers.filter(o => o.pending).length;
      $('rank-hint').replaceChildren(h('span', { class: 'spinner' }), `  Loading prices for ${left} more countries on ${serverName()}…`);
      clearTimeout(loadOffers.t);
      loadOffers.t = setTimeout(() => { if (selected === s && $('page-title').textContent === 'Buy Number') loadOffers(true); }, 5000);
    }
  } catch (e) {
    $('countries').replaceChildren(h('div', { class: 'empty' }, e.message));
  }
}

function buyButton(price, label, onBuy, cls = 'primary') {
  const poor = me.balance < price;
  const btn = h('button', { class: `btn sm ${poor ? '' : cls}` }, poor ? 'Add funds' : label);
  btn.addEventListener('click', poor ? () => { location.hash = 'wallet'; } : busy(btn, onBuy));
  return btn;
}

function stockLine(count) {
  if (count <= 0) return [h('span', { class: 'dot out' }), 'Out of stock'];
  return [h('span', { class: `dot ${count < 50 ? 'low' : ''}` }), `${count.toLocaleString()} available`];
}

// Each server gets a stable color: Server 1 violet, 2 sky, 3 green, 4 pink...
function serverBadge(name) {
  const x = (settings.servers || []).find(s => s.name === name);
  const i = x ? provIndex(x.id) : 0;
  return h('span', { class: `server-badge s${i % 4}` }, h('b', { class: 'sb-l' }, x ? provLetter(x) : '•'), name);
}

function renderOffers() {
  const q = $('country-search').value.trim().toLowerCase();
  const list = offers.filter(o => !q || o.countryName.toLowerCase().includes(q));
  const box = $('countries');
  if (!list.length) {
    return box.replaceChildren(offers.length
      ? emptyState('search', 'No countries found', 'Try a different name.')
      : rank === 'gold'
        ? emptyState('star', 'No Gold partners right now', 'Switch to “All” to see every country.')
        : emptyState('globe', 'Not available', 'No countries for this service at the moment.'));
  }
  const rows = [];
  for (const o of list) {
    const out = o.count <= 0 && !o.more;
    const isOpen = openPartners === o.country;
    const actions = h('div', { class: 'actions' });
    if (out) actions.append(h('button', { class: 'btn sm', disabled: true }, 'Sold out'));
    else {
      const sel = h('button', { class: 'btn sm' }, isOpen ? 'Close' : 'Select');
      sel.addEventListener('click', () => { openPartners = isOpen ? null : o.country; renderOffers(); });
      actions.append(sel);
      if (rank !== 'gold' && o.price != null) actions.append(buyButton(o.price, 'Buy', () => buy({ country: o.country, expectedPrice: o.price })));
    }
    const servers = o.servers || [];
    rows.push(h('div', { class: `row ${isOpen ? 'open' : ''}` },
      flag(o.iso, o.countryName),
      h('div', { class: 'grow' },
        h('div', { class: 'title' }, o.countryName, o.gold ? goldBadge() : null),
        h('div', { class: 'sub' },
          ...(o.count > 0 ? stockLine(o.count) : [h('span', { class: 'dot low' }), 'Price loading… tap Select to check now']),
          servers.length > 1 ? h('span', { class: 'srv-count' }, `· ${servers.length} servers`) : null)),
      o.price != null
        ? h('div', { class: 'price' }, h('span', { class: 'from' }, 'from'), money(o.price))
        : h('div', { class: 'price muted', style: 'font-size:12.5px' }, 'See prices'),
      actions));
    if (isOpen) rows.push(h('div', { class: 'partners', id: `partners-${o.country}` }, h('div', { class: 'empty', style: 'padding:14px' }, h('span', { class: 'spinner' }), '  Loading prices…')));
  }
  box.replaceChildren(...rows);
  if (openPartners) loadPartners(offers.find(o => o.country === openPartners));
}

async function loadPartners(o) {
  if (!o) return;
  const box = $(`partners-${o.country}`);
  try {
    let list = await api(`/services/${encodeURIComponent(selected.code)}/countries/${o.country}/providers?server=${encodeURIComponent(server)}`);
    if (rank === 'gold') list = list.filter(p => p.gold);
    if (!box.isConnected) return;
    if (!list.length) return box.replaceChildren(h('div', { class: 'empty', style: 'padding:14px' }, 'No numbers available on any server right now'));
    drawPartners(box, o, list);
  } catch (e) {
    if (box.isConnected) box.replaceChildren(h('div', { class: 'empty', style: 'padding:14px' }, e.message));
  }
}

function drawPartners(box, o, list) {
  const deliveryChip = pct => pct == null ? null
    : h('span', { class: `deliv ${pct >= 80 ? 'good' : pct >= 50 ? 'ok' : 'bad'}` }, icon('check', 11), `${pct}% delivered`);
  box.replaceChildren(
    h('div', { class: 'partners-head' }, `${list.length} price level${list.length > 1 ? 's' : ''} on ${serverName()} · cheapest first`),
    ...list.map(p =>
      h('div', { class: 'partner' },
        p.gold ? goldBadge() : h('span', { class: 'rank std' }, 'STANDARD'),
        h('div', { class: 'grow' }, ...stockLine(p.count), deliveryChip(p.delivery)),
        h('span', { class: 'price' }, money(p.price)),
        buyButton(p.price, 'Buy', () => buy({ country: o.country, expectedPrice: p.price, offerId: p.offerId }), p.gold ? 'gold' : 'primary'))));
}

async function buy({ country, expectedPrice, offerId }) {
  const order = await api('/orders', { service: selected.code, country, expectedPrice, offerId, server });
  toast(`Number ready: +${order.phone} (${order.server})`, 'success');
  setStep(3);
  await Promise.all([loadMe(), loadActive()]);
  renderOffers();
  if (window.innerWidth < 980) $$('[data-page="buy"] .active-list')[0]?.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

// ======================================================================= buy email
let mailServices = [];
let mailSelected = null;
let mailShowAll = false;
const DOMAIN_ICON = { 'gmail.com': 'mail.google.com', 'outlook.com': 'outlook.com', 'icloud.com': 'icloud.com', 'hotmail.com': 'outlook.com', 'yahoo.com': 'yahoo.com' };

function setEmailStep(n) {
  [1, 2, 3].forEach(i => { $('est' + i).classList.toggle('on', i === n); $('est' + i).classList.toggle('done', i < n); });
}

async function loadEmailServices() {
  if (mailServices.length) return;
  try {
    mailServices = await api('/email/services');
    renderEmailServices();
  } catch (e) {
    $('email-popular').replaceChildren(h('div', { class: 'empty' }, e.message));
  }
}

function mailChips(list, limit) {
  return list.slice(0, limit).map(s => h('button', { class: 'svc-card', title: s.name, onclick: () => selectMailService(s) },
    serviceIcon(s.code, s.name), h('span', { class: 'name' }, shortName(s.name)),
    s.from != null ? h('span', { class: 'svc-from' }, money(s.from)) : null));
}

function renderEmailServices() {
  const q = $('email-search').value.trim().toLowerCase();
  const byCode = new Map(mailServices.map(s => [s.code, s]));
  const first = [...new Set([...POPULAR, ...ICON_CODES])].map(c => byCode.get(c)).filter(Boolean);
  $('email-count').textContent = `${mailServices.length.toLocaleString()} services`;
  $('email-popular').replaceChildren(...(first.length ? mailChips(first, 18) : [h('div', { class: 'empty' }, 'No email services right now')]));
  const more = $('email-more');
  more.classList.toggle('hidden', mailServices.length <= Math.min(first.length, 18));
  more.querySelector('span').textContent = mailShowAll ? 'Hide full list' : `More services (${mailServices.length.toLocaleString()})`;

  $('email-popular-wrap').classList.toggle('hidden', !!q);
  const box = $('email-all');
  box.classList.toggle('hidden', !q && !mailShowAll);
  if (!q && !mailShowAll) return;
  const list = mailServices.filter(s => !q || s.name.toLowerCase().includes(q) || s.code.toLowerCase() === q)
    .sort((a, b) => a.name.localeCompare(b.name));
  box.replaceChildren(...(list.length
    ? [h('div', { class: 'svc-head' }, h('span', { class: 'eyebrow' }, q ? 'Search results' : 'All services A–Z'), h('span', { class: 'muted small' }, `${list.length} services`)),
       h('div', { class: 'svc-grid' }, mailChips(list, 5000))]
    : [emptyState('search', 'No services found', 'Try a different name.')]));
}

async function selectMailService(s) {
  mailSelected = s;
  setEmailStep(2);
  $('email-service-step').classList.add('hidden');
  $('email-domain-step').classList.remove('hidden');
  $('email-sel-icon').replaceChildren(serviceIcon(s.code, s.name, 'lg'));
  $('email-sel-name').textContent = s.name;
  $('email-domains').replaceChildren(h('div', { class: 'empty' }, h('span', { class: 'spinner' }), '  Loading email types…'));
  try {
    const d = await api(`/email/services/${encodeURIComponent(s.code)}`);
    if (mailSelected !== s) return;
    renderDomains(d.domains);
  } catch (e) {
    $('email-domains').replaceChildren(h('div', { class: 'empty' }, e.message));
  }
}

function domainLogo(domain, label) {
  const host = DOMAIN_ICON[domain];
  if (!host) return h('span', { class: 'dom-logo letter' }, label.slice(0, 1).toUpperCase());
  const img = h('img', { class: 'dom-logo', alt: '', src: `https://www.google.com/s2/favicons?domain=${host}&sz=64`, referrerpolicy: 'no-referrer' });
  img.addEventListener('error', () => img.replaceWith(h('span', { class: 'dom-logo letter' }, label.slice(0, 1))), { once: true });
  return img;
}

function renderDomains(list) {
  if (!list.length) return $('email-domains').replaceChildren(emptyState('mail', 'No emails right now', 'Try another service.'));
  const cheapest = Math.min(...list.filter(d => d.count > 0).map(d => d.price));
  $('email-domains').replaceChildren(...list.map(d => {
    const out = d.count <= 0;
    const btn = out ? h('button', { class: 'btn sm block', disabled: true }, 'Sold out')
      : buyButton(d.price, `Buy ${d.label}`, () => buyMail(d), 'primary');
    btn.classList.add('block');
    return h('div', { class: `domain-card ${out ? 'out' : ''}` },
      d.price === cheapest && !out ? h('span', { class: 'dom-best' }, 'Cheapest') : null,
      domainLogo(d.domain, d.label),
      h('b', {}, d.label),
      h('small', { class: 'mono' }, '@' + d.domain),
      h('div', { class: 'dom-meta' }, ...stockLine(d.count)),
      h('div', { class: 'dom-price num' }, money(d.price)),
      btn);
  }));
}

async function buyMail(d) {
  const order = await api('/email/orders', { service: mailSelected.code, domain: d.domain, expectedPrice: d.price });
  toast(`Email ready: ${order.phone}`, 'success');
  setEmailStep(3);
  await Promise.all([loadMe(), loadActive()]);
  if (window.innerWidth < 980) $$('[data-page="email"] .active-list')[0]?.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

/** Banner shown in the right column while nothing is active */
function emptyBanner(kind) {
  if (kind === 'rent') {
    return h('div', { class: 'empty-banner' },
      h('div', { class: 'eb-top' },
        h('div', { class: 'eb-art' }, h('div', { class: 'eb-phone' }, h('div', { class: 'eb-screen' }, h('small', {}, '30 days'), h('b', { class: 'mono' }, '+44 •••')))),
        h('div', {},
          h('span', { class: 'eb-tag' }, icon('sparkle', 12), 'Rental numbers'),
          h('h3', {}, 'Your rented numbers appear here'),
          h('p', {}, 'Rent a number for 1 to 30 days and read every SMS it receives, right here.'))),
      h('div', { class: 'eb-steps' }, [['globe', 'Pick a country'], ['calendar', 'Choose how long'], ['message', 'Read every SMS']].map(([ic, t], i) =>
        h('div', { class: 'eb-step' }, h('span', { class: 'eb-n' }, String(i + 1)), icon(ic, 15), h('span', {}, t)))));
  }
  const isMail = kind === 'email';
  const steps = isMail
    ? [['grid', 'Pick a service'], ['mail', 'Choose Gmail, Outlook or iCloud'], ['message', 'Get the code right here']]
    : [['grid', 'Pick a provider & service'], ['globe', 'Choose a country'], ['message', 'Get the code right here']];
  return h('div', { class: `empty-banner ${isMail ? 'mail' : ''}` },
    h('div', { class: 'eb-top' },
      h('div', { class: 'eb-art' }, isMail
        ? h('div', { class: 'eb-mail' }, ['gmail.com', 'outlook.com', 'icloud.com'].map(dm => domainLogo(dm, dm)))
        : h('div', { class: 'eb-phone' }, h('div', { class: 'eb-screen' }, h('small', {}, 'Your code'), h('b', { class: 'mono' }, '••• •••')))),
      h('div', {},
        h('span', { class: 'eb-tag' }, icon('sparkle', 12), isMail ? 'Email activations' : 'Ready when you are'),
        h('h3', {}, isMail ? 'Your email will appear here' : 'Your number will appear here'),
        h('p', {}, isMail ? 'Buy an email address and the verification code shows up here automatically.' : 'Buy a number and the SMS code shows up here automatically. No code? Full refund.'))),
    h('div', { class: 'eb-steps' }, steps.map(([ic, t], i) =>
      h('div', { class: 'eb-step' }, h('span', { class: 'eb-n' }, String(i + 1)), icon(ic, 15), h('span', {}, t)))));
}

// ======================================================================= active numbers
async function loadActive() {
  const before = new Set(active.map(o => o.id));
  const next = await api('/orders?active=1');
  const changed = JSON.stringify(next) !== JSON.stringify(active);
  if ([...before].some(id => !next.some(o => o.id === id))) { loadMe(); loadOrders(); }
  let newCode = false;
  for (const o of activeLoaded ? next : []) {
    const old = active.find(x => x.id === o.id);
    if (o.codes.length && (!old || old.codes.length < o.codes.length)) {
      toast(`Code received for ${o.kind === 'email' ? '' : '+'}${o.phone}: ${o.codes.at(-1)}`, 'success');
      newCode = true;
    }
  }
  if (newCode) codeChime(); // one soft chime, even when several codes arrive together
  active = next;
  const first = !activeLoaded;
  activeLoaded = true;
  for (const badgeEl of [$('nav-active'), $('mtab-active')]) {
    badgeEl.textContent = active.length;
    badgeEl.classList.toggle('hidden', !active.length);
  }
  if (changed || first) renderActive();
}

// ======================================================================= rental numbers
const RENT_LABEL = { 24: '1 day', 72: '3 days', 168: '7 days', 336: '14 days', 720: '30 days' };
const hoursLabel = hrs => RENT_LABEL[hrs] || (hrs % 24 === 0 ? `${hrs / 24} days` : `${hrs} hours`);
const rentState = (() => {
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem('rent') || '{}'); } catch { /* private mode */ }
  return { country: saved.country || '187', hours: Number(saved.hours) || 24, data: null };
})();
const saveRentState = () => { try { localStorage.setItem('rent', JSON.stringify({ country: rentState.country, hours: rentState.hours })); } catch { /* ignore */ } };

async function loadRent() {
  $('rent-list').replaceChildren(h('div', { class: 'empty' }, 'Loading rental numbers…'));
  try {
    let d = await api(`/rent/catalog?country=${rentState.country}&hours=${rentState.hours}`);
    // the saved country may have no rentals any more: fall back to the first one that has
    if (!d.services.length && d.countries.length && !d.countries.some(c => c.id === rentState.country)) {
      rentState.country = d.countries[0].id;
      d = await api(`/rent/catalog?country=${rentState.country}&hours=${rentState.hours}`);
    }
    rentState.data = d;
    renderRent();
  } catch (e) {
    $('rent-list').replaceChildren(emptyState('alert', 'Rentals are not available', e.message));
  }
}

function renderRent() {
  const d = rentState.data;
  $('rent-country-label').replaceChildren(flag(d.country.iso, d.country.name, 'xs'), h('span', {}, d.country.name));
  $('rent-hours').replaceChildren(...d.durations.map(hrs => h('button', {
    type: 'button', class: hrs === rentState.hours ? 'active' : '',
    onclick: () => { rentState.hours = hrs; saveRentState(); loadRent(); },
  }, hoursLabel(hrs))));
  const q = $('rent-search').value.trim().toLowerCase();
  const list = d.services.filter(s => !q || s.name.toLowerCase().includes(q) || s.code === q);
  $('rent-count').textContent = `${d.services.length} services · ${hoursLabel(d.hours)}`;
  if (!list.length) {
    $('rent-list').replaceChildren(emptyState('search', d.services.length ? 'No services found' : 'No rentals here right now', d.services.length ? 'Try a different name.' : 'Try another country or rental period.'));
    return;
  }
  $('rent-list').replaceChildren(...list.map(s => h('div', { class: `row ${s.code === 'full' ? 'rent-full' : ''}` },
    s.code === 'full' ? h('span', { class: 'svc-icon letter', style: 'background:var(--grad);color:#fff' }, icon('sparkle', 18)) : serviceIcon(s.code, s.name),
    h('div', { class: 'grow' },
      h('div', { class: 'title' }, s.name, s.code === 'full' ? h('span', { class: 'rank gold' }, 'ALL APPS') : null),
      h('div', { class: 'sub' }, h('span', { class: `dot ${s.count < 10 ? 'low' : ''}` }), `${s.count.toLocaleString()} available`)),
    h('div', { class: 'price' }, h('span', { class: 'from' }, hoursLabel(d.hours)), money(s.price)),
    h('div', { class: 'actions' }, h('button', { class: 'btn sm primary', onclick: () => confirmRent(s) }, icon('calendar', 14), 'Rent')))));
}

function pickRentCountry() {
  const d = rentState.data;
  if (!d) return;
  const search = h('input', { placeholder: 'Search countries…', autocomplete: 'off' });
  const box = h('div', { class: 'list', style: 'max-height:60vh' });
  const draw = () => {
    const q = search.value.trim().toLowerCase();
    box.replaceChildren(...d.countries.filter(c => !q || c.name.toLowerCase().includes(q)).map(c =>
      h('button', { class: `row clickable rent-c ${c.id === rentState.country ? 'open' : ''}`, type: 'button',
        onclick: () => { rentState.country = c.id; saveRentState(); close(); loadRent(); } },
        flag(c.iso, c.name), h('span', { class: 'grow title' }, c.name), c.id === rentState.country ? icon('check', 16) : icon('right', 16))));
  };
  search.addEventListener('input', draw);
  draw();
  const close = modal('Choose a country', h('div', {}, h('div', { class: 'search', style: 'margin-bottom:12px' }, icon('search', 18), search), box));
  setTimeout(() => search.focus(), 50);
}

function confirmRent(s) {
  const d = rentState.data;
  const btn = h('button', { class: 'btn primary lg block' }, icon('calendar', 16), `Rent for ${money(s.price)}`);
  const close = modal('Rent this number?', h('div', {},
    h('div', { class: 'rent-sum' },
      s.code === 'full' ? h('span', { class: 'svc-icon letter', style: 'background:var(--grad);color:#fff' }, icon('sparkle', 18)) : serviceIcon(s.code, s.name),
      h('div', {}, h('b', {}, s.name), h('div', { class: 'muted small' }, flag(d.country.iso, d.country.name, 'xs'), ` ${d.country.name} · ${hoursLabel(d.hours)}`)),
      h('div', { class: 'spacer' }), h('b', { class: 'num' }, money(s.price))),
    h('ul', { class: 'rent-rules' },
      h('li', {}, icon('message', 14), `The number is yours for ${hoursLabel(d.hours)} and receives every SMS.`),
      h('li', {}, icon('refresh', 14), 'Changed your mind? Cancel between 2 and 20 minutes after renting, before any SMS, for a full refund.'),
      h('li', {}, icon('clock', 14), 'You can extend it before the time runs out.')),
    btn));
  btn.addEventListener('click', busy(btn, async () => {
    const o = await api('/rent/orders', { service: s.code, country: d.country.id, hours: d.hours, expectedPrice: s.price });
    close();
    toast(`Rented +${o.phone} for ${hoursLabel(d.hours)}`, 'success');
    await Promise.all([loadMe(), loadActive()]);
  }));
}

async function extendRental(o) {
  let opts;
  try { opts = await api(`/orders/${o.id}/extend`); } catch (e) { toast(e.message, 'error'); return; }
  if (!opts.length) { toast('No extension available right now', 'error'); return; }
  const close = modal('Extend rental', h('div', {},
    h('p', { class: 'muted', style: 'margin-bottom:14px' }, `+${o.phone} · ${o.serviceName} · ends in `, h('b', { 'data-expires': o.expiresAt }, countdown(o.expiresAt - Date.now()))),
    h('div', { class: 'list', style: 'max-height:none' }, opts.map(x => {
      const b = h('button', { class: 'btn sm primary' }, 'Extend');
      b.addEventListener('click', busy(b, async () => {
        await api(`/orders/${o.id}/extend`, { hours: x.hours, expectedPrice: x.price });
        close();
        toast(`Extended by ${hoursLabel(x.hours)}`, 'success');
        await Promise.all([loadMe(), loadActive()]);
      }));
      return h('div', { class: 'row' }, h('span', { class: 'head-ic', style: 'width:36px;height:36px' }, icon('clock', 16)),
        h('div', { class: 'grow' }, h('div', { class: 'title' }, `+ ${hoursLabel(x.hours)}`)), h('div', { class: 'price' }, money(x.price)), h('div', { class: 'actions' }, b));
    }))));
}

function rentCard(o) {
  const msgs = [...(o.messages || [])].reverse();
  const actions = h('div', { class: 'order-actions' });
  if (o.status === 'waiting' && !o.codes.length && Date.now() < (o.cancelUntil || 0)) {
    const c = h('button', { class: 'btn sm danger', 'data-cancel-at': o.cancelAt }, 'Cancel & refund');
    c.addEventListener('click', busy(c, async () => {
      await api(`/orders/${o.id}/cancel`, {});
      toast('Rental cancelled. Money returned to your balance.', 'success');
      await Promise.all([loadMe(), loadActive()]);
    }));
    actions.append(c);
  }
  if (Date.now() - o.createdAt > 20 * 60000) {
    actions.append(h('button', { class: 'btn sm', onclick: () => extendRental(o) }, icon('clock', 14), 'Extend'));
  }
  const total = Math.max(1, o.expiresAt - o.createdAt);
  return h('div', { class: 'order rent-order' },
    h('div', { class: 'order-top' },
      o.service === 'full' ? h('span', { class: 'svc-icon xs letter', style: 'background:var(--grad);color:#fff' }, icon('sparkle', 13)) : serviceIcon(o.service, o.serviceName, 'xs'),
      h('span', { class: 'svc' }, o.serviceName), flag(o.iso, o.countryName, 'xs'), h('span', { class: 'muted small' }, o.countryName),
      h('span', { class: 'rent-chip' }, icon('calendar', 12), hoursLabel(o.rentHours || 24)),
      h('div', { class: 'spacer' }), badge(o.status)),
    h('div', { class: 'order-body' },
      h('div', { class: 'phone-row' }, h('span', { class: 'phone' }, `+${o.phone}`), h('button', { class: 'btn sm', onclick: () => copy(o.phone) }, icon('copy', 14), 'Copy')),
      h('div', { class: 'meta' },
        h('span', {}, icon('clock', 13), 'Ends in ', h('b', { 'data-expires': o.expiresAt }, countdown(o.expiresAt - Date.now()))),
        h('span', {}, icon('wallet', 13), money(o.price)),
        h('span', {}, icon('message', 13), `${msgs.length} SMS`)),
      h('div', { class: 'timebar' }, h('i', { 'data-bar-start': o.createdAt, 'data-bar-total': total, style: `width:${Math.max(0, (o.expiresAt - Date.now()) / total * 100)}%` })),
      msgs.length
        ? h('div', { class: 'rent-msgs' }, msgs.slice(0, 8).map((m, i) => h('div', { class: `rent-msg ${i === 0 ? 'new' : ''}` },
            h('div', { class: 'rm-top' }, m.code ? h('b', { class: 'mono' }, m.code) : h('b', {}, 'SMS'), h('span', { class: 'muted small' }, dateTime(m.at)),
              h('div', { class: 'spacer' }), h('button', { class: 'btn sm', onclick: () => copy(m.code || m.text) }, icon('copy', 13), 'Copy')),
            m.text ? h('div', { class: 'rm-text' }, m.text) : null)),
            msgs.length > 8 ? h('div', { class: 'muted small', style: 'text-align:center' }, `+ ${msgs.length - 8} older messages`) : null)
        : h('div', { class: 'code-box' }, h('span', { class: 'pulse' }), 'Waiting for SMS… use this number now. Every message shows up here.'),
      actions));
}

function orderCard(o) {
  if (o.kind === 'rent') return rentCard(o);
  const code = o.codes.at(-1);
  const actions = h('div', { class: 'order-actions' });
  if (o.status === 'waiting' && !o.codes.length) {
    const c = h('button', { class: 'btn sm danger', 'data-cancel-at': o.cancelAt }, 'Cancel & refund');
    c.addEventListener('click', busy(c, async () => {
      await api(`/orders/${o.id}/cancel`, {});
      toast('Cancelled. Money returned to your balance.', 'success');
      await loadActive();
    }));
    actions.append(c);
  }
  if (o.status === 'received') {
    const again = h('button', { class: 'btn sm' }, icon('refresh', 14), 'Another code');
    again.addEventListener('click', busy(again, async () => { await api(`/orders/${o.id}/retry`, {}); toast('Waiting for a new SMS…'); await loadActive(); }));
    const done = h('button', { class: 'btn sm success' }, icon('check', 14), 'Finish');
    done.addEventListener('click', busy(done, async () => { await api(`/orders/${o.id}/finish`, {}); await loadActive(); }));
    actions.append(again, done);
  }
  const total = Math.max(1, o.expiresAt - o.createdAt);
  return h('div', { class: 'order' },
    h('div', { class: 'order-top' },
      serviceIcon(o.service, o.serviceName, 'xs'), h('span', { class: 'svc' }, o.serviceName),
      o.kind === 'email' ? h('span', { class: 'mail-chip' }, icon('mail', 12), o.countryName) : flag(o.iso, o.countryName, 'xs'),
      o.kind === 'email' ? null : h('span', { class: 'muted small' }, o.countryName),
      o.server ? serverBadge(o.server) : null,
      h('div', { class: 'spacer' }), badge(o.status)),
    h('div', { class: 'order-body' },
      h('div', { class: 'phone-row' },
        h('span', { class: `phone ${o.kind === 'email' ? 'is-mail' : ''}` }, o.kind === 'email' ? o.phone : `+${o.phone}`),
        h('button', { class: 'btn sm', onclick: () => copy(o.phone) }, icon('copy', 14), 'Copy')),
      h('div', { class: 'meta' },
        h('span', {}, icon('clock', 13), 'Expires in ', h('b', { 'data-expires': o.expiresAt }, countdown(o.expiresAt - Date.now()))),
        h('span', {}, icon('wallet', 13), money(o.price))),
      h('div', { class: 'timebar' }, h('i', { 'data-bar-start': o.createdAt, 'data-bar-total': total, style: `width:${Math.max(0, (o.expiresAt - Date.now()) / total * 100)}%` })),
      code
        ? h('div', { class: 'code-box got' },
            h('div', { class: 'eyebrow', style: 'color:var(--brand)' }, 'Verification code'),
            h('div', { class: 'code' }, code),
            o.lastSms && o.lastSms !== code ? h('div', { class: 'small muted', style: 'margin-bottom:10px;white-space:pre-wrap' }, o.lastSms) : null,
            h('button', { class: 'btn sm primary', onclick: () => copy(code) }, icon('copy', 14), 'Copy code'),
            o.codes.length > 1 ? h('div', { class: 'small muted', style: 'margin-top:10px' }, 'Previous: ' + o.codes.slice(0, -1).join(', ')) : null)
        : h('div', { class: 'code-box' }, h('span', { class: 'pulse' }), o.kind === 'email'
            ? 'Waiting for the email… request the code to this address now.'
            : 'Waiting for SMS… request the code on this number now.'),
      actions));
}

function renderActive() {
  for (const box of $$('.active-list')) {
    const mine = box.dataset.kind ? active.filter(o => (o.kind || 'number') === box.dataset.kind) : active;
    if (!mine.length) {
      box.replaceChildren(box.dataset.empty ? emptyBanner(box.dataset.empty) : emptyState('phone', 'Nothing active', 'Buy a number or an email and the code will appear here.'));
      if (box.dataset.grid) box.firstChild.style.gridColumn = '1 / -1';
      continue;
    }
    const list = box.dataset.compact ? mine.slice(0, 2) : mine;
    box.replaceChildren(...list.map(orderCard),
      ...(box.dataset.compact && mine.length > 2 ? [h('a', { class: 'btn sm block', href: '#numbers', style: 'margin-top:12px' }, `View all ${mine.length} active`)] : []));
  }
  tickTimers();
}

function tickTimers() {
  const t = Date.now();
  $$('[data-expires]').forEach(el => { el.textContent = countdown(Number(el.dataset.expires) - t); });
  $$('[data-bar-start]').forEach(el => {
    const total = Number(el.dataset.barTotal);
    el.style.width = `${Math.max(0, (Number(el.dataset.barStart) + total - t) / total * 100)}%`;
  });
  $$('[data-cancel-at]').forEach(btn => {
    const left = Number(btn.dataset.cancelAt) - t;
    if (btn.querySelector('.spinner')) return;
    btn.disabled = left > 0;
    btn.textContent = left > 0 ? `Cancel in ${countdown(left)}` : 'Cancel & refund';
  });
}

// ======================================================================= orders
function orderRow(o) {
  return h('tr', {},
    h('td', { class: 'muted' }, dateTime(o.createdAt)),
    h('td', {}, h('span', { class: 'cell' }, serviceIcon(o.service, o.serviceName, 'xs'), o.serviceName)),
    h('td', {}, h('span', { class: 'cell' }, o.kind === 'email' ? icon('mail', 15) : flag(o.iso, o.countryName, 'xs'), o.countryName)),
    h('td', { class: 'mono' }, o.phone ? (o.kind === 'email' ? o.phone : '+' + o.phone) : '—'),
    h('td', { class: 'mono', style: 'color:var(--brand);font-weight:700' }, o.codes.join(', ') || '—'),
    h('td', {}, h('span', { class: 'num', style: 'font-weight:600' }, money(o.price)), o.refunded ? h('span', { class: 'muted small' }, ' · refunded') : null),
    h('td', {}, badge(o.status)));
}
const ORDER_HEAD = ['Date', 'Service', 'Country', 'Number', 'Code', 'Price', 'Status'];

async function loadOrders() {
  orders = await api('/orders');
  $('recent').replaceChildren(table(ORDER_HEAD, orders.slice(0, 5).map(orderRow), emptyState('list', 'No orders yet', 'Your numbers will show up here.')));
  renderHistory();
}

function renderHistory() {
  const f = $('hist-filter').value;
  const list = orders.filter(o => !f || (f === 'ok' ? o.codes.length : o.refunded));
  $('history').replaceChildren(table(ORDER_HEAD, list.map(orderRow), emptyState('list', 'Nothing here', 'No orders match this filter.')));
}

// ======================================================================= wallet
let method = null;
function renderDepositForm() {
  const form = $('deposit-form');
  const methods = settings.paymentMethods;
  method = method && methods.includes(method) ? method : methods[0];
  const ic = m => /bank/i.test(m) ? 'bank' : /usdt|crypto|btc|trc/i.test(m) ? 'coin' : 'phone';
  const amount = h('input', { name: 'amount', type: 'number', min: settings.minDeposit / 100, step: '0.01', required: true, placeholder: `Minimum ${settings.minDeposit / 100}` });
  const presets = [500, 1000, 2000, 5000].filter(v => v * 100 >= settings.minDeposit);
  const btn = h('button', { class: 'btn primary lg block', type: 'submit' }, icon('check', 17), 'Submit deposit');
  form.replaceChildren(
    h('label', { style: 'margin-top:0' }, '1. Choose a payment method'),
    h('div', { class: 'methods' }, methods.map(m =>
      h('div', { class: `method ${m === method ? 'active' : ''}`, onclick: () => { method = m; renderDepositForm(); } }, h('span', { class: 'mi' }, icon(ic(m), 16)), m))),
    h('label', {}, '2. Send the payment'),
    h('div', { class: 'info' }, settings.paymentInstructions),
    h('label', {}, `3. Amount sent (${settings.currency})`, displayCode() !== settings.currency ? h('span', { class: 'muted small', style: 'font-weight:500' }, ` · pay in ${settings.currency}, shown in ${displayCode()} elsewhere`) : null),
    amount,
    h('div', { class: 'amounts' }, presets.map(v => h('button', { type: 'button', onclick: () => { amount.value = v; } }, `${settings.currency} ${v.toLocaleString()}`))),
    h('label', {}, '4. Transaction ID'),
    h('input', { name: 'txnRef', required: true, maxlength: 100, placeholder: 'e.g. 012345678901' }),
    h('div', { style: 'height:20px' }),
    btn);
  form.onsubmit = e => {
    e.preventDefault();
    busy(btn, async () => {
      await api('/deposits', { ...Object.fromEntries(new FormData(form)), method });
      form.reset();
      toast('Deposit submitted. Your balance will update after approval.', 'success');
      await loadDeposits();
    })();
  };
}

async function loadDeposits() {
  renderDepositForm();
  const list = await api('/deposits');
  $('w-deposits').replaceChildren(table(['Date', 'Method', 'Transaction ID', 'Amount', 'Status', 'Note'],
    list.map(d => h('tr', {},
      h('td', { class: 'muted' }, dateTime(d.created_at)), h('td', {}, h('span', { class: 'cell' }, d.method)), h('td', { class: 'mono' }, d.txn_ref),
      h('td', { class: 'num', style: 'font-weight:600' }, money(d.amount)), h('td', {}, badge(d.status)), h('td', { class: 'wrap muted' }, d.admin_note || ''))),
    emptyState('card', 'No deposits yet', 'Use the form to add funds.')));
}

async function loadTransactions() {
  const list = await api('/transactions');
  $('w-transactions').replaceChildren(table(['Date', 'Type', 'Details', 'Amount'],
    list.map(t => h('tr', {},
      h('td', { class: 'muted' }, dateTime(t.created_at)), h('td', {}, badge(t.type)), h('td', { class: 'wrap' }, t.note || ''),
      h('td', { class: t.amount >= 0 ? 'pos' : 'neg' }, (t.amount >= 0 ? '+' : '') + money(t.amount)))),
    emptyState('receipt', 'No transactions yet', 'Every balance change is listed here.')));
}

// ======================================================================= help
function renderHelp() {
  const ttl = settings.orderTtlMinutes;
  const faq = [
    ['What is a virtual number?', 'A real phone number you rent for a short time to receive an SMS verification code, for example to sign up on WhatsApp or Telegram.'],
    ['How long do I have to receive the code?', `Each number stays active for ${ttl} minutes. If no SMS arrives in that time, the order is cancelled and your money is returned automatically.`],
    ['When do I get a refund?', 'Automatically, whenever no code is received: if you cancel (allowed 2 minutes after buying) or if the number expires. Refunds go straight back to your balance.'],
    ['What are Gold partners?', 'Gold partners are the top-ranked number suppliers with the best delivery rates. They can cost a little more but are the most reliable.'],
    ['Can I get a second code on the same number?', 'Yes. After the first code arrives, tap “Another code” to wait for a new SMS on the same number at no extra cost.'],
    ['How do I add funds?', 'Open Wallet, choose a payment method, send the payment, then submit the amount and transaction ID. Your balance is added after we verify it.'],
  ];
  $('faq').replaceChildren(...faq.map(([q, a], i) => h('details', i === 0 ? { open: true } : {}, h('summary', {}, q), h('p', {}, a))));

  const sup = settings.support || {};
  const items = [];
  if (sup.whatsapp) items.push(['WhatsApp', `+${sup.whatsapp}`, `https://wa.me/${sup.whatsapp}`, 'message', 'linear-gradient(135deg,#25d366,#128c7e)']);
  if (sup.telegram) items.push(['Telegram', `@${sup.telegram}`, `https://t.me/${sup.telegram}`, 'send', 'linear-gradient(135deg,#38bdf8,#0284c7)']);
  if (sup.email) items.push(['Email', sup.email, `mailto:${sup.email}`, 'mail', 'var(--grad)']);
  $('contacts').replaceChildren(...(items.length
    ? items.map(([t, v, href, ic, bg]) => h('a', { class: 'contact', href, target: '_blank', rel: 'noopener' },
        h('span', { class: 'ci', style: `background:${bg}` }, icon(ic, 20)), h('div', {}, t, h('small', {}, v)), h('span', { class: 'spacer' }), icon('right', 18)))
    : [emptyState('message', 'Support contacts coming soon', 'The admin can add WhatsApp, Telegram or email in Settings.')]));
}

// ======================================================================= promo slider
// Each banner gets a look (colors, tag, picture) from what it talks about, so the admin can
// reorder or reword banners in Settings and they still look right.
const PROMO_KINDS = {
  providers: { ic: 'grid', tag: 'New providers', m: 'grid' },
  rent: { ic: 'calendar', tag: 'New · Rental numbers', m: 'calendar' },
  usa: { ic: 'globe', tag: 'USA numbers', m: 'globe' },
  gold: { ic: 'star', tag: 'Gold partners', m: 'star' },
  refund: { ic: 'shield', tag: 'Refund guarantee', m: 'shield' },
  topup: { ic: 'wallet', tag: 'Easy top-up', m: 'wallet' },
};
const PROMO_ORDER = ['providers', 'usa', 'gold', 'refund', 'topup'];

function promoKind(p, i) {
  const t = `${p.title} ${p.subtitle} ${p.link}`.toLowerCase();
  if (/\brent|#rent/.test(t)) return 'rent';
  if (/gold/.test(t)) return 'gold';
  if (/provider/.test(t)) return 'providers';
  if (/\busa\b|america/.test(t)) return 'usa';
  if (/gold/.test(t)) return 'gold';
  if (/refund/.test(t)) return 'refund';
  if (/top.?up|funds|deposit|jazzcash|easypaisa|#wallet/.test(t)) return 'topup';
  return PROMO_ORDER[i % PROMO_ORDER.length];
}

/** "Rent a number *for days*" -> highlighted words between asterisks */
function promoTitle(text) {
  return String(text).split(/(\*[^*]+\*)/).filter(Boolean).map(part =>
    part.startsWith('*') && part.endsWith('*') ? h('span', { class: 'hl' }, part.slice(1, -1)) : part);
}

function promoArt(kind) {
  if (kind === 'providers') {
    const list = (settings.servers || []).slice(0, 4);
    return h('div', { class: 'art a-prov' },
      h('div', { class: 'tiles' }, list.map((x, j) =>
        h('div', { class: 'tile', style: `animation-delay:${-j * 1.2}s` }, provAvatar(x), h('b', {}, x.name), h('small', {}, (x.tagline || '').split('·')[0].trim())))));
  }
  if (kind === 'rent') {
    const sms = [['tg', 'Telegram', '70215', '2 min ago'], ['wa', 'WhatsApp', '482 913', 'Today'], ['go', 'Google', '611 204', 'Yesterday']];
    return h('div', { class: 'art a-rent' },
      h('div', { class: 'phone-mock' },
        h('div', { class: 'pm-head' }, h('b', {}, '+44 7••• 2190'), h('span', { class: 'pm-pill' }, icon('calendar', 11), '7 days')),
        sms.map(([c, n, code, when], j) => h('div', { class: 'pm-sms', style: `animation-delay:${j * 0.9}s` },
          serviceIcon(c, n, 'xs'), h('div', {}, h('small', {}, `${n} · ${when}`), h('b', {}, code))))),
      h('div', { class: 'cal-badge' }, h('small', {}, 'DAYS'), h('b', {}, '30')));
  }
  if (kind === 'usa') {
    const ico = (code, name, cls) => h('span', { class: `orbit ${cls}` }, serviceIcon(code, name));
    return h('div', { class: 'art a-usa' },
      h('div', { class: 'globe' }, flag('us', 'USA', '')),
      ico('wa', 'WhatsApp', 'o1'), ico('tg', 'Telegram', 'o2'), ico('go', 'Google', 'o3'),
      h('div', { class: 'bubble' }, serviceIcon('wa', 'WhatsApp', 'xs'), h('div', {}, h('small', {}, '+1 USA · now'), 'Code ', h('b', {}, '482 913'))));
  }
  if (kind === 'gold') {
    return h('div', { class: 'art a-gold' },
      h('div', { class: 'medal' }, h('div', {}, icon('star', 38), 'GOLD'), h('i', { class: 'shine' })),
      ['s1', 's2', 's3', 's4'].map(s => h('span', { class: `spark ${s}` }, '✦')),
      h('div', { class: 'chip-float' }, icon('check', 13), 'Best delivery rate'));
  }
  if (kind === 'refund') {
    return h('div', { class: 'art a-refund' },
      h('div', { class: 'ring' }, h('div', { class: 'ring-in' }, h('div', {}, '100%', h('small', {}, 'REFUND')))),
      h('div', { class: 'toast-mock' }, h('span', { class: 'tm-ic' }, icon('refresh', 14)), h('div', {}, h('small', {}, 'No SMS received'), h('b', {}, 'Money returned'))));
  }
  const pay = (label, color, cls) => h('div', { class: `pay ${cls}` }, h('i', { style: `background:${color}` }), label);
  return h('div', { class: 'art a-topup' },
    h('div', { class: 'wallet-mock' }, h('small', {}, 'Balance'), h('b', {}, money(me.balance)), h('span', { class: 'wm-plus' }, icon('plus', 14), 'Top up')),
    pay('JazzCash', '#e11d48', 'p1'), pay('Easypaisa', '#16a34a', 'p2'), pay('USDT', '#14b8a6', 'p3'), pay('Bank', '#2563eb', 'p4'));
}

let promoTimer = null;
const PROMO_MS = 6000;
function renderPromos() {
  const wrap = $('promo-wrap');
  const promos = (settings.promos || []).map((p, i) => ({ ...p, kind: promoKind(p, i) })).filter(p => p.kind !== 'rent' || settings.rent);
  if (!promos.length) { wrap.classList.add('hidden'); return; }
  wrap.classList.remove('hidden');

  let idx = 0;
  const slides = promos.map(p => {
    const k = PROMO_KINDS[p.kind];
    const external = p.link.startsWith('http');
    return h('div', { class: `slide k-${p.kind}` },
      h('div', { class: 'bg' }, h('i', { class: 'b1' }), h('i', { class: 'b2' }), h('i', { class: 'b3' })),
      h('span', { class: 'm-ic' }, icon(k.m, 24)),
      h('div', { class: 'copy' },
        h('span', { class: 'tag' }, icon(k.ic, 13), k.tag),
        h('h2', {}, promoTitle(p.title)),
        h('p', {}, p.subtitle),
        p.button ? h('a', { class: 'btn cta', href: p.link, ...(external ? { target: '_blank', rel: 'noopener' } : {}) }, p.button, icon('right', 15)) : null),
      promoArt(p.kind));
  });
  const track = h('div', { class: 'promo-track' }, slides);
  const dots = h('div', { class: 'promo-dots' }, promos.map((_, i) => h('button', { 'aria-label': `Banner ${i + 1}`, onclick: () => go(i, true) }, h('i'))));
  const nav = promos.length > 1
    ? h('div', { class: 'promo-nav' },
        h('button', { 'aria-label': 'Previous', onclick: () => go(idx - 1, true) }, icon('left', 16)),
        h('button', { 'aria-label': 'Next', onclick: () => go(idx + 1, true) }, icon('right', 16)))
    : null;
  const slider = h('div', { class: 'promo', style: `--promo-ms:${PROMO_MS}ms` }, track, promos.length > 1 ? dots : null, nav);

  function go(i, manual) {
    idx = (i + promos.length) % promos.length;
    track.style.transform = `translateX(-${idx * 100}%)`;
    slides.forEach((s, j) => s.classList.toggle('on', j === idx));
    [...dots.children].forEach((d, j) => {
      d.classList.remove('on');
      if (j === idx) { void d.offsetWidth; d.classList.add('on'); } // restart the progress bar
    });
    if (manual) start();
  }
  function start() {
    clearInterval(promoTimer);
    slider.classList.remove('paused');
    if (promos.length > 1) promoTimer = setInterval(() => { if (!document.hidden) go(idx + 1); }, PROMO_MS);
  }
  slider.addEventListener('mouseenter', () => { clearInterval(promoTimer); slider.classList.add('paused'); });
  slider.addEventListener('mouseleave', () => go(idx, true));

  // swipe on touch screens
  let x0 = null;
  slider.addEventListener('pointerdown', e => { if (e.pointerType !== 'mouse') x0 = e.clientX; });
  slider.addEventListener('pointerup', e => {
    if (x0 === null) return;
    const dx = e.clientX - x0; x0 = null;
    if (Math.abs(dx) > 40) go(idx + (dx < 0 ? 1 : -1), true);
  });

  const first = settings.rent
    ? h('a', { class: 'offer rentc', href: '#rent' },
        h('div', {}, h('div', { class: 'o-top' }, h('span', { class: 'o-ic' }, icon('calendar', 18)), h('h3', {}, 'Rent a number'), h('span', { class: 'new-pill' }, 'New')),
          h('p', { style: 'margin-top:6px' }, 'Keep one number for 1–30 days. Every SMS in one place.')),
        h('span', { class: 'go' }, 'Rent now', icon('right', 14)))
    : h('a', { class: 'offer gold', href: '#buy' },
        h('div', {}, h('div', { class: 'o-top' }, goldBadge(), h('h3', {}, 'Gold partners')),
          h('p', { style: 'margin-top:6px' }, 'Best delivery rate on Provider A.')),
        h('span', { class: 'go' }, 'Choose Gold', icon('right', 14)));
  const side = h('div', { class: 'promo-side' }, first,
    h('a', { class: 'offer dark', href: '#wallet' },
      h('div', {}, h('div', { class: 'o-top' }, h('span', { class: 'o-ic' }, icon('wallet', 18)), h('p', {}, 'Your balance')),
        h('div', { class: 'bal', id: 'offer-balance' }, money(me.balance))),
      h('div', { class: 'o-row' }, h('span', { class: 'go' }, 'Top up now', icon('right', 14)),
        h('span', { class: 'o-chips' }, (settings.paymentMethods || []).slice(0, 2).map(m => h('span', {}, m.split(' ')[0]))))));

  wrap.replaceChildren(slider, side);
  go(0);
  start();
}

// ======================================================================= events
window.addEventListener('hashchange', route);
// ---- currency switcher (display only; money is always stored in the site currency)
const CUR_NAMES = { PKR: 'Pakistani rupee', USD: 'US dollar', USDT: 'Tether (USDT)', EUR: 'Euro', INR: 'Indian rupee', AED: 'UAE dirham', GBP: 'British pound', SAR: 'Saudi riyal' };
const CUR_FLAGS = { PKR: 'pk', USD: 'us', EUR: 'eu', INR: 'in', AED: 'ae', GBP: 'gb', SAR: 'sa' };

function curIcon(code) {
  return CUR_FLAGS[code] ? flag(CUR_FLAGS[code], code, 'xs') : h('span', { class: 'cur-coin' }, '₮');
}

function renderCurrencyMenu() {
  const list = settings.currencies || [];
  const cur = displayCode();
  $('cur-label').textContent = cur;
  $('cur-select').classList.toggle('hidden', list.length < 2);
  $('cur-menu').replaceChildren(
    h('div', { class: 'pm-head' }, 'Show prices in'),
    ...list.map(c => h('button', { class: `cur-item ${c.code === cur ? 'active' : ''}`, role: 'option', onclick: () => chooseCurrency(c.code) },
      curIcon(c.code),
      h('span', { class: 'cur-txt' }, h('b', {}, c.code), h('small', {}, CUR_NAMES[c.code] || c.code)),
      c.code === cur ? icon('check', 14) : null)));
}

async function chooseCurrency(code) {
  chosenCurrency = code;
  try { localStorage.setItem('currency', code); } catch { /* private mode */ }
  closeCurMenu();
  await loadMe();             // balance, banner and menu in the new currency
  renderActive();
  if (offers.length && selected) renderOffers();
  if (mailServices.length) renderEmailServices();
  if (mailSelected) selectMailService(mailSelected);
  route();                    // re-draw the page you are on (dashboard stats, history, wallet...)
  toast(`Prices now shown in ${code}`, 'success');
}

function closeCurMenu() {
  $('cur-menu').classList.add('hidden');
  $('cur-btn').setAttribute('aria-expanded', 'false');
  $('cur-select').classList.remove('open');
}

$('cur-btn').addEventListener('click', e => {
  e.stopPropagation();
  const open = $('cur-menu').classList.toggle('hidden') === false;
  $('cur-btn').setAttribute('aria-expanded', String(open));
  $('cur-select').classList.toggle('open', open);
});
document.addEventListener('click', e => { if (!e.target.closest('#cur-select')) closeCurMenu(); });

$('user-menu-btn').addEventListener('click', e => { e.stopPropagation(); $('user-menu').classList.toggle('hidden'); });
document.addEventListener('click', e => { if (!e.target.closest('#user-menu')) $('user-menu').classList.add('hidden'); });
document.addEventListener('keydown', e => { if (e.key === 'Escape') $('user-menu').classList.add('hidden'); });
$('logout').addEventListener('click', logout);

$$('#rank button').forEach(b => b.addEventListener('click', () => {
  if (rank === b.dataset.rank) return;
  rank = b.dataset.rank;
  $$('#rank button').forEach(x => x.classList.toggle('active', x === b));
  loadOffers();
}));
$('service-search').addEventListener('input', renderServices);
$('email-search').addEventListener('input', renderEmailServices);
$('email-more').addEventListener('click', () => { mailShowAll = !mailShowAll; renderEmailServices(); });
$('email-back').addEventListener('click', () => {
  mailSelected = null; setEmailStep(1);
  $('email-domain-step').classList.add('hidden'); $('email-service-step').classList.remove('hidden');
});
$('prov-current').addEventListener('click', e => {
  e.stopPropagation();
  const open = $('prov-menu').classList.toggle('hidden') === false;
  $('prov-current').setAttribute('aria-expanded', String(open));
  $('prov-select').classList.toggle('open', open);
});
document.addEventListener('click', e => { if (!e.target.closest('#prov-select')) closeProvMenu(); });
document.addEventListener('keydown', e => { if (e.key === 'Escape') closeProvMenu(); });
$('more-services').addEventListener('click', () => {
  showAll = !showAll;
  renderPopular(); renderServices();
  if (showAll) $('services').scrollIntoView({ behavior: 'smooth', block: 'start' });
});
$('country-search').addEventListener('input', renderOffers);
$('change-service').addEventListener('click', () => {
  selected = null;
  setStep(1);
  $('country-step').classList.add('hidden');
  $('service-step').classList.remove('hidden');
});
$('hist-filter').addEventListener('change', renderHistory);
$$('#wallet-tabs .tab').forEach(t => t.addEventListener('click', () => {
  $$('#wallet-tabs .tab').forEach(x => x.classList.toggle('active', x === t));
  $('w-deposits').classList.toggle('hidden', t.dataset.wtab !== 'deposits');
  $('w-transactions').classList.toggle('hidden', t.dataset.wtab !== 'transactions');
}));
$('name-form').addEventListener('submit', async e => {
  e.preventDefault();
  try {
    await api('/me/profile', Object.fromEntries(new FormData(e.target)));
    await loadMe();
    toast('Name updated', 'success');
  } catch (err) { toast(err.message, 'error'); }
});
$('pw-form').addEventListener('submit', async e => {
  e.preventDefault();
  try {
    await api('/auth/password', Object.fromEntries(new FormData(e.target)));
    e.target.reset();
    toast('Password changed', 'success');
  } catch (err) { toast(err.message, 'error'); }
});

// ======================================================================= start
// ======================================================================= footer
function renderFooter() {
  $('foot-year').textContent = new Date().getFullYear();

  // Popular services: open the buy page with that service picked
  const pop = [['wa', 'WhatsApp'], ['tg', 'Telegram'], ['go', 'Google'], ['fb', 'Facebook'], ['ig', 'Instagram'], ['lf', 'TikTok'], ['ds', 'Discord'], ['tw', 'Twitter / X']];
  $('foot-svcs').replaceChildren(...pop.map(([code, name]) => h('a', {
    href: '#buy', title: `Buy a ${name} number`,
    onclick: () => { const s = services.find(x => x.code === code); if (s) setTimeout(() => selectService(s), 120); },
  }, serviceIcon(code, name, 'xs'), h('span', {}, name))));

  const sup = settings.support || {};
  const links = [];
  if (sup.whatsapp) links.push(['message', 'WhatsApp', `https://wa.me/${sup.whatsapp}`]);
  if (sup.telegram) links.push(['send', 'Telegram', `https://t.me/${sup.telegram}`]);
  if (sup.email) links.push(['mail', sup.email, `mailto:${sup.email}`]);
  $('foot-contacts').replaceChildren(...links.map(([ic, label, href]) => h('a', { href, target: '_blank', rel: 'noopener' }, icon(ic, 15), label)));

  $('foot-pay').replaceChildren(...(settings.paymentMethods || []).map(m => h('span', { class: 'pay-chip' }, m)));
  document.querySelector('.foot-pay').classList.toggle('hidden', !(settings.paymentMethods || []).length);

  $('to-top').onclick = () => window.scrollTo({ top: 0, behavior: 'smooth' });
}

await loadMe();
renderFooter();
$("rent-country").addEventListener("click", pickRentCountry);
// code sound on/off in the account menu (on by default)
function paintSound() { $('sound-toggle').replaceChildren(icon('message', 16), ` Code sound: ${soundOn() ? 'On' : 'Off'}`); }
paintSound();
$('sound-toggle').addEventListener('click', e => { e.stopPropagation(); setSound(!soundOn()); paintSound(); if (soundOn()) codeChime(true); });
$("rent-search").addEventListener("input", () => { if (rentState.data) renderRent(); });
ensureServer();
renderServerTabs();
renderProvStrip();
renderPromos();
loadServices();
await loadActive();
route();
setInterval(tickTimers, 1000);
(async function poll() {
  try { await loadActive(); } catch { /* keep polling */ }
  setTimeout(poll, active.length ? 4000 : 20000);
})();
setInterval(() => loadMe().catch(() => {}), 30000);
