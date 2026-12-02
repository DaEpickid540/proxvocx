/**
 * Origin of the browse site that hosts the native engine (Scramjet); see the
 * README. null uses `<site>-browse` (proxvocx.web.app → proxvocx-browse.web.app).
 */
export const BROWSE_ORIGIN = null;

/**
 * Built-in Firebase config. If empty, the first visitor pastes one and it's
 * kept in localStorage, which the desktop app loses when its origin changes.
 * The API key only identifies the project; database.rules.json protects data.
 */
export const FIREBASE_CONFIG = {
  apiKey: 'AIzaSyAtRLYEN30W1eL4EwiRGN4x_oOzI-HlJZQ',
  authDomain: 'personal-suite-ca587.firebaseapp.com',
  databaseURL: 'https://personal-suite-ca587-default-rtdb.firebaseio.com',
  projectId: 'personal-suite-ca587',
  appId: '1:894530323591:web:7eaa581c5d2b4474fc6422',
};
