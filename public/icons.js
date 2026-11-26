// Service logos and country flags.
// - Flags: flagcdn.com (free flag images by ISO code)
// - Service logos: the service's own website icon, for popular services we know the domain of.
//   Everything else gets a neat letter badge.
import { h, icon } from '/common.js';

const SERVICE_DOMAINS = {
  wa: 'whatsapp.com', tg: 'telegram.org', go: 'google.com', fb: 'facebook.com', ig: 'instagram.com',
  tw: 'x.com', ds: 'discord.com', lf: 'tiktok.com', tks: 'tiktok.com', am: 'amazon.com', mm: 'microsoft.com',
  wx: 'apple.com', ub: 'uber.com', nf: 'netflix.com', ts: 'paypal.com', oi: 'tinder.com', vi: 'viber.com',
  wb: 'wechat.com', me: 'line.me', kt: 'kakaocorp.com', fu: 'snapchat.com', tn: 'linkedin.com', mb: 'yahoo.com',
  dr: 'openai.com', acz: 'claude.ai', bnn: 'binance.com', uk: 'airbnb.com', mt: 'steampowered.com',
  alj: 'spotify.com', ka: 'shopee.com', dl: 'lazada.com', jg: 'grab.com', ls: 'careem.com', nz: 'foodpanda.com',
  ab: 'alibaba.com', hx: 'aliexpress.com', dh: 'ebay.com', nv: 'naver.com', bw: 'signal.org', vz: 'hinge.co',
  aii: 'hinge.co', mo: 'bumble.com', mj: 'zalo.me', im: 'imo.im', tl: 'truecaller.com', sn: 'olx.com',
  tx: 'bolt.eu', rl: 'indrive.com', ni: 'gojek.com', xd: 'tokopedia.com', ew: 'nike.com', wr: 'walmart.com',
  ep: 'temu.com', aez: 'shein.com', bz: 'blizzard.com', hb: 'twitch.tv', bnl: 'reddit.com', dp: 'proton.me',
  gf: 'voice.google.com', gmsg: 'messages.google.com', ght: 'chat.google.com',
};

/** Services we have a real logo for, in rough popularity order */
export const ICON_CODES = Object.keys(SERVICE_DOMAINS);

export const POPULAR = ['wa', 'tg', 'go', 'fb', 'ig', 'lf', 'tw', 'ds', 'dr', 'am', 'mm', 'wx', 'oi', 'fu', 'ts', 'bnn'];

function hue(str) {
  let x = 0;
  for (const ch of String(str)) x = (x * 31 + ch.charCodeAt(0)) % 360;
  return x;
}

function letterBadge(name, code, cls) {
  const hh = hue(code || name);
  return h('span', {
    class: `${cls} letter`,
    style: `background:hsl(${hh} 45% 94%);color:hsl(${hh} 40% 32%)`,
  }, String(name || '?').replace(/[^\p{L}\p{N}]/gu, '').slice(0, 1).toUpperCase() || '?');
}

export function serviceIcon(code, name, size = '') {
  const cls = `svc-icon ${size}`;
  const domain = SERVICE_DOMAINS[code];
  if (!domain) return letterBadge(name, code, cls);
  const img = h('img', {
    class: cls, alt: '', loading: 'lazy', referrerpolicy: 'no-referrer',
    src: `https://www.google.com/s2/favicons?domain=${domain}&sz=64`,
  });
  img.addEventListener('error', () => img.replaceWith(letterBadge(name, code, cls)), { once: true });
  return img;
}

export function flag(iso, name, size = '') {
  const cls = `flag ${size}`;
  const none = () => h('span', { class: `${cls} flag-none`, title: name || '' }, icon('globe', 16));
  if (!iso) return none();
  const img = h('img', {
    class: cls, alt: '', loading: 'lazy', referrerpolicy: 'no-referrer',
    src: `https://flagcdn.com/w40/${iso}.png`, srcset: `https://flagcdn.com/w80/${iso}.png 2x`,
  });
  img.addEventListener('error', () => img.replaceWith(none()), { once: true });
  return img;
}

export function goldBadge(label = 'GOLD') {
  return h('span', { class: 'rank gold' }, icon('star', 11), label);
}
