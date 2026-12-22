// venicode docs — copy buttons, the menu on small screens, and marking the
// section being read. Every page works without this file.
document.documentElement.classList.add('js');

for (const block of document.querySelectorAll('.code:not(.output)')) {
  if (!navigator.clipboard) break;
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'copy-button';
  button.textContent = 'Copy';
  button.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(block.querySelector('code').textContent);
      button.textContent = 'Copied';
    } catch {
      button.textContent = 'Press Ctrl+C';
    }
    setTimeout(() => { button.textContent = 'Copy'; }, 1600);
  });
  block.append(button);
}

const menu = document.getElementById('docs-menu');
const menuButton = document.querySelector('.menu-button');
menuButton.addEventListener('click', () => {
  const open = menu.classList.toggle('open');
  menuButton.setAttribute('aria-expanded', String(open));
});

const links = [...document.querySelectorAll('.docs-toc a')];
const heads = links.map((a) => document.getElementById(a.hash.slice(1)));
function mark() {
  if (links.length === 0) return;
  let on = 0;
  heads.forEach((h, i) => { if (h.getBoundingClientRect().top < 140) on = i; });
  if (scrollY + innerHeight >= document.documentElement.scrollHeight - 4) on = links.length - 1;
  links.forEach((a, i) => { if (i === on) a.setAttribute('aria-current', 'true'); else a.removeAttribute('aria-current'); });
}
addEventListener('scroll', mark, { passive: true });
mark();
