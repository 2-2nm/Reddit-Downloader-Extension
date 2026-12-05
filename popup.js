const urlInput = document.getElementById('urlInput');
const downloadBtn = document.getElementById('downloadBtn');
const statusBox = document.getElementById('statusBox');
const subfolderToggle = document.getElementById('subfolderToggle');

function showStatus(type, text) {
  statusBox.className = `status ${type}`;
  statusBox.textContent = text;
}

document.addEventListener('DOMContentLoaded', async () => {
  const { useSubfolder = true } = await chrome.storage.local.get('useSubfolder');
  subfolderToggle.checked = useSubfolder;

  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (tab?.url && /(reddit\.com|redd\.it|redgifs\.com)/i.test(tab.url)) {
    urlInput.value = tab.url;
  }
});

subfolderToggle.addEventListener('change', () => {
  chrome.storage.local.set({ useSubfolder: subfolderToggle.checked });
});

downloadBtn.addEventListener('click', () => {
  const url = urlInput.value.trim();
  if (!url) {
    showStatus('error', 'Please enter a Reddit or RedGIFs URL.');
    return;
  }

  downloadBtn.disabled = true;
  showStatus('info', 'Fetching media and preparing download...');

  chrome.runtime.sendMessage({ action: 'DOWNLOAD_POST', url }, (res) => {
    downloadBtn.disabled = false;
    if (chrome.runtime.lastError || !res?.ok) {
      const err = chrome.runtime.lastError?.message || res?.error || 'Download failed';
      showStatus('error', err);
      return;
    }
    const detail = res.count > 1 ? `${res.count} files (${res.type})` : res.type;
    showStatus('success', `Download started: ${detail}`);
  });
});
