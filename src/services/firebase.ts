/** CABMS frontend Firebase config. Development and production use separate projects. */

import { initializeApp, getApps, getApp } from 'firebase/app';
import { getAuth, GoogleAuthProvider } from 'firebase/auth';

const productionProjectMetadata = {
  projectName: 'CABMS-Prod',
  projectId: 'cabms-prod',
  projectNumber: '475370060763',
  parentOrg: 'solarcell.au',
  environmentType: 'production',
  publicFacingName: 'CABMS-Prod',
  supportEmail: 'admin@solarcell.au',
} as const;

const developmentProjectMetadata = {
  projectName: 'CABMS-Dev',
  projectId: 'cabms-dev',
  projectNumber: '499630911203',
  parentOrg: 'chinedigital.com.au',
  environmentType: 'Unspecified',
  supportEmail: 'admin@chinedigital.com.au',
} as const;

const developmentModes = new Set(['development', 'demo']);
export function firebaseConfigForMode(mode: string) {
  return developmentModes.has(mode) ? developmentFirebaseConfig : productionFirebaseConfig;
}
export function firebaseProjectMetadataForMode(mode: string) {
  return developmentModes.has(mode) ? developmentProjectMetadata : productionProjectMetadata;
}
const mode = import.meta.env?.MODE ?? 'production';
export const firebaseProjectMetadata = firebaseProjectMetadataForMode(mode);
export const CABMS_FIREBASE_PROJECT_ID = firebaseProjectMetadata.projectId;

const productionFirebaseConfig = {
  apiKey: 'AIzaSyDdF-j2H2YhOOffmC_TMHma6YGh3TBQYjVU',
  authDomain: 'cabms-prod.firebaseapp.com',
  projectId: productionProjectMetadata.projectId,
  storageBucket: 'cabms-prod.firebasestorage.app',
  messagingSenderId: '475370060763',
  appId: '1:475370060763:web:bb6821bae9aa489e4145fe',
};

const developmentFirebaseConfig = {
  apiKey: 'AIzaSyBdC9m8rUsD0MEHRMPDy5Z8b3i600Bjo50',
  authDomain: 'cabms-dev.firebaseapp.com',
  projectId: developmentProjectMetadata.projectId,
  storageBucket: 'cabms-dev.firebasestorage.app',
  messagingSenderId: '499630911203',
  appId: '1:499630911203:web:db7ad5da67e4845f05dfd6',
};

export const firebaseConfig = firebaseConfigForMode(mode);

// Initialize Firebase App (idempotent across reloads)
export const app = getApps().length > 0 ? getApp() : initializeApp(firebaseConfig);

// Firebase Authentication instance (strictly Auth only per architecture)
export const auth = getAuth(app);
export const googleAuthProvider = new GoogleAuthProvider();
export const selectAccountGoogleProvider = new GoogleAuthProvider();
selectAccountGoogleProvider.setCustomParameters({ prompt: 'select_account' });
