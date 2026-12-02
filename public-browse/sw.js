/**
 * Scramjet service worker for the browse origin. Requests go through bare-mux,
 * whose transport is the shell's MessagePort to the client and on to the PC.
 */
importScripts('/scram/scramjet.all.js');

const { ScramjetServiceWorker } = $scramjetLoadWorker();
const scramjet = new ScramjetServiceWorker();

/*
 * Workaround for a Scramjet 1.1.0 deadlock: on a subresource `set-cookie` the
 * worker waits for the page to acknowledge, but the page can't receive
 * messages until DOMContentLoaded, which that subresource is blocking. The
 * worker's cookie jar updates regardless, so cap the wait.
 */
const COOKIE_NOTIFY_WAIT_MS = 50;
const dispatch = scramjet.dispatch.bind(scramjet);
scramjet.dispatch = (client, message) => (message?.scramjet$type === 'cookie'
  ? Promise.race([dispatch(client, message), new Promise((resolve) => setTimeout(resolve, COOKIE_NOTIFY_WAIT_MS))])
  : dispatch(client, message));

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

async function handleRequest(event) {
  await scramjet.loadConfig();
  if (scramjet.route(event)) return scramjet.fetch(event);
  return fetch(event.request);
}

self.addEventListener('fetch', (event) => {
  event.respondWith(handleRequest(event));
});
