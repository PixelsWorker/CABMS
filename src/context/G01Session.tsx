import React, { createContext, useContext, useEffect, useRef, useState } from 'react';
import { onIdTokenChanged, signInWithPopup, signOut, type User } from 'firebase/auth';
import { auth, googleAuthProvider, selectAccountGoogleProvider } from '../services/firebase.ts';
import { apiGetCurrentUser, apiRequestWorkspaceAccess } from '../services/g01Client.ts';
import { revokeSigningSessionsForLogout } from '../services/complianceJobsClient.ts';
import { OAUTH_RETURN_WORKSPACE_KEY } from '../services/oauthCallbackRouting.ts';
import type { Persona, BrandId } from '../types/cabms.ts';

type Profile = NonNullable<Awaited<ReturnType<typeof apiGetCurrentUser>>['data']>;
export interface Session {
  profile: Profile | null;
  loading: boolean;
  error: string;
  login: () => Promise<void>;
  switchAccount?: () => Promise<void>;
  logout: () => Promise<void>;
  token: () => Promise<string>;
  workspaceId: BrandId | null;
  selectWorkspace: (id: BrandId) => void;
  invalidate: () => void;
  requestAccess?: (workspaceId: BrandId, role?: 'office_staff' | 'technician') => Promise<Awaited<ReturnType<typeof apiRequestWorkspaceAccess>>>;
}
export const SessionContext = createContext<Session | null>(null);
export const useG01Session = () => useContext(SessionContext);
class AccessVerificationDenied extends Error {}
export function isAuthorizedProfile(value: unknown): value is Profile {
  if (!value || typeof value !== 'object') return false;
  const data = value as Profile;
  const roles: Persona[] = ['super_admin', 'owner_admin', 'office_staff', 'technician'];
  return typeof data.user?.id === 'string' && typeof data.user?.email === 'string' &&
    Array.isArray(data.memberships) && data.memberships.length > 0 &&
    data.memberships.every(m => m && typeof m === 'object' && ['solarcell', 'smart_home', 'cctv'].includes(m.workspace_id) &&
      roles.includes(m.role as Persona) && typeof m.name === 'string');
}

/** Firebase identifies the user; only the Worker supplies CABMS memberships. */
type SessionDependencies = {
  currentUser: () => User | null;
  onIdTokenChanged: (callback: (user: User | null) => void | Promise<void>) => () => void;
  signOut: () => Promise<void>;
  signIn: () => Promise<void>;
  switchAccount?: () => Promise<void>;
  getCurrentUser: typeof apiGetCurrentUser;
};
const productionDependencies: SessionDependencies = {
  currentUser: () => auth.currentUser,
  onIdTokenChanged: callback => onIdTokenChanged(auth, callback),
  signOut: () => signOut(auth),
  signIn: () => signInWithPopup(auth, googleAuthProvider).then(() => undefined),
  switchAccount: () => signInWithPopup(auth, selectAccountGoogleProvider).then(() => undefined),
  getCurrentUser: apiGetCurrentUser,
};
function formatSignInError(err: unknown): string {
  const code = (err as { code?: string } | null)?.code;
  switch (code) {
    case 'auth/popup-closed-by-user':
    case 'auth/cancelled-popup-request':
      return 'Sign-in was cancelled before completing. Click "Sign in with Google" to try again.';
    case 'auth/popup-blocked':
      return 'The sign-in popup was blocked by your browser. Allow popups for this site and try again.';
    case 'auth/network-request-failed':
      return 'Network error while contacting Google Sign-In. Check your connection and try again.';
    case 'auth/user-disabled':
      return 'This Google account has been disabled. Contact your administrator.';
    default:
      return 'Google sign-in was not completed. Please try again.';
  }
}

export function G01SessionProvider({ children, dependencies = productionDependencies }: { children: React.ReactNode; dependencies?: SessionDependencies }) {
  const [profile, setProfile] = useState<Profile | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [workspaceId, setWorkspaceId] = useState<BrandId | null>(null);
  const generation = useRef(0);
  const principal = useRef<string | null>(null);
  const authorizedProfile = useRef<Profile | null>(null);
  const identityEpoch = useRef(0);
  const verification = useRef<{ generation: number; promise: Promise<void> } | null>(null);
  const wakeVerification = useRef(new Set<() => void>());
  const wakePendingTokens = () => { for (const wake of wakeVerification.current) wake(); wakeVerification.current.clear(); };
  const signOutPending = useRef<{ id: number; uid: string } | null>(null);
  const logoutSequence = useRef(0);
  useEffect(() => {
    let active = true;
    const unsubscribe = dependencies.onIdTokenChanged((user: User | null) => {
      wakePendingTokens();
      const pending = handleUser(user);
      const operation = { generation: generation.current, promise: pending };
      verification.current = operation;
      void pending.finally(() => { if (verification.current === operation) verification.current = null; });
      return pending;
    });
    async function handleUser(user: User | null) {
      if (user && signOutPending.current?.uid === user.uid) return;
      if (user && signOutPending.current && signOutPending.current.uid !== user.uid) signOutPending.current = null;
      const priorActorId = authorizedProfile.current?.user.id;
      const identityChanged = !!user && !!principal.current && principal.current !== user.uid;
      if (identityChanged && priorActorId) {
        await revokeSigningSessionsForLogout(priorActorId, () => user!.getIdToken(), 'ACCOUNT_CHANGED');
      }
      if (!user || (principal.current && principal.current !== user.uid)) identityEpoch.current++;
      if (!user) {
        principal.current = null;
        authorizedProfile.current = null;
        signOutPending.current = null;
        setProfile(null);
        setWorkspaceId(null);
      }
      const request = ++generation.current;
      const sameUser = !!user && principal.current === user.uid;
      if (!sameUser) { principal.current = null; authorizedProfile.current = null; setProfile(null); setWorkspaceId(null); setLoading(true); }
      setError('');
      try {
        if (user) {
          const verify = async () => {
            const response = await dependencies.getCurrentUser(await user.getIdToken());
            if (!response.ok) {
              if (response.status === 401 || response.status === 403 || response.status === 404) throw new AccessVerificationDenied();
              throw new Error('CABMS is temporarily unavailable');
            }
            if (!isAuthorizedProfile(response.data)) throw new AccessVerificationDenied();
            return response.data;
          };
          let response: Awaited<ReturnType<typeof verify>>;
          try {
            response = await verify();
          } catch (error) {
            const code = (error as { code?: string })?.code;
            if (error instanceof AccessVerificationDenied || ['auth/user-disabled', 'auth/user-token-expired', 'auth/invalid-user-token'].includes(code || '') || !sameUser) throw error;
            if (!active || request !== generation.current || dependencies.currentUser()?.uid !== user.uid) return;
            // A transient verifier outage must not turn an already verified Firebase
            // user into an anonymous shell. The Worker still authorizes every API
            // request independently; retain this profile only for UI continuity.
            setError('CABMS is temporarily unavailable. Retrying access verification.');
            response = await verify();
          }
          if (!active || request !== generation.current || dependencies.currentUser()?.uid !== user.uid) return;
          setError('');
          if (!response.memberships.length) throw new Error('No authorized workspace membership.');
          authorizedProfile.current = response;
          setProfile(response);
          principal.current = user.uid;
          let callbackWorkspace: string | null = null;
          try {
            callbackWorkspace = typeof window === 'undefined' ? null : window.sessionStorage.getItem(OAUTH_RETURN_WORKSPACE_KEY);
            if (typeof window !== 'undefined') window.sessionStorage.removeItem(OAUTH_RETURN_WORKSPACE_KEY);
            if (!callbackWorkspace || !response.memberships.some(m => m.workspace_id === callbackWorkspace)) callbackWorkspace = null;
          } catch { callbackWorkspace = null; }
          setWorkspaceId(previous => callbackWorkspace
            ? callbackWorkspace as BrandId
            : response.memberships.some(m => m.workspace_id === previous) ? previous : response.memberships[0].workspace_id as BrandId);
        }
      } catch (error) {
        const code = (error as { code?: string })?.code;
        const denied = error instanceof AccessVerificationDenied || ['auth/user-disabled', 'auth/user-token-expired', 'auth/invalid-user-token'].includes(code || '');
        const retainVerifiedUi = !!user && sameUser && !denied && principal.current === user.uid && !!authorizedProfile.current;
        if (active && request === generation.current && !retainVerifiedUi) { identityEpoch.current++; wakePendingTokens(); principal.current = null; authorizedProfile.current = null; setProfile(null); setWorkspaceId(null); }
        if (active && request === generation.current) setError(denied ? 'CABMS access was denied. Sign in again after your membership is restored.' : 'CABMS is temporarily unavailable. Please try signing in again later.');
      } finally {
        if (active && request === generation.current) setLoading(false);
      }
    }
    return () => { active = false; generation.current++; identityEpoch.current++; wakePendingTokens(); unsubscribe(); };
  }, [dependencies]);
  const login = async () => {
    const alreadyAuthorized = !!authorizedProfile.current && principal.current === dependencies.currentUser()?.uid;
    setError('');
    // Re-authentication is an inline compliance action. Keep the authorized shell
    // mounted while the popup is open so local form state is not discarded.
    if (!alreadyAuthorized) setLoading(true);
    try { await dependencies.signIn(); }
    catch (err) {
      if (!alreadyAuthorized) {
        setLoading(false);
        setError(formatSignInError(err));
      }
      throw err;
    }
  };
  const logout = async () => {
    const user = dependencies.currentUser();
    const cabmsActorId = authorizedProfile.current?.user.id;
    const request = ++generation.current;
    identityEpoch.current++;
    wakePendingTokens();
    const operation = user ? { id: ++logoutSequence.current, uid: user.uid } : null;
    signOutPending.current = operation;
    principal.current = null;
    authorizedProfile.current = null;
    setProfile(null);
    setWorkspaceId(null);
    setLoading(true);
    setError('');
    try {
      if (user && cabmsActorId) {
        // Revoke page-memory compliance sessions while the Firebase token is
        // still valid. The helper clears its local secrets even if the Worker
        // is unavailable, and logout is never held open indefinitely.
        await revokeSigningSessionsForLogout(cabmsActorId, () => user.getIdToken());
      }
      await dependencies.signOut();
      if (request !== generation.current) return;
      principal.current = null;
      if (signOutPending.current === operation) signOutPending.current = null;
      setLoading(false);
    } catch {
      if (signOutPending.current === operation) signOutPending.current = null;
      if (request !== generation.current) return;
      setError('Sign-out failed. You are still signed in; please retry.');
      if (user && dependencies.currentUser()?.uid === user.uid) {
        const retryGeneration = ++generation.current;
        try {
          const response = await dependencies.getCurrentUser(await user.getIdToken());
          if (retryGeneration !== generation.current || dependencies.currentUser()?.uid !== user.uid) return;
          if (!response.ok || !isAuthorizedProfile(response.data)) throw new AccessVerificationDenied();
          if (verification.current && verification.current.generation < retryGeneration) {
            verification.current = null;
            wakePendingTokens();
          }
          authorizedProfile.current = response.data;
          setProfile(response.data);
          principal.current = user.uid;
          setWorkspaceId(response.data.memberships.some(m => m.workspace_id === workspaceId) ? workspaceId : response.data.memberships[0].workspace_id as BrandId);
          setError('Sign-out failed. You are still signed in; please retry.');
        } catch {
          if (retryGeneration === generation.current) { principal.current = null; authorizedProfile.current = null; setProfile(null); setWorkspaceId(null); }
        } finally {
          if (retryGeneration === generation.current) setLoading(false);
        }
      } else setLoading(false);
    }
  };
  const token = async () => {
    const user = dependencies.currentUser();
    const verifiedPrincipal = principal.current;
    const requestEpoch = identityEpoch.current;
    const verifiedProfile = profile;
    if (!user || !verifiedProfile || !verifiedPrincipal || user.uid !== verifiedPrincipal || signOutPending.current) throw new Error('Authentication required');
    const idToken = await user.getIdToken();
    while (verification.current) {
      const pending = verification.current;
      let wake!: () => void;
      const superseded = new Promise<void>(resolve => { wake = resolve; wakeVerification.current.add(resolve); });
      await Promise.race([pending.promise, superseded]);
      wakeVerification.current.delete(wake);
      if (requestEpoch !== identityEpoch.current) break;
      if (verification.current === pending) break;
    }
    if (requestEpoch !== identityEpoch.current || dependencies.currentUser()?.uid !== user.uid || principal.current !== verifiedPrincipal || signOutPending.current) {
      throw new Error('Authentication changed while obtaining a token');
    }
    return idToken;
  };
  const requestAccess = async (workspaceId: BrandId, role: 'office_staff' | 'technician' = 'office_staff') => {
    const user = dependencies.currentUser();
    if (!user || signOutPending.current) throw new Error('Sign in with Google before requesting workspace access.');
    // This uses only Firebase's verified identity token; it never creates a CABMS session.
    return apiRequestWorkspaceAccess(await user.getIdToken(), workspaceId, role);
  };
  const selectWorkspace = (id: BrandId) => {
    if (principal.current && dependencies.currentUser()?.uid === principal.current && !signOutPending.current && !verification.current && authorizedProfile.current?.memberships.some(m => m.workspace_id === id)) setWorkspaceId(id);
  };
  const invalidate = () => {
    generation.current++;
    identityEpoch.current++;
    wakePendingTokens();
    principal.current = null;
    authorizedProfile.current = null;
    setProfile(null);
    setWorkspaceId(null);
    setLoading(false);
    setError('Your CABMS session or permission changed. Sign in again to verify access.');
  };
  const switchAccount = async () => {
    try {
      await (dependencies.switchAccount ?? dependencies.signIn)();
    } catch (e: unknown) {
      const code = (e as { code?: string } | null)?.code;
      if (code === 'auth/popup-closed-by-user' || code === 'auth/cancelled-popup-request') return;
      throw e;
    }
  };
  return <SessionContext.Provider value={{ profile, loading, error, login, switchAccount, logout, token, workspaceId, selectWorkspace, invalidate, requestAccess }}>{children}</SessionContext.Provider>;
}
