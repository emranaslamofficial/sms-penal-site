import { api, h, icon, hydrateIcons, money, setCurrency, toast, dateTime, busy, modal, badge, logout, initThemeToggles } from '/common.js';
import { serviceIcon, flag } from '/icons.js';

const $ = id => document.getElementById(id);
const $$ = sel => [...document.querySelectorAll(sel)];
hydrateIcons();
initThemeToggles();
const filters = { deposits: 'pending', orders: '', users: '' };

const me = await api('/me');
if (me.user.role !== 'admin') location.href = '/app';
setCurrency(me.settings.currency);
$('site-name').textContent = me.settings.siteName;
$('logout').addEventListener('click', logout);

function emptyState(ic, title, text) {
  return h('div', { class: 'empty' }, h('div', { class: 'art' }, icon(ic, 28, 1.8)), h('b', {}, title), text);
}

function table(headers, rows, empty) {
  if (!rows.length) return typeof empty === 'string' ? emptyState('inbox', empty, '') : empty;
  for (const tr of rows) [...tr.children].forEach((td, i) => { td.dataset.label = headers[i] || ''; });
  return h('table', { class: 'resp' }, h('thead', {}, h('tr', {}, headers.map(x => h('th', {}, x)))), h('tbody', {}, rows));
}

function action(label, cls, fn) {
  const b = h('button', { class: `btn sm ${cls}` }, label);
  b.addEventListener('click', busy(b, fn));
  return b;
}

// ---------------------------------------------------------------- stats
async function loadStats() {
  const s = await api('/admin/stats');
  $('mock-notice').classList.toggle('hidden', !s.mock);
  $('side-provider').textContent = s.providerBalance != null ? `$${s.providerBalance.toFixed(2)}` : 'Error';
  $('nav-pending').textContent = s.pendingDeposits;
  $('nav-pending').classList.toggle('hidden', !s.pendingDeposits);
  const profit = x => x.sales - Math.round(x.cost * s.usdRate * 100);
  const stat = (label, value, foot, ic, tone = '', feature = false) =>
    h('div', { class: `card stat ${feature ? 'feature' : ''}` },
      h('div', { class: 'top' }, h('span', { class: `chip ${tone}` }, icon(ic, 20)), h('div', { class: 'label' }, label)),
      h('div', { class: 'value' }, value), h('div', { class: 'foot' }, foot));
  $('stats').replaceChildren(
    stat('SMSBower wallet', s.providerBalance != null ? `$${s.providerBalance.toFixed(2)}` : 'Error', s.providerError || 'Numbers are paid from here', 'wallet', '', true),
    stat('Today sales', money(s.today.sales), `${s.today.orders} orders · profit ≈ ${money(profit(s.today))}`, 'chart', 'tone-green'),
    stat('All-time sales', money(s.allTime.sales), `${s.allTime.orders} orders · profit ≈ ${money(profit(s.allTime))}`, 'trend', 'tone-violet'),
    stat('Pending deposits', String(s.pendingDeposits), 'Waiting for your approval', 'card', 'tone-gold'),
    stat('Users', String(s.users), `Balances held: ${money(s.userBalances)}`, 'users', 'tone-sky'),
    stat('Active orders', String(s.activeOrders), 'Waiting for SMS', 'clock', 'tone-pink'));
}

// ---------------------------------------------------------------- deposits
function depositRows(list) {
  return list.map(d => h('tr', {},
    h('td', { class: 'muted' }, dateTime(d.created_at)), h('td', { class: 'cell' }, d.email), h('td', {}, d.method),
    h('td', { class: 'mono' }, d.txn_ref), h('td', { class: 'num', style: 'font-weight:700' }, money(d.amount)), h('td', {}, badge(d.status)),
    h('td', {}, d.status === 'pending'
      ? h('div', { style: 'display:flex;gap:6px' },
          action('Approve', 'success', async () => {
            if (!confirm(`Approve ${money(d.amount)} for ${d.email}?\nCheck that you actually received this payment (${d.method}, ${d.txn_ref}).`)) return;
            await api(`/admin/deposits/${d.id}/approve`, {});
            toast('Approved, balance added', 'success'); refresh();
          }),
          action('Reject', 'danger', async () => {
            const note = prompt('Reason for rejecting (shown to the user):', 'Payment not received');
            if (note === null) return;
            await api(`/admin/deposits/${d.id}/reject`, { note });
            toast('Rejected'); refresh();
          }))
      : h('span', { class: 'muted small' }, d.admin_note || ''))));
}
const DEP_HEAD = ['Date', 'User', 'Method', 'Transaction ID', 'Amount', 'Status', ''];

async function loadDeposits() {
  const list = await api(`/admin/deposits?status=${filters.deposits}`);
  $('tab-deposits').replaceChildren(table(DEP_HEAD, depositRows(list), emptyState('card', 'No deposits', 'Nothing matches this filter.')));
}

// ---------------------------------------------------------------- orders
function orderRows(list, full) {
  return list.map(o => h('tr', {},
    h('td', { class: 'muted' }, dateTime(o.createdAt)), h('td', {}, o.email),
    h('td', {}, h('span', { class: 'cell' }, serviceIcon(o.service, o.serviceName, 'xs'), o.serviceName)),
    h('td', {}, h('span', { class: 'cell' }, flag(o.iso, o.countryName, 'xs'), o.countryName)),
    full ? h('td', {}, h('span', { class: 'cell' }, o.server || '—', o.partnerId ? h('span', { class: 'muted small' }, '#' + o.partnerId) : null)) : null,
    h('td', { class: 'mono' }, o.phone ? (o.kind === 'email' ? o.phone : '+' + o.phone) : '—'), h('td', { class: 'mono', style: 'color:var(--brand);font-weight:700' }, o.codes.join(', ') || '—'),
    h('td', { class: 'num', style: 'font-weight:600' }, money(o.price)), full ? h('td', { class: 'muted' }, o.costUsd != null ? `$${Number(o.costUsd).toFixed(3)}` : '—') : null,
    h('td', {}, badge(o.status)), full ? h('td', { class: 'muted small wrap' }, o.error || '') : null));
}

async function loadOrders() {
  const list = await api(`/admin/orders?status=${filters.orders}`);
  $('tab-orders').replaceChildren(table(['Date', 'User', 'Service', 'Country', 'Server', 'Number', 'Code', 'Price', 'Cost', 'Status', 'Note'],
    orderRows(list, true), emptyState('list', 'No orders', 'Nothing matches this filter.')));
}

async function loadOverview() {
  const [deps, ords] = await Promise.all([api('/admin/deposits?status=pending'), api('/admin/orders')]);
  $('ov-deposits').replaceChildren(table(DEP_HEAD, depositRows(deps.slice(0, 5)), emptyState('check', 'All caught up', 'No deposits waiting for approval.')));
  $('ov-orders').replaceChildren(table(['Date', 'User', 'Service', 'Country', 'Number', 'Code', 'Price', 'Status'],
    orderRows(ords.slice(0, 8), false), emptyState('list', 'No orders yet', '')));
}

// ---------------------------------------------------------------- providers
async function loadProviders() {
  const d = await api('/admin/providers');
  const modeText = { live: 'Live', mock: 'Mock', not_configured: 'No API key' };
  const bal = (src, label) => {
    const b = d.balances[src] || {};
    return h('div', { class: 'card stat' },
      h('div', { class: 'top' }, h('span', { class: 'chip tone-violet' }, icon('wallet', 20)), h('div', { class: 'label' }, label),
        h('span', { class: `state ${b.mode}` }, modeText[b.mode] || b.mode)),
      h('div', { class: 'value' }, b.balance != null ? '$' + Number(b.balance).toFixed(2) : '—'),
      h('div', { class: 'foot' }, b.error ? 'Error: ' + b.error : b.mode === 'not_configured' ? 'Add the SMS Activate API key in .env or config.php' : 'Wallet balance'));
  };
  const cards = d.providers.map(p => {
    const name = h('input', { value: p.name, maxlength: 30 });
    const tagline = h('input', { value: p.tagline || '', maxlength: 60, placeholder: 'Short line shown under the name' });
    const toggle = h('input', { type: 'checkbox', checked: p.enabled, disabled: !p.connected });
    const save = h('button', { class: 'btn sm primary' }, 'Save');
    save.addEventListener('click', busy(save, async () => { await api(`/admin/providers/${p.id}`, { name: name.value, tagline: tagline.value }); toast('Saved', 'success'); loadProviders(); }));
    toggle.addEventListener('change', async () => {
      try { await api(`/admin/providers/${p.id}`, { enabled: toggle.checked }); toast(toggle.checked ? `${p.name} is on` : `${p.name} is off`, 'success'); loadProviders(); }
      catch (e) { toast(e.message, 'error'); toggle.checked = !toggle.checked; }
    });
    const state = !p.connected ? 'not_configured' : p.enabled ? p.mode : 'off';
    return h('div', { class: 'card prov' },
      h('div', { class: 'top' },
        h('span', { class: 'head-ic' }, icon(p.source === 'smsbower' ? 'zap' : 'globe', 18)),
        h('div', {}, h('h3', {}, p.name), h('div', { class: 'src' }, p.label)),
        h('span', { class: `state ${state}` }, { not_configured: 'No API key', off: 'Off', live: 'Live', mock: 'Mock' }[state])),
      h('div', { class: 'facts' },
        h('div', {}, h('b', {}, String(p.orders)), 'orders'),
        h('div', {}, h('b', {}, p.orders ? Math.round(p.success / p.orders * 100) + '%' : '—'), 'with code')),
      h('label', { style: 'margin:0' }, 'Name shown to users'),
      name,
      h('label', { style: 'margin:0' }, 'Tagline'),
      h('div', { style: 'display:flex;gap:8px' }, tagline, save),
      h('label', { class: 'cell', style: 'margin:0;gap:10px;cursor:pointer' }, h('span', { class: 'switch' }, toggle, h('span')), p.connected ? 'Sell numbers from this server' : 'Needs SMS Activate API key'));
  });
  $('tab-providers').replaceChildren(
    h('div', { class: 'g g-3' }, bal('smsbower', 'SMSBower wallet'), bal('smsactivate', 'SMS Activate wallet'),
      h('div', { class: 'card stat' },
        h('div', { class: 'top' }, h('span', { class: 'chip tone-green' }, icon('percent', 20)), h('div', { class: 'label' }, 'Your margin')),
        h('div', { class: 'value' }, d.margin + '%'),
        h('div', { class: 'foot' }, h('a', { href: '#settings' }, 'Change in Settings →')))),
    h('div', { class: 'prov-grid mt' }, cards));
}

// ---------------------------------------------------------------- users
async function loadUsers() {
  const list = await api(`/admin/users?q=${encodeURIComponent(filters.users)}`);
  $('tab-users').replaceChildren(table(['User', 'Role', 'Balance', 'Orders', 'Joined', ''],
    list.map(u => h('tr', {},
      h('td', {}, h('span', { class: 'cell' }, h('span', { class: 'avatar', style: 'width:32px;height:32px;font-size:13px' }, (u.name || u.email).slice(0, 1).toUpperCase()),
        h('span', {}, u.name || '—', h('div', { class: 'muted small', style: 'font-weight:500' }, u.email)))),
      h('td', {}, h('span', { class: `badge ${u.role === 'admin' ? 'purchase' : ''}` }, u.role), u.banned ? h('span', { class: 'badge rejected', style: 'margin-left:6px' }, 'banned') : null),
      h('td', { class: 'num', style: 'font-weight:700' }, money(u.balance)), h('td', {}, u.orders), h('td', { class: 'muted' }, dateTime(u.created_at)),
      h('td', {}, h('div', { style: 'display:flex;gap:6px' },
        h('button', { class: 'btn sm', onclick: () => adjustBalance(u) }, icon('wallet', 14), 'Adjust balance'),
        u.role !== 'admin' ? action(u.banned ? 'Unban' : 'Ban', u.banned ? '' : 'danger', async () => {
          if (!confirm(`${u.banned ? 'Unban' : 'Ban'} ${u.email}?`)) return;
          await api(`/admin/users/${u.id}/ban`, { banned: !u.banned });
          refresh();
        }) : null)))),
    emptyState('users', 'No users found', '')));
}

function adjustBalance(u) {
  const form = h('form', {},
    h('div', { class: 'info' }, `${u.email} · current balance ${money(u.balance)}. Use a negative number to subtract.`),
    h('label', {}, `Amount (${me.settings.currency})`), h('input', { name: 'amount', type: 'number', step: '0.01', required: true }),
    h('label', {}, 'Note'), h('input', { name: 'note', maxlength: 200, value: 'Admin adjustment' }),
    h('div', { style: 'height:18px' }));
  const btn = h('button', { class: 'btn primary lg block', type: 'submit' }, 'Save');
  form.append(btn);
  const close = modal('Adjust balance', form);
  form.addEventListener('submit', e => {
    e.preventDefault();
    busy(btn, async () => {
      await api(`/admin/users/${u.id}/adjust`, Object.fromEntries(new FormData(form)));
      close(); toast('Balance updated', 'success'); refresh();
    })();
  });
}

// ---------------------------------------------------------------- settings
const GROUPS = [
  ['General', 'home', [
    ['site_name', 'Site name', 'text'],
    ['announcement', 'Announcement banner (shown to all users, leave empty to hide)', 'text'],
    ['promo_banners', 'Dashboard promo slider: one banner per line → Title | Subtitle | Button | Link (#buy, #wallet, #help)', 'textarea'],
  ]],
  ['Pricing', 'coin', [
    ['currency', 'Currency code (shown to users)', 'text'],
    ['usd_rate', '1 USD = ? in your currency', 'number'],
    ['margin_percent', 'Profit margin % added to the provider price', 'number'],
    ['rent_enabled', 'Rental numbers (1 to 30 days)', 'onoff', ['On: users can rent numbers (SMS Activate)', 'Off: hide the Rent Number page']],
    ['currency_auto', 'Exchange rates for the currency switcher', 'fx'],
    ['currency_rates', 'Display currencies, one per line: CODE=rate (1 unit = ? in your currency), e.g. USD=280', 'textarea'],
  ]],
  ['Payments', 'card', [
    ['min_deposit', 'Minimum deposit', 'number'],
    ['payment_methods', 'Payment methods (comma separated)', 'text'],
    ['payment_instructions', 'Payment instructions shown to users', 'textarea'],
  ]],
  ['Email & sign-up', 'mail', [
    ['email_verify', 'Confirm new accounts with an email code', 'onoff', ['On: new users enter a 6-digit code from their email', 'Off: new users log in right away']],
    ['_mail_test', 'Check that emails arrive (codes and password resets)', 'mailtest'],
  ]],
  ['Support contacts', 'message', [
    ['support_whatsapp', 'WhatsApp number (with country code, e.g. 923001234567)', 'text'],
    ['support_telegram', 'Telegram username (without @)', 'text'],
    ['support_email', 'Support email', 'text'],
  ]],
];

/** "Send test email" to the admin's own address */
function mailTest() {
  const btn = h('button', { class: 'btn sm', type: 'button' }, icon('send', 14), 'Send test email');
  btn.addEventListener('click', busy(btn, async () => {
    const r = await api('/admin/mail/test', {});
    toast(`Test email sent to ${r.to}. Check the inbox (and Spam).`, 'success');
  }));
  return h('div', { class: 'mail-test' }, h('span', { class: 'muted small' }, icon('mail', 13), ' Sends a sample code email to your admin address'), btn);
}

/** Auto / manual exchange rates, last update time and an "update now" button */
function fxControl(s) {
  const when = s.currency_rates_updated ? dateTime(Number(s.currency_rates_updated)) : 'never';
  const sel = h('select', { name: 'currency_auto' },
    h('option', { value: '1', selected: s.currency_auto !== '0' }, 'Automatic (updates every 6 hours)'),
    h('option', { value: '0', selected: s.currency_auto === '0' }, 'Manual (I type the rates below)'));
  const now = h('button', { class: 'btn sm', type: 'button' }, icon('refresh', 14), 'Update rates now');
  now.addEventListener('click', busy(now, async () => {
    const r = await api('/admin/fx/refresh', {});
    toast(`Rates updated: ${r.updated.join(', ')}`, 'success');
    loadSettings();
  }));
  return h('div', {},
    sel,
    h('div', { class: 'fx-row' }, h('span', { class: 'muted small' }, icon('clock', 13), ` Last updated: ${when}`), now));
}

async function loadSettings() {
  const s = await api('/admin/settings');
  const form = h('form', {},
    h('div', { class: 'g g-2' }, GROUPS.map(([title, ic, fields]) =>
      h('div', {},
        h('div', { class: 'card-head', style: 'margin-bottom:4px' }, h('span', { class: 'head-ic' }, icon(ic, 18)), h('h2', {}, title)),
        fields.map(([key, label, type, opts]) => [
          h('label', {}, label),
          type === 'fx' ? fxControl(s)
            : type === 'mailtest' ? mailTest()
            : type === 'onoff' ? h('select', { name: key },
                h('option', { value: '1', selected: s[key] !== '0' }, opts?.[0] || 'On'),
                h('option', { value: '0', selected: s[key] === '0' }, opts?.[1] || 'Off'))
            : type === 'textarea' ? h('textarea', { name: key }, s[key] || '')
            : h('input', { name: key, type, step: type === 'number' ? 'any' : null, value: s[key] || '' }),
        ])))),
    h('div', { class: 'info', style: 'margin-top:22px' }, 'Example: SMSBower price $0.10, rate 280, margin 30% → users pay 0.10 × 1.30 × 280 = 36.40'));
  const btn = h('button', { class: 'btn primary lg', type: 'submit', style: 'margin-top:18px' }, icon('check', 16), 'Save settings');
  form.append(btn);
  form.addEventListener('submit', e => {
    e.preventDefault();
    busy(btn, async () => {
      const saved = await api('/admin/settings', Object.fromEntries(new FormData(form)));
      setCurrency(saved.currency);
      toast('Settings saved', 'success');
    })();
  });
  $('tab-settings').replaceChildren(form);
}

// ---------------------------------------------------------------- routing
const PAGES = {
  overview: { title: 'Overview', sub: 'Sales, deposits and your SMSBower wallet', load: loadOverview },
  deposits: { title: 'Deposits', sub: 'Approve payments to add user balance', load: loadDeposits },
  orders: { title: 'Orders', sub: 'Every number sold', load: loadOrders },
  providers: { title: 'Providers', sub: 'Number sources, their wallets and names', load: loadProviders },
  users: { title: 'Users', sub: 'Accounts and balances', load: loadUsers },
  settings: { title: 'Settings', sub: 'Pricing, payments and support', load: loadSettings },
};
let current = 'overview';

function filterControl() {
  const box = $('filter-box');
  if (current === 'deposits' || current === 'orders') {
    const opts = current === 'deposits'
      ? [['pending', 'Pending'], ['approved', 'Approved'], ['rejected', 'Rejected'], ['all', 'All']]
      : [['', 'All statuses'], ['waiting', 'Waiting'], ['received', 'Received'], ['completed', 'Completed'], ['cancelled', 'Cancelled'], ['expired', 'Expired'], ['failed', 'Failed']];
    const sel = h('select', { style: 'width:auto' }, opts.map(([v, l]) => h('option', { value: v, selected: filters[current] === v }, l)));
    sel.addEventListener('change', () => { filters[current] = sel.value; refresh(); });
    box.replaceChildren(sel);
  } else if (current === 'users') {
    const inp = h('input', { placeholder: 'Search email or name', value: filters.users, style: 'width:240px' });
    let t;
    inp.addEventListener('input', () => { clearTimeout(t); t = setTimeout(() => { filters.users = inp.value; loadUsers(); }, 300); });
    box.replaceChildren(h('div', { class: 'search' }, icon('search', 17), inp));
  } else box.replaceChildren();
}

function route() {
  current = PAGES[location.hash.slice(1)] ? location.hash.slice(1) : 'overview';
  $$('[data-page]').forEach(s => s.classList.toggle('hidden', s.dataset.page !== current));
  $$('[data-nav]').forEach(a => a.classList.toggle('active', a.dataset.nav === current));
  $('page-title').textContent = PAGES[current].title;
  $('page-sub').textContent = PAGES[current].sub;
  filterControl();
  refresh();
}

function refresh() {
  loadStats().catch(e => toast(e.message, 'error'));
  PAGES[current].load().catch(e => toast(e.message, 'error'));
}

window.addEventListener('hashchange', route);
route();
setInterval(() => { if (current !== 'settings') refresh(); }, 30000);
