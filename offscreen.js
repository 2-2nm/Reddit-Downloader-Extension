chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message.type === 'MUX_VIDEO_AUDIO') {
    handleMux(message.videoUrl, message.audioUrl)
      .then((result) => sendResponse(result))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (message.type === 'REVOKE_BLOB_URL' && message.blobUrl) {
    try {
      URL.revokeObjectURL(message.blobUrl);
    } catch (_) {
      // ignore
    }
    sendResponse({ ok: true });
    return false;
  }
});

async function handleMux(videoUrl, audioUrl) {
  const [videoRes, audioRes] = await Promise.all([
    fetch(videoUrl),
    fetch(audioUrl)
  ]);

  if (!videoRes.ok) {
    throw new Error(`Video fetch failed (${videoRes.status})`);
  }
  if (!audioRes.ok) {
    return { ok: false, noAudio: true };
  }

  const [videoBuf, audioBuf] = await Promise.all([
    videoRes.arrayBuffer(),
    audioRes.arrayBuffer()
  ]);

  const muxedBytes = MP4Muxer.mux(videoBuf, audioBuf);
  if (!muxedBytes) {
    return { ok: false, muxUnsupported: true };
  }

  const blob = new Blob([muxedBytes], { type: 'video/mp4' });
  const blobUrl = URL.createObjectURL(blob);
  return { ok: true, blobUrl };
}
