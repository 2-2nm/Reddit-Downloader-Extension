(() => {
  const PROCESSED_ATTR = 'data-rmd-injected';

  const SHADOW_CSS = `
    .rmd-download-btn {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 6px 12px;
      margin-left: 6px;
      border-radius: 9999px;
      border: 1px solid rgba(255, 69, 0, 0.3);
      background: rgba(255, 69, 0, 0.1);
      color: #ff4500;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      font-size: 12px;
      font-weight: 600;
      line-height: 1;
      cursor: pointer;
      transition: background-color 0.15s ease, border-color 0.15s ease, transform 0.1s ease;
      vertical-align: middle;
    }
    .rmd-download-btn:hover {
      background: rgba(255, 69, 0, 0.2);
      border-color: rgba(255, 69, 0, 0.55);
    }
    .rmd-download-btn.rmd-loading { opacity: 0.75; cursor: wait; }
    .rmd-download-btn.rmd-success {
      background: rgba(16, 185, 129, 0.16);
      border-color: rgba(16, 185, 129, 0.5);
      color: #10b981;
    }
    .rmd-download-btn.rmd-error {
      background: rgba(239, 68, 68, 0.16);
      border-color: rgba(239, 68, 68, 0.5);
      color: #ef4444;
    }
    .rmd-download-btn svg { width: 14px; height: 14px; flex-shrink: 0; }
  `;

  const DOWNLOAD_ICON = `
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
      <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
      <polyline points="7 10 12 15 17 10" />
      <line x1="12" y1="15" x2="12" y2="3" />
    </svg>
  `;

  function ensureShadowStyle(shadowRoot) {
    if (!shadowRoot || shadowRoot.querySelector('style[data-rmd-style]')) return;
    const style = document.createElement('style');
    style.setAttribute('data-rmd-style', '1');
    style.textContent = SHADOW_CSS;
    shadowRoot.appendChild(style);
  }

  function setBtnState(btn, state, label) {
    btn.classList.remove('rmd-loading', 'rmd-success', 'rmd-error');
    if (state !== 'idle') {
      btn.classList.add(`rmd-${state}`);
    }
    const span = btn.querySelector('span');
    if (span) span.textContent = label;

    if (state === 'success' || state === 'error') {
      setTimeout(() => {
        btn.classList.remove('rmd-success', 'rmd-error');
        if (span) span.textContent = 'Download';
      }, 2500);
    }
  }

  function createDownloadButton(getPostUrl) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'rmd-download-btn';
    btn.innerHTML = `${DOWNLOAD_ICON}<span>Download</span>`;

    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();

      if (btn.classList.contains('rmd-loading')) return;

      const postUrl = getPostUrl();
      if (!postUrl) {
        setBtnState(btn, 'error', 'No URL');
        return;
      }

      setBtnState(btn, 'loading', 'Saving...');
      chrome.runtime.sendMessage({ action: 'DOWNLOAD_POST', url: postUrl }, (res) => {
        if (chrome.runtime.lastError || !res?.ok) {
          const msg = chrome.runtime.lastError?.message || res?.error || 'Failed';
          console.warn('[Reddit Downloader]', msg);
          setBtnState(btn, 'error', 'Failed');
          return;
        }
        const label = res.count > 1 ? `Saved (${res.count})` : 'Saved!';
        setBtnState(btn, 'success', label);
      });
    });

    return btn;
  }

  function injectShredditPosts() {
    const posts = document.querySelectorAll(`shreddit-post:not([${PROCESSED_ATTR}])`);
    posts.forEach((post) => {
      post.setAttribute(PROCESSED_ATTR, '1');

      const getUrl = () => {
        const permalink = post.getAttribute('permalink');
        if (permalink) {
          return permalink.startsWith('http')
            ? permalink
            : `https://www.reddit.com${permalink}`;
        }
        return window.location.href;
      };

      const btn = createDownloadButton(getUrl);

      if (post.shadowRoot) {
        const shareBtn =
          post.shadowRoot.querySelector('slot[name="share-button"]') ||
          post.shadowRoot.querySelector('shreddit-post-share-button');
        if (shareBtn && shareBtn.parentElement) {
          ensureShadowStyle(post.shadowRoot);
          shareBtn.parentElement.appendChild(btn);
          return;
        }
      }

      const actionBar =
        post.querySelector('[slot="credit-bar"]') ||
        post.querySelector('div[data-testid="action-row"]') ||
        post.querySelector('div.flex.flex-row.items-center');

      if (actionBar) {
        actionBar.appendChild(btn);
      } else {
        btn.style.margin = '6px 0';
        post.appendChild(btn);
      }
    });
  }

  function injectOldRedditPosts() {
    const posts = document.querySelectorAll(`.thing.link:not([${PROCESSED_ATTR}])`);
    posts.forEach((post) => {
      post.setAttribute(PROCESSED_ATTR, '1');
      const buttonsList = post.querySelector('ul.flat-list.buttons');
      if (!buttonsList) return;

      const getUrl = () => {
        const permalink = post.getAttribute('data-permalink');
        if (permalink) {
          return permalink.startsWith('http')
            ? permalink
            : `https://www.reddit.com${permalink}`;
        }
        const commentsLink = post.querySelector('a.comments');
        return commentsLink ? commentsLink.href : window.location.href;
      };

      const li = document.createElement('li');
      li.className = 'rmd-old-li';
      li.appendChild(createDownloadButton(getUrl));
      buttonsList.appendChild(li);
    });
  }

  function scanAndInject() {
    injectShredditPosts();
    injectOldRedditPosts();
  }

  scanAndInject();

  const observer = new MutationObserver(() => {
    scanAndInject();
  });

  observer.observe(document.body, {
    childList: true,
    subtree: true
  });
})();
