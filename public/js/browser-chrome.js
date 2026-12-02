/** Overlay, progress bar and padlock shared by the three Browser-mode engines. */
export function browserChrome({ stage, overlay, overlayTitle, overlayMessage, loadBar, urlLock }) {
  return {
    showOverlay(title, message) {
      overlayTitle.textContent = title;
      overlayMessage.textContent = message;
      overlay.hidden = false;
      stage.dataset.state = 'empty';
    },

    startLoading() {
      loadBar.style.opacity = '1';
      loadBar.style.width = '18%';
      requestAnimationFrame(() => { loadBar.style.width = '72%'; });
    },

    finishLoading() {
      loadBar.style.width = '100%';
      setTimeout(() => { loadBar.style.opacity = '0'; loadBar.style.width = '0'; }, 260);
    },

    setLock(url) {
      try { urlLock.classList.toggle('secure', new URL(url).protocol === 'https:'); }
      catch { urlLock.classList.remove('secure'); }
    },
  };
}

export function hostOf(url) {
  try { return new URL(url).host; } catch { return url || ''; }
}
