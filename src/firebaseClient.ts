import { initializeApp, FirebaseApp } from 'firebase/app';
import { initializeFirestore, Firestore } from 'firebase/firestore';

const config = {
  apiKey: import.meta.env.VITE_FIREBASE_API_KEY,
  authDomain: import.meta.env.VITE_FIREBASE_AUTH_DOMAIN,
  projectId: import.meta.env.VITE_FIREBASE_PROJECT_ID,
  storageBucket: import.meta.env.VITE_FIREBASE_STORAGE_BUCKET,
  messagingSenderId: import.meta.env.VITE_FIREBASE_MESSAGING_SENDER_ID,
  appId: import.meta.env.VITE_FIREBASE_APP_ID,
};

export const isFirebaseConfigured = !!(config.apiKey && config.projectId && config.appId);

let app: FirebaseApp | null = null;
let firestore: Firestore | null = null;

if (isFirebaseConfigured) {
  app = initializeApp(config);
  // without ignoreUndefinedProperties a single optional field left as `undefined` anywhere in the
  // state (e.g. a day-off block with no reason) makes Firestore reject the WHOLE save - and every
  // save after it, since that value stays in the state - so edits silently never reach the server
  firestore = initializeFirestore(app, { ignoreUndefinedProperties: true });
}

export const db = firestore;

/** each site's data lives in its own document under this collection, keyed by site id */
export const STATE_COLLECTION = 'appState';
