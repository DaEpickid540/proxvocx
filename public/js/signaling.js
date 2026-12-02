/**
 * WebRTC signalling over the Realtime Database. Only the handshake goes
 * through Firebase; media and input are peer-to-peer. The PC (host) makes the
 * offer and opens the data channel; the viewer creates the session and answers.
 */
import { ref, push, set, update, remove, onValue, onChildAdded, onDisconnect } from './firebase.js';
import { paths } from './paths.js';

export const ICE_SERVERS = [
  { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] },
];

/** STUN covers most home networks; pass TURN credentials for carrier NAT and corporate networks. */
export function iceServers(turn) {
  return turn?.urls ? [...ICE_SERVERS, turn] : ICE_SERVERS;
}

function candidatePayload(candidate) {
  return {
    candidate: candidate.candidate,
    sdpMid: candidate.sdpMid ?? null,
    sdpMLineIndex: candidate.sdpMLineIndex ?? null,
  };
}

/** Connects a peer connection's ICE to the database. Returns a detach function. */
export function attachIce(db, machineId, sessionId, pc, role) {
  const mine = role;
  const theirs = role === 'host' ? 'viewer' : 'host';
  const outbox = ref(db, paths.sessionIce(machineId, sessionId, mine));
  const inbox = ref(db, paths.sessionIce(machineId, sessionId, theirs));

  pc.addEventListener('icecandidate', (event) => {
    if (event.candidate) push(outbox, candidatePayload(event.candidate)).catch(() => {});
  });

  const stopInbox = onChildAdded(inbox, (snapshot) => {
    const value = snapshot.val();
    if (!value?.candidate) return;
    pc.addIceCandidate(new RTCIceCandidate(value)).catch(() => {
      /* Candidates that arrive before the remote description are re-offered
         by the browser's own retry; a hard failure here is not fatal. */
    });
  });

  return () => stopInbox();
}

/**
 * Resolves once `path` holds a session description, or rejects on timeout.
 * With `sessionPath`, also rejects as soon as the PC refuses or deletes the session.
 */
export function waitForDescription(db, path, timeoutMs = 30_000, { sessionPath = null } = {}) {
  return new Promise((resolve, reject) => {
    let stop = () => {};
    let stopSession = () => {};
    let done = false;
    const finish = (settle, value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      stop();
      stopSession();
      settle(value);
    };
    const timer = setTimeout(() => {
      finish(reject, new Error('the other side did not answer in time'));
    }, timeoutMs);

    stop = onValue(ref(db, path), (snapshot) => {
      const value = snapshot.val();
      if (!value?.type || !value?.sdp) return;
      finish(resolve, value);
    }, (err) => finish(reject, err));

    if (sessionPath) {
      stopSession = onValue(ref(db, sessionPath), (snapshot) => {
        const value = snapshot.val();
        if (!value) finish(reject, new Error('The PC closed the session before it started.'));
        else if (value.state === 'refused') finish(reject, new Error(value.error || 'The PC refused the session.'));
      }, () => { /* the offer listener and the timeout still cover this */ });
    }
    // A listener that fired synchronously settled before its unsubscribe existed.
    if (done) { stop(); stopSession(); }
  });
}

/*
 * Session cleanup. While a session row exists the PC keeps capturing, so it
 * must be removed when the tab goes. `onDisconnect` is the guarantee (the
 * server deletes it when our socket drops); `beforeunload` adds a "Leave
 * site?" prompt but isn't reliable (iOS Safari ignores it).
 */

/** Session database paths this tab is currently holding open. */
const openSessions = new Map();

function warnBeforeUnload(event) {
  event.preventDefault();
  // Some browsers need returnValue set as well as preventDefault().
  event.returnValue = '';
}

/** Best-effort remove on a clean close; onDisconnect covers the rest. */
function releaseOnPagehide() {
  for (const { db, path } of openSessions.values()) remove(ref(db, path)).catch(() => {});
}

/**
 * Armed only while sessions are live. The "Leave site?" prompt is only for
 * sessions that ask for it (not Browser mode's fetch channel).
 */
function syncUnloadGuards() {
  const warn = Array.from(openSessions.values()).some((entry) => entry.warnOnLeave);
  window[warn ? 'addEventListener' : 'removeEventListener']('beforeunload', warnBeforeUnload);
  window[openSessions.size ? 'addEventListener' : 'removeEventListener']('pagehide', releaseOnPagehide);
}

export async function createSession(db, machineId, clientUid, mode = 'control', extra = {}, { warnOnLeave = true } = {}) {
  const node = push(ref(db, paths.sessions(machineId)));
  await set(node, {
    clientUid,
    mode,
    state: 'requesting',
    createdAt: Date.now(),
    ...extra,
  });

  // Register cleanup before the caller learns the session exists.
  await onDisconnect(node).remove().catch(() => {});

  const path = paths.session(machineId, node.key);
  openSessions.set(path, { db, path, warnOnLeave });
  syncUnloadGuards();

  return node.key;
}

export function closeSession(db, machineId, sessionId) {
  if (!machineId || !sessionId) return Promise.resolve();
  const path = paths.session(machineId, sessionId);
  openSessions.delete(path);
  syncUnloadGuards();
  // Remove first so the PC hears immediately, then cancel the pending onDisconnect.
  return remove(ref(db, path))
    .catch(() => {})
    .then(() => onDisconnect(ref(db, path)).cancel().catch(() => {}));
}

/** Viewer side: applies the PC's offer and writes the answer. */
export async function answerOffer(db, machineId, sessionId, pc, offer) {
  await pc.setRemoteDescription(new RTCSessionDescription({ type: offer.type, sdp: offer.sdp }));
  const answer = await pc.createAnswer();
  await pc.setLocalDescription(answer);
  await set(ref(db, paths.sessionAnswer(machineId, sessionId)), { type: answer.type, sdp: answer.sdp });
  await update(ref(db, paths.session(machineId, sessionId)), { state: 'answered' });
}

/** Sessions nobody cleaned up — swept by the PC when it comes online. */
export const SESSION_MAX_AGE_MS = 10 * 60 * 1000;
