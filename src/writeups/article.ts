/**
 * Progressive enhancement for the pre-rendered writeup pages (articles + 404).
 * Every page is fully readable without this script; it only adds:
 * copy-to-clipboard, an image lightbox, and active-section TOC highlighting.
 */
import '../index.css';
import './article.css';

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // Fallback for non-secure contexts / older browsers
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  }
}

function setupCopyButtons() {
  const live = document.createElement('div');
  live.className = 'wu-sr-only';
  live.setAttribute('aria-live', 'polite');
  document.body.appendChild(live);

  document.querySelectorAll<HTMLButtonElement>('.wu-copy').forEach(btn => {
    btn.addEventListener('click', async () => {
      const code = btn.closest('.wu-code')?.querySelector('code');
      if (!code) return;
      const ok = await copyText(code.textContent ?? '');
      btn.textContent = ok ? 'COPIED ✓' : 'FAILED';
      btn.dataset.state = ok ? 'ok' : 'err';
      live.textContent = ok ? 'Code copied to clipboard' : 'Copy failed';
      window.setTimeout(() => {
        btn.textContent = 'COPY';
        delete btn.dataset.state;
      }, 2000);
    });
  });
}

function setupLightbox() {
  const links = document.querySelectorAll<HTMLAnchorElement>('a.wu-zoom');
  if (!links.length || typeof HTMLDialogElement === 'undefined') return;

  const dialog = document.createElement('dialog');
  dialog.className = 'wu-lightbox';
  dialog.setAttribute('aria-label', 'Image viewer');
  dialog.innerHTML =
    '<button type="button" class="wu-lightbox-close" aria-label="Close image viewer">[ ESC ] CLOSE</button>' +
    '<img alt=""><p class="wu-lightbox-caption"></p>';
  document.body.appendChild(dialog);
  const img = dialog.querySelector('img')!;
  const caption = dialog.querySelector('p')!;

  dialog.querySelector('button')!.addEventListener('click', () => dialog.close());
  dialog.addEventListener('click', e => {
    if (e.target === dialog) dialog.close();
  });

  links.forEach(link => {
    link.addEventListener('click', e => {
      if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return; // allow open-in-new-tab
      e.preventDefault();
      const thumb = link.querySelector('img');
      img.src = link.href;
      img.alt = thumb?.alt ?? '';
      caption.textContent = link.closest('figure')?.querySelector('figcaption')?.textContent ?? thumb?.alt ?? '';
      dialog.showModal();
    });
  });
}

function setupTocHighlight() {
  const tocLinks = [...document.querySelectorAll<HTMLAnchorElement>('.wu-toc a[href^="#"]')];
  if (!tocLinks.length || !('IntersectionObserver' in window)) return;
  const byId = new Map(tocLinks.map(a => [decodeURIComponent(a.hash.slice(1)), a]));
  const headings = [...byId.keys()].map(id => document.getElementById(id)).filter((h): h is HTMLElement => Boolean(h));
  const visible = new Set<string>();

  const update = () => {
    const current = headings.find(h => visible.has(h.id)) ?? null;
    if (!current) return;
    tocLinks.forEach(a => a.removeAttribute('aria-current'));
    byId.get(current.id)?.setAttribute('aria-current', 'location');
  };

  const io = new IntersectionObserver(
    entries => {
      entries.forEach(en => (en.isIntersecting ? visible.add(en.target.id) : visible.delete(en.target.id)));
      update();
    },
    { rootMargin: '0px 0px -70% 0px' },
  );
  headings.forEach(h => io.observe(h));
}

function fill404Path() {
  const el = document.querySelector('[data-404-path]');
  if (el) el.textContent = window.location.pathname;
}

function init() {
  setupCopyButtons();
  setupLightbox();
  setupTocHighlight();
  fill404Path();
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
else init();
