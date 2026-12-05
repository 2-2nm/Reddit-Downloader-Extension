let redgifsTokenCache = {
  token: null,
  fetchedAt: 0
};

const TOKEN_TTL_MS = 1000 * 60 * 30; // 30 minutes

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message.action === 'DOWNLOAD_POST') {
    handleDownloadRequest(message.url)
      .then((result) => sendResponse({ ok: true, ...result }))
      .catch((err) => sendResponse({ ok: false, error: err.message || 'Download failed' }));
    return true;
  }
});

async function getSubfolderPrefix() {
  const { useSubfolder = true } = await chrome.storage.local.get('useSubfolder');
  return useSubfolder ? 'reddit_downloads/' : '';
}

function sanitizeFilename(name) {
  return name
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/\s+/g, '_')
    .replace(/_+/g, '_')
    .slice(0, 80)
    .replace(/^_+|_+$/g, '') || 'reddit_media';
}

function getExtensionFromUrl(url, fallback = 'jpg') {
  try {
    const pathname = new URL(url).pathname;
    const match = pathname.match(/\.([a-zA-Z0-9]{2,5})$/);
    if (match) return match[1].toLowerCase();
  } catch (_) {
    // ignore
  }
  return fallback;
}

async function ensureOffscreenDocument() {
  const contexts = await chrome.runtime.getContexts({
    contextTypes: ['OFFSCREEN_DOCUMENT']
  });
  if (contexts.length > 0) return;

  await chrome.offscreen.createDocument({
    url: 'offscreen.html',
    reasons: ['BLOBS'],
    justification: 'Mux Reddit video and audio MP4 streams into a single Blob URL for download.'
  });
}

async function downloadUrl(url, filename) {
  return new Promise((resolve, reject) => {
    chrome.downloads.download(
      {
        url,
        filename,
        conflictAction: 'uniquify',
        saveAs: false
      },
      (downloadId) => {
        if (chrome.runtime.lastError) {
          reject(new Error(chrome.runtime.lastError.message));
        } else if (!downloadId) {
          reject(new Error('Failed to start browser download'));
        } else {
          resolve(downloadId);
        }
      }
    );
  });
}

function extractRedgifsId(url) {
  if (!url) return null;
  const match = url.match(/redgifs\.com\/(?:watch|ifr|i)\/([a-zA-Z0-9_-]+)/i);
  return match ? match[1].toLowerCase() : null;
}

async function getRedgifsToken(forceRefresh = false) {
  const now = Date.now();
  if (!forceRefresh && redgifsTokenCache.token && now - redgifsTokenCache.fetchedAt < TOKEN_TTL_MS) {
    return redgifsTokenCache.token;
  }

  const res = await fetch('https://api.redgifs.com/v2/auth/temporary', {
    headers: { Accept: 'application/json' }
  });
  if (!res.ok) {
    throw new Error(`RedGIFs auth failed (${res.status})`);
  }
  const data = await res.json();
  if (!data.token) {
    throw new Error('RedGIFs auth token missing');
  }
  redgifsTokenCache = { token: data.token, fetchedAt: now };
  return data.token;
}

async function fetchRedgifsMediaUrl(gifId) {
  let token = await getRedgifsToken(false);
  let res = await fetch(`https://api.redgifs.com/v2/gifs/${gifId}`, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/json'
    }
  });

  if (res.status === 401) {
    token = await getRedgifsToken(true);
    res = await fetch(`https://api.redgifs.com/v2/gifs/${gifId}`, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json'
      }
    });
  }

  if (!res.ok) {
    throw new Error(`RedGIFs API error (${res.status})`);
  }

  const data = await res.json();
  const urls = data?.gif?.urls;
  if (!urls) {
    throw new Error('RedGIFs media URLs not found');
  }
  return urls.hd || urls.sd || urls.gif;
}

async function findRedditAudioUrl(videoUrl) {
  const baseUrl = videoUrl.split('?')[0].replace(/\/[^/]+$/, '');
  const candidates = [
    `${baseUrl}/DASH_AUDIO_128.mp4`,
    `${baseUrl}/DASH_AUDIO_64.mp4`,
    `${baseUrl}/DASH_audio.mp4`,
    `${baseUrl}/audio`
  ];

  for (const candidate of candidates) {
    try {
      const res = await fetch(candidate, { method: 'HEAD' });
      if (res.ok) return candidate;
    } catch (_) {
      // try next candidate
    }
  }
  return null;
}

async function resolvePostJson(postUrl) {
  let parsed = new URL(postUrl);

  // Follow shortlinks like /r/sub/s/... or redd.it/...
  if (parsed.hostname === 'redd.it' || /\/s\/[a-zA-Z0-9]+/.test(parsed.pathname)) {
    const resolved = await fetch(postUrl, { redirect: 'follow' });
    parsed = new URL(resolved.url);
  }

  const cleanPath = parsed.pathname.replace(/\/$/, '');
  const jsonUrl = `https://www.reddit.com${cleanPath}.json?raw_json=1`;

  const res = await fetch(jsonUrl, {
    headers: { Accept: 'application/json' }
  });
  if (!res.ok) {
    throw new Error(`Reddit JSON fetch failed (${res.status})`);
  }
  const json = await res.json();
  const postData = json?.[0]?.data?.children?.[0]?.data;
  if (!postData) {
    throw new Error('Could not parse Reddit post data');
  }

  // Unwrap crossposts if the outer post has no direct media
  if (
    Array.isArray(postData.crosspost_parent_list) &&
    postData.crosspost_parent_list.length > 0 &&
    !postData.is_video &&
    !postData.is_gallery
  ) {
    return postData.crosspost_parent_list[0];
  }

  return postData;
}

async function handleDownloadRequest(inputUrl) {
  if (!inputUrl) {
    throw new Error('No URL provided');
  }

  const prefix = await getSubfolderPrefix();

  // Direct RedGIFs URL support
  const directRedgifsId = extractRedgifsId(inputUrl);
  if (directRedgifsId && !inputUrl.includes('reddit.com')) {
    const mediaUrl = await fetchRedgifsMediaUrl(directRedgifsId);
    const ext = getExtensionFromUrl(mediaUrl, 'mp4');
    await downloadUrl(mediaUrl, `${prefix}redgifs_${directRedgifsId}.${ext}`);
    return { type: 'redgifs', count: 1 };
  }

  const post = await resolvePostJson(inputUrl);
  const sub = sanitizeFilename(post.subreddit || 'reddit');
  const title = sanitizeFilename(post.title || post.id || 'post');
  const baseName = `${sub}_${post.id}_${title}`;

  // 1. Check RedGIFs embedded or linked in Reddit post
  const redgifsId =
    extractRedgifsId(post.url_overridden_by_dest || post.url) ||
    extractRedgifsId(post.secure_media?.oembed?.html) ||
    extractRedgifsId(post.media?.oembed?.html);

  if (redgifsId) {
    const mediaUrl = await fetchRedgifsMediaUrl(redgifsId);
    const ext = getExtensionFromUrl(mediaUrl, 'mp4');
    await downloadUrl(mediaUrl, `${prefix}${baseName}_redgifs.${ext}`);
    return { type: 'redgifs', count: 1 };
  }

  // 2. Check Reddit Video (v.redd.it)
  const redditVideo =
    post.secure_media?.reddit_video ||
    post.media?.reddit_video ||
    post.preview?.reddit_video_preview;

  if (redditVideo?.fallback_url) {
    const videoUrl = redditVideo.fallback_url.replace(/&amp;/g, '&');
    const audioUrl = await findRedditAudioUrl(videoUrl);

    if (audioUrl) {
      await ensureOffscreenDocument();
      const muxResult = await chrome.runtime.sendMessage({
        type: 'MUX_VIDEO_AUDIO',
        videoUrl,
        audioUrl
      });

      if (muxResult?.ok && muxResult.blobUrl) {
        await downloadUrl(muxResult.blobUrl, `${prefix}${baseName}.mp4`);
        setTimeout(() => {
          chrome.runtime.sendMessage({
            type: 'REVOKE_BLOB_URL',
            blobUrl: muxResult.blobUrl
          }).catch(() => {});
        }, 60000);
        return { type: 'video+audio', count: 1 };
      }
    }

    // Fallback: video without audio (or silent GIF/video)
    await downloadUrl(videoUrl, `${prefix}${baseName}.mp4`);
    return { type: 'video', count: 1 };
  }

  // 3. Check Reddit Gallery
  if (post.is_gallery && post.gallery_data?.items && post.media_metadata) {
    const items = post.gallery_data.items;
    let downloaded = 0;

    for (let i = 0; i < items.length; i++) {
      const mediaId = items[i].media_id;
      const meta = post.media_metadata[mediaId];
      if (!meta || meta.status !== 'valid') continue;

      const rawUrl = meta.s?.mp4 || meta.s?.gif || meta.s?.u;
      if (!rawUrl) continue;

      const cleanUrl = rawUrl.replace(/&amp;/g, '&');
      const mimeExt = meta.m ? meta.m.split('/')[1] : null;
      const ext = mimeExt === 'jpeg' ? 'jpg' : (mimeExt || getExtensionFromUrl(cleanUrl, 'jpg'));
      const indexStr = String(i + 1).padStart(2, '0');

      await downloadUrl(cleanUrl, `${prefix}${baseName}/${indexStr}.${ext}`);
      downloaded++;
    }

    if (downloaded === 0) {
      throw new Error('No downloadable gallery items found');
    }
    return { type: 'gallery', count: downloaded };
  }

  // 4. Single Image / GIF / Imgur MP4
  let mediaUrl = post.url_overridden_by_dest || post.url || '';
  mediaUrl = mediaUrl.replace(/&amp;/g, '&');

  if (/imgur\.com\/.+\.gifv$/i.test(mediaUrl)) {
    mediaUrl = mediaUrl.replace(/\.gifv$/i, '.mp4');
  }

  const isDirectMedia =
    /\.(jpg|jpeg|png|webp|gif|mp4)(\?.*)?$/i.test(mediaUrl) ||
    mediaUrl.includes('i.redd.it') ||
    mediaUrl.includes('preview.redd.it');

  if (!isDirectMedia && post.preview?.images?.[0]?.source?.url) {
    mediaUrl = post.preview.images[0].source.url.replace(/&amp;/g, '&');
  }

  if (!mediaUrl || (!isDirectMedia && !post.preview?.images?.[0]?.source?.url)) {
    throw new Error('No downloadable photo, video, or RedGIFs found in this post');
  }

  const ext = getExtensionFromUrl(mediaUrl, 'jpg');
  await downloadUrl(mediaUrl, `${prefix}${baseName}.${ext}`);
  return { type: 'photo', count: 1 };
}
