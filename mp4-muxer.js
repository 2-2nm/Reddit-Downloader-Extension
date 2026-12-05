/**
 * Lightweight pure-JS ISO BMFF (MP4) muxer for combining a single video MP4
 * and a single audio MP4 (e.g. Reddit v.redd.it DASH video + DASH audio)
 * into one faststart MP4 file.
 */
const MP4Muxer = (() => {
  const CONTAINER_BOXES = new Set([
    'moov', 'trak', 'mdia', 'minf', 'stbl', 'edts', 'dinf', 'udta'
  ]);

  function readUint32(buf, offset) {
    return (
      ((buf[offset] << 24) |
        (buf[offset + 1] << 16) |
        (buf[offset + 2] << 8) |
        buf[offset + 3]) >>> 0
    );
  }

  function writeUint32(buf, offset, val) {
    buf[offset] = (val >>> 24) & 0xff;
    buf[offset + 1] = (val >>> 16) & 0xff;
    buf[offset + 2] = (val >>> 8) & 0xff;
    buf[offset + 3] = val & 0xff;
  }

  function readUint64(buf, offset) {
    const hi = readUint32(buf, offset);
    const lo = readUint32(buf, offset + 4);
    return hi * 4294967296 + lo;
  }

  function writeUint64(buf, offset, val) {
    const hi = Math.floor(val / 4294967296);
    const lo = val >>> 0;
    writeUint32(buf, offset, hi);
    writeUint32(buf, offset + 4, lo);
  }

  function readType(buf, offset) {
    return String.fromCharCode(
      buf[offset],
      buf[offset + 1],
      buf[offset + 2],
      buf[offset + 3]
    );
  }

  function parseBoxes(buf, start = 0, end = buf.length) {
    const boxes = [];
    let pos = start;
    while (pos + 8 <= end) {
      let size = readUint32(buf, pos);
      const type = readType(buf, pos + 4);
      let headerSize = 8;

      if (size === 1) {
        if (pos + 16 > end) break;
        size = readUint64(buf, pos + 8);
        headerSize = 16;
      } else if (size === 0) {
        size = end - pos;
      }

      if (size < headerSize || pos + size > end) break;

      boxes.push({
        type,
        start: pos,
        headerSize,
        dataStart: pos + headerSize,
        end: pos + size,
        size
      });
      pos += size;
    }
    return boxes;
  }

  function findBox(boxes, type) {
    return boxes.find((b) => b.type === type) || null;
  }

  function getTrackId(trakBytes) {
    const children = parseBoxes(trakBytes, 8, trakBytes.length);
    const tkhd = findBox(children, 'tkhd');
    if (!tkhd) return 1;
    const version = trakBytes[tkhd.dataStart];
    const idOffset = version === 1 ? tkhd.dataStart + 20 : tkhd.dataStart + 12;
    return readUint32(trakBytes, idOffset);
  }

  function setTrackId(trakBytes, newId) {
    const children = parseBoxes(trakBytes, 8, trakBytes.length);
    const tkhd = findBox(children, 'tkhd');
    if (!tkhd) return;
    const version = trakBytes[tkhd.dataStart];
    const idOffset = version === 1 ? tkhd.dataStart + 20 : tkhd.dataStart + 12;
    writeUint32(trakBytes, idOffset, newId);
  }

  function setMvhdNextTrackId(mvhdBytes, nextId) {
    const version = mvhdBytes[8];
    // FullBox (4) + creation/mod/timescale/duration
    // v0: 4 + 4 + 4 + 4 + 4 = 20 bytes -> next_track_ID is at payload + 92 -> box + 100
    // v1: 4 + 8 + 8 + 4 + 8 = 32 bytes -> next_track_ID is at payload + 104 -> box + 112
    const offset = version === 1 ? 112 : 100;
    if (offset + 4 <= mvhdBytes.length) {
      writeUint32(mvhdBytes, offset, nextId);
    }
  }

  function shiftChunkOffsets(boxBytes, start, end, delta) {
    const children = parseBoxes(boxBytes, start, end);
    for (const child of children) {
      if (child.type === 'stco') {
        // FullBox: 4 bytes, entry_count: 4 bytes
        const count = readUint32(boxBytes, child.dataStart + 4);
        let entryPos = child.dataStart + 8;
        for (let i = 0; i < count; i++) {
          const oldOff = readUint32(boxBytes, entryPos);
          writeUint32(boxBytes, entryPos, oldOff + delta);
          entryPos += 4;
        }
      } else if (child.type === 'co64') {
        const count = readUint32(boxBytes, child.dataStart + 4);
        let entryPos = child.dataStart + 8;
        for (let i = 0; i < count; i++) {
          const oldOff = readUint64(boxBytes, entryPos);
          writeUint64(boxBytes, entryPos, oldOff + delta);
          entryPos += 8;
        }
      } else if (CONTAINER_BOXES.has(child.type)) {
        shiftChunkOffsets(boxBytes, child.dataStart, child.end, delta);
      }
    }
  }

  function mux(videoBuffer, audioBuffer) {
    const vBuf = new Uint8Array(videoBuffer);
    const aBuf = new Uint8Array(audioBuffer);

    const vBoxes = parseBoxes(vBuf);
    const aBoxes = parseBoxes(aBuf);

    // Bail out on fragmented MP4s (moof) so caller can fall back cleanly
    if (findBox(vBoxes, 'moof') || findBox(aBoxes, 'moof')) {
      return null;
    }

    const vFtyp = findBox(vBoxes, 'ftyp');
    const vMoov = findBox(vBoxes, 'moov');
    const vMdat = findBox(vBoxes, 'mdat');

    const aMoov = findBox(aBoxes, 'moov');
    const aMdat = findBox(aBoxes, 'mdat');

    if (!vFtyp || !vMoov || !vMdat || !aMoov || !aMdat) {
      return null;
    }

    const vMoovChildren = parseBoxes(vBuf, vMoov.dataStart, vMoov.end);
    const aMoovChildren = parseBoxes(aBuf, aMoov.dataStart, aMoov.end);

    const vMvhdBox = findBox(vMoovChildren, 'mvhd');
    const vTrakBox = findBox(vMoovChildren, 'trak');
    const aTrakBox = findBox(aMoovChildren, 'trak');

    if (!vMvhdBox || !vTrakBox || !aTrakBox) {
      return null;
    }

    const ftypBytes = vBuf.slice(vFtyp.start, vFtyp.end);
    const mvhdBytes = vBuf.slice(vMvhdBox.start, vMvhdBox.end);
    const vTrakBytes = vBuf.slice(vTrakBox.start, vTrakBox.end);
    const aTrakBytes = aBuf.slice(aTrakBox.start, aTrakBox.end);

    const vTrackId = getTrackId(vTrakBytes);
    const newAudioTrackId = vTrackId === 2 ? 3 : vTrackId + 1;
    setTrackId(aTrakBytes, newAudioTrackId);
    setMvhdNextTrackId(mvhdBytes, Math.max(vTrackId, newAudioTrackId) + 1);

    const newMoovSize = 8 + mvhdBytes.length + vTrakBytes.length + aTrakBytes.length;
    const newMoov = new Uint8Array(newMoovSize);
    writeUint32(newMoov, 0, newMoovSize);
    newMoov[4] = 'm'.charCodeAt(0);
    newMoov[5] = 'o'.charCodeAt(0);
    newMoov[6] = 'o'.charCodeAt(0);
    newMoov[7] = 'v'.charCodeAt(0);

    const vMdatPayloadLen = vMdat.end - vMdat.dataStart;
    const aMdatPayloadLen = aMdat.end - aMdat.dataStart;
    const totalMdatSize = 8 + vMdatPayloadLen + aMdatPayloadLen;

    // Require < 4GB for 32-bit mdat & stco
    if (totalMdatSize > 0xffffffff) {
      return null;
    }

    const newVideoMdatDataOffset = ftypBytes.length + newMoovSize + 8;
    const newAudioMdatDataOffset = newVideoMdatDataOffset + vMdatPayloadLen;

    const vDelta = newVideoMdatDataOffset - vMdat.dataStart;
    const aDelta = newAudioMdatDataOffset - aMdat.dataStart;

    shiftChunkOffsets(vTrakBytes, 8, vTrakBytes.length, vDelta);
    shiftChunkOffsets(aTrakBytes, 8, aTrakBytes.length, aDelta);

    let offset = 8;
    newMoov.set(mvhdBytes, offset);
    offset += mvhdBytes.length;
    newMoov.set(vTrakBytes, offset);
    offset += vTrakBytes.length;
    newMoov.set(aTrakBytes, offset);

    const totalSize = ftypBytes.length + newMoovSize + totalMdatSize;
    const out = new Uint8Array(totalSize);

    let outPos = 0;
    out.set(ftypBytes, outPos);
    outPos += ftypBytes.length;

    out.set(newMoov, outPos);
    outPos += newMoovSize;

    // Combined mdat header
    writeUint32(out, outPos, totalMdatSize);
    out[outPos + 4] = 'm'.charCodeAt(0);
    out[outPos + 5] = 'd'.charCodeAt(0);
    out[outPos + 6] = 'a'.charCodeAt(0);
    out[outPos + 7] = 't'.charCodeAt(0);
    outPos += 8;

    out.set(vBuf.subarray(vMdat.dataStart, vMdat.end), outPos);
    outPos += vMdatPayloadLen;

    out.set(aBuf.subarray(aMdat.dataStart, aMdat.end), outPos);

    return out;
  }

  return { mux };
})();
