// venicode — the page: reveal on scroll, the pinned tier list, download buttons.
// Works without WebGL; the stage is decoration on top of this.
const root = document.documentElement;
root.classList.add('js');

// ------------------------------------------------------------ downloads
// Fill these in when the first release is on GitHub Releases. Until then each
// button says "soon" instead of linking to a page that does not exist.
const DOWNLOADS = {
  mac: '',
  win: '',
  linux: '',
};
const NPM_PUBLISHED = false;

function platform() {
  const p = (navigator.userAgentData?.platform || navigator.platform || '').toLowerCase();
  if (p.includes('mac')) return 'mac';
  if (p.includes('win')) return 'win';
  if (p.includes('linux')) return 'linux';
  return '';
}

const mine = platform();
for (const el of document.querySelectorAll('[data-dl]')) {
  const kind = el.dataset.dl;
  const state = el.querySelector('.state');
  if (kind === 'npm') {
    state.textContent = NPM_PUBLISHED ? 'on npm' : 'soon';
    continue;
  }
  const url = DOWNLOADS[kind];
  if (url) {
    el.href = url;
    state.textContent = 'Download';
  } else {
    el.setAttribute('aria-disabled', 'true');
    el.removeAttribute('href');
    state.textContent = 'soon';
  }
  if (kind === mine) el.classList.add('mine');
}

// ------------------------------------------------------------ reveal
const io = new IntersectionObserver((entries) => {
  for (const e of entries) if (e.isIntersecting) e.target.classList.add('seen');
}, { threshold: 0.15 });
for (const el of document.querySelectorAll('.panel')) io.observe(el);

// ------------------------------------------------------------ unmask
// The approval prompt answers, and the mask on the stage with it.
const card = document.querySelector('.diff-card');
const verdict = card?.querySelector('.verdict');
const SAYS = {
  1: 'Written. If you change your mind: /undo.',
  '-1': 'Refused. The file was not touched.',
  0: 'Try it. What do you say?',
};
function answer(value) {
  card.dataset.answer = value;
  verdict.textContent = SAYS[value];
  for (const b of card.querySelectorAll('[data-answer]')) b.setAttribute('aria-pressed', String(Number(b.dataset.answer) === value));
  dispatchEvent(new CustomEvent('venicode:answer', { detail: value }));
}
if (card) {
  for (const b of card.querySelectorAll('button[data-answer]')) {
    b.onclick = () => answer(card.dataset.answer === b.dataset.answer ? 0 : Number(b.dataset.answer));
  }
  // The mask goes back to its place when the section leaves the screen.
  new IntersectionObserver(([e]) => { if (!e.isIntersecting) answer(0); }).observe(card);
}

// ------------------------------------------------------------ tiers
// The section is tall and its content is pinned; scroll steps through the
// four tiers, and the stage follows the same steps.
const tiers = document.querySelector('.tiers');
const items = [...document.querySelectorAll('.tier-list li')];
function stepTiers() {
  if (!tiers) return;
  const r = tiers.getBoundingClientRect();
  const run = Math.max(1, tiers.offsetHeight - innerHeight);
  const p = Math.min(0.999, Math.max(0, -r.top / run));
  const on = Math.floor(p * items.length);
  items.forEach((li, i) => li.classList.toggle('on', i === on));
  tiers.dataset.on = items[on]?.dataset.tier || '';
}
addEventListener('scroll', stepTiers, { passive: true });
addEventListener('resize', stepTiers);
stepTiers();
