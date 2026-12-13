/** CABMS frontend Firebase config. Development and production use separate projects. */

import { initializeApp, getApps, getApp } from 'firebase/app';
import { getAuth, GoogleAuthProvider } from 'firebase/auth';

const productionProjectMetadata = {
  projectName: 'CABMS',
  projectId: 'cabms-panel',
  projectNumber: '813654233421',
  parentOrg: 'chinedigital.com.au',
  environmentType: 'Unspecified',
  publicFacingName: 'project-813654233421',
  supportEmail: 'admin@chinedigital.com.au',
} as const;

const developmentProjectMetadata = {
  projectName: 'CABMS-Dev',
  projectId: 'cabms-dev',
  projectNumber: '499630911203',
  parentOrg: 'chinedigital.com.au',
  environmentType: 'Unspecified',
  supportEmail: 'admin@chinedigital.com.au',
} as const;

const useDevelopmentProject = import.meta.env?.MODE === 'development';
export const firebaseProjectMetadata = useDevelopmentProject ? developmentProjectMetadata : productionProjectMetadata;
export const CABMS_FIREBASE_PROJECT_ID = firebaseProjectMetadata.projectId;

const productionFirebaseConfig = {
  apiKey: 'AIzaSyD_y4n7pK9H7XwmFxBcFxAOxCWKfR4Rd9M',
  authDomain: 'cabms-panel.firebaseapp.com',
  projectId: productionProjectMetadata.projectId,
  storageBucket: 'cabms-panel.firebasestorage.app',
  messagingSenderId: '813654233421',
  appId: '1:813654233421:web:2c6077f3100122fd472704',
  measurementId: 'G-RVCXC3XFL0',
};

const developmentFirebaseConfig = {
  apiKey: 'AIzaSyBdC9m8rUsD0MEHRMPDy5Z8b3i600Bjo50',
  authDomain: 'cabms-dev.firebaseapp.com',
  projectId: developmentProjectMetadata.projectId,
  storageBucket: 'cabms-dev.firebasestorage.app',
  messagingSenderId: '499630911203',
  appId: '1:499630911203:web:db7ad5da67e4845f05dfd6',
};

export const firebaseConfig = useDevelopmentProject ? developmentFirebaseConfig : productionFirebaseConfig;

// Initialize Firebase App (idempotent across reloads)
export const app = getApps().length > 0 ? getApp() : initializeApp(firebaseConfig);

// Firebase Authentication instance (strictly Auth only per architecture)
export const auth = getAuth(app);
export const googleAuthProvider = new GoogleAuthProvider();
export const selectAccountGoogleProvider = new GoogleAuthProvider();
selectAccountGoogleProvider.setCustomParameters({ prompt: 'select_account' });
