/**
 * Session plumbing shared by the connector's three hosts: PC Control
 * (pc-control.js), the scripted browser (pc-scripted-browser.js) and the
 * fast lane (pc-fetch.js). Each owns its sessions of one mode.
 */
import { ref, remove, onValue, onChildAdded, onChildRemoved, get } from './firebase.js';
import { paths } from './paths.js';
import { SESSION_MAX_AGE_MS } from './signaling.js';
import { applyBitrateHints } from './video-tuning.js';

/** Ends sessions that never connect, so a stalled viewer can't hold the PC's resources. */
export const CONNECT_TIMEOUT_MS = 90_000;

/**
 * Runs `accept(sessionId, session)` for each new session `matches` accepts,
 * and `teardown(sessionId, why)` when one is removed. A row removed while
 * accept() is still running is flagged, so accept() can check `isCancelled`.
 */
export function watchSessions({ db, machineId, active, matches, label, log, accept, teardown, onFailed }) {
  const pending = new Set();
  const cancelled = new Set();
  let stopped = false;

  sweepStaleSessions(db, machineId, matches).catch(() => {});

  const sessionsRef = ref(db, paths.sessions(machineId));

  const stopAdded = onChildAdded(sessionsRef, async (snapshot) => {
    if (stopped) return;
    const sessionId = snapshot.key;
    const session = snapshot.val();
    if (!session || !matches(session) || active.has(sessionId)) return;
    if (session.state && session.state !== 'requesting') return;

    pending.add(sessionId);
    try {
      await accept(sessionId, session);
    } catch (err) {
      log?.(`${label} ${sessionId.slice(0, 6)} failed: ${err.message}`, 'error');
      onFailed?.();
      teardown(sessionId, 'it failed to start');
      await remove(ref(db, paths.session(machineId, sessionId))).catch(() => {});
    } finally {
      pending.delete(sessionId);
      cancelled.delete(sessionId);
    }
  }, (err) => log?.(`${label} listener failed: ${err.message}`, 'error'));

  const stopRemoved = onChildRemoved(sessionsRef, (snapshot) => {
    if (pending.has(snapshot.key)) cancelled.add(snapshot.key);
    teardown(snapshot.key, 'the client disconnected');
  });

  return {
    isCancelled: (sessionId) => stopped || cancelled.has(sessionId),
    stop() {
      stopped = true;
      stopAdded();
      stopRemoved();
    },
  };
}

export async function isOwner(db, machineId, uid) {
  const snapshot = await get(ref(db, paths.owner(machineId, uid)));
  return snapshot.val() === true;
}

/**
 * Applies the viewer's answer when it arrives. With `maxBitrate`, bitrate
 * hints are written into it first, retrying with the plain SDP if the browser
 * rejects them. Calls `onFail` if the answer can't be applied. Returns an
 * unsubscribe function.
 */
export function acceptAnswer(db, machineId, sessionId, pc, { maxBitrate, log, onFail }) {
  let done = false;
  let stop = null;
  stop = onValue(ref(db, paths.sessionAnswer(machineId, sessionId)), async (snap) => {
    const answer = snap.val();
    if (done || !answer?.sdp || pc.signalingState === 'stable') return;
    done = true;
    stop?.();
    try {
      const ceiling = maxBitrate?.();
      if (ceiling) {
        try {
          const sdp = applyBitrateHints(answer.sdp, { maxBitrate: ceiling });
          await pc.setRemoteDescription(new RTCSessionDescription({ type: answer.type, sdp }));
          return;
        } catch (err) {
          log?.(`bitrate hints rejected (${err.message}) — connecting without them`, 'warn');
        }
      }
      await pc.setRemoteDescription(new RTCSessionDescription(answer));
    } catch (err) {
      log?.(`could not accept the answer: ${err.message}`, 'error');
      onFail();
    }
  });
  // The listener fired before `stop` existed.
  if (done) stop();
  return stop;
}

/** Ends every session whose account is no longer in `owners` (revoked). */
export function endUnownedSessions(active, owners, teardown, why) {
  for (const [id, entry] of Array.from(active.entries())) {
    if (owners?.[entry.clientUid] !== true) teardown(id, why);
  }
}

/** Sessions whose client vanished mid-handshake would otherwise pile up. */
async function sweepStaleSessions(db, machineId, matches) {
  const snapshot = await get(ref(db, paths.sessions(machineId)));
  const now = Date.now();
  const dead = [];
  snapshot.forEach((child) => {
    const session = child.val();
    if (!session || !matches(session)) return;
    if (now - (Number(session.createdAt) || 0) > SESSION_MAX_AGE_MS) dead.push(child.key);
  });
  await Promise.all(dead.map((id) => remove(ref(db, paths.session(machineId, id)))));
}
