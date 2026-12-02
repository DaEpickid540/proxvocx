/**
 * Encoder tuning for the PC Control screen share. Chromium codes a screen
 * track like camera video by default: no screen-content mode, "balanced"
 * degradation, and a 300 kbps start with a ~2.5 Mbps ceiling. This sets a
 * content hint, a bitrate ceiling sized to the picture, and SDP start hints.
 */

/**
 * How to spend a constrained bitrate: `text` keeps resolution and drops
 * frames, `motion` the reverse, `balanced` in between.
 */
export const STREAM_MODES = {
  text: {
    label: 'Sharp text — best for reading, editors, browsing',
    contentHint: 'text',
    degradationPreference: 'maintain-resolution',
  },
  balanced: {
    label: 'Balanced — sharp when it can be, smooth when it can’t',
    contentHint: 'text',
    degradationPreference: 'balanced',
  },
  motion: {
    label: 'Smooth motion — best for video and games',
    contentHint: 'motion',
    degradationPreference: 'maintain-framerate',
  },
};

/**
 * Codec preference. VP9 is sharper for screen content but software-encoded;
 * H.264 is usually hardware-encoded and smoother. `auto` leads with H.264
 * because software VP9 at 1080p60 is the usual cause of dropped frames.
 */
export const CODEC_ORDERS = {
  auto: ['video/H264', 'video/VP9', 'video/VP8'],
  sharp: ['video/VP9', 'video/VP8', 'video/H264'],
  smooth: ['video/H264', 'video/VP9', 'video/VP8'],
};

/* Screen content compresses far better than camera video, so the per-pixel
   budget is well under what a camera would need. This is a ceiling, not a
   target: congestion control still decides what is actually sent, and a static
   desktop will sit far below it. */
const BITS_PER_PIXEL_PER_FRAME = 0.06;
const MIN_MAX_BITRATE = 1_500_000;
const MAX_MAX_BITRATE = 25_000_000;
/* Below this the ceiling stops tracking frame rate. A 15 or 20 fps stream of
   text is not a stream that needs fewer bits per frame — the frames that do
   change during a scroll change wholesale, and scaling the budget linearly
   down with the rate is what makes a slow, sharp stream impossible to ask
   for. */
const MIN_EFFECTIVE_FPS = 30;

/* Codecs that carry picture. RTX/RED/ULPFEC ride along in the same m-section
   and must never be given bitrate hints or promoted in the preference list. */
const MEDIA_CODECS = /^video\/(VP8|VP9|H264|H265|AV1)$/i;

const clamp = (n, min, max) => Math.min(max, Math.max(min, n));

/** Bitrate ceiling for the picture being sent (the default ~2.5 Mbps is too low for a 1080p desktop). */
export function bitrateFor({ width, height, frameRate }) {
  const pixels = (Number(width) || 1920) * (Number(height) || 1080);
  const fps = Math.max(Number(frameRate) || 30, MIN_EFFECTIVE_FPS);
  return Math.round(clamp(pixels * fps * BITS_PER_PIXEL_PER_FRAME, MIN_MAX_BITRATE, MAX_MAX_BITRATE));
}

/** Encoder downscale for the requested height. Never upscales; 0 means native. */
export function downscaleFor(capturedHeight, targetHeight) {
  const captured = Number(capturedHeight) || 0;
  const target = Number(targetHeight) || 0;
  if (!captured || !target || target >= captured) return 1;
  return Math.round((captured / target) * 1000) / 1000;
}

/**
 * Applies content hint, degradation preference and bitrate ceiling to a live
 * sender. Re-run after replaceTrack(), since the hint belongs to the track.
 */
export async function tuneSender(sender, { mode = 'text', frameRate = 30, maxBitrate, scaleDownBy = 1 } = {}) {
  if (!sender) return;
  const profile = STREAM_MODES[mode] || STREAM_MODES.text;

  if (sender.track) sender.track.contentHint = profile.contentHint;

  const params = sender.getParameters();
  params.degradationPreference = profile.degradationPreference;
  if (!params.encodings?.length) params.encodings = [{}];
  for (const encoding of params.encodings) {
    encoding.active = true;
    encoding.maxBitrate = maxBitrate;
    encoding.maxFramerate = frameRate;
    // Base downscale the viewer asked for; congestion adaptation applies on top.
    encoding.scaleResolutionDownBy = scaleDownBy;
    encoding.networkPriority = 'high';
    encoding.priority = 'high';
  }
  await sender.setParameters(params);
}

/** Reorders codecs before createOffer() so the viewer answers with the first it supports. */
export function preferCodecs(transceiver, codecOrder = CODEC_ORDERS.auto) {
  if (!transceiver?.setCodecPreferences || !globalThis.RTCRtpSender?.getCapabilities) return;
  const supported = RTCRtpSender.getCapabilities('video')?.codecs;
  if (!supported?.length) return;

  const rank = (codec) => {
    const index = codecOrder.findIndex((name) => name.toLowerCase() === codec.mimeType.toLowerCase());
    return index === -1 ? codecOrder.length : index;
  };
  // Stable sort keeps RTX/FEC entries, which Chromium needs.
  const ordered = [...supported].sort((a, b) => rank(a) - rank(b));
  try {
    transceiver.setCodecPreferences(ordered);
  } catch {
    /* An unsupported ordering is not worth failing the session over — the
       default order still produces a working, if less sharp, stream. */
  }
}

/**
 * Writes bitrate hints into the answer before it's applied (the encoder reads
 * them from its remote description). Without a start rate every session opens
 * at 300 kbps.
 */
export function applyBitrateHints(sdp, { maxBitrate }) {
  const maxKbps = Math.round(maxBitrate / 1000);
  // Start at a third of the ceiling; the floor keeps text readable during dips.
  const startKbps = Math.round(maxKbps / 3);
  const minKbps = 600;

  // Drop the trailing empty entry and re-add one terminator, so the rewrite is idempotent.
  const lines = sdp.split(/\r\n|\n/);
  while (lines.length && lines[lines.length - 1] === '') lines.pop();
  const out = [];
  let inVideo = false;
  /** payload type -> true, for the media codecs in the video section */
  const mediaPayloads = new Set();

  // Find the real codec payload types (not RTX/FEC).
  for (const line of lines) {
    if (line.startsWith('m=')) inVideo = line.startsWith('m=video');
    if (!inVideo) continue;
    const rtpmap = /^a=rtpmap:(\d+) ([^/]+\/\d+)/.exec(line);
    if (rtpmap && MEDIA_CODECS.test(`video/${rtpmap[2].split('/')[0]}`)) mediaPayloads.add(rtpmap[1]);
  }

  inVideo = false;
  const hinted = new Set();
  for (const line of lines) {
    if (line.startsWith('m=')) {
      inVideo = line.startsWith('m=video');
      out.push(line);
      continue;
    }
    if (!inVideo) {
      out.push(line);
      continue;
    }

    // b=AS goes immediately after the connection line of the video section.
    if (line.startsWith('c=')) {
      out.push(line, `b=AS:${maxKbps}`, `b=TIAS:${maxBitrate}`);
      continue;
    }
    // Any bandwidth line the answerer supplied is replaced by ours above.
    if (line.startsWith('b=')) continue;

    const fmtp = /^a=fmtp:(\d+) (.*)$/.exec(line);
    if (fmtp && mediaPayloads.has(fmtp[1])) {
      hinted.add(fmtp[1]);
      const existing = stripHints(fmtp[2]);
      const hints = hintParams(startKbps, minKbps, maxKbps);
      out.push(`a=fmtp:${fmtp[1]} ${existing ? `${existing};${hints}` : hints}`);
      continue;
    }
    out.push(line);
  }

  // VP8 usually has no fmtp line, so add one.
  const withMissing = [];
  inVideo = false;
  for (const line of out) {
    if (line.startsWith('m=')) inVideo = line.startsWith('m=video');
    withMissing.push(line);
    const rtpmap = /^a=rtpmap:(\d+) /.exec(line);
    if (inVideo && rtpmap && mediaPayloads.has(rtpmap[1]) && !hinted.has(rtpmap[1])) {
      withMissing.push(`a=fmtp:${rtpmap[1]} ${hintParams(startKbps, minKbps, maxKbps)}`);
    }
  }

  return `${withMissing.join('\r\n')}\r\n`;
}

const hintParams = (startKbps, minKbps, maxKbps) =>
  `x-google-start-bitrate=${startKbps};x-google-min-bitrate=${minKbps};x-google-max-bitrate=${maxKbps}`;

/** Drops any hints already present so re-applying cannot stack duplicates. */
const stripHints = (params) =>
  params
    .split(';')
    .filter((p) => !/^x-google-(start|min|max)-bitrate=/.test(p.trim()))
    .join(';')
    .replace(/^;+|;+$/g, '');
