export type GoogleOAuthCallbackProvider = 'google_calendar' | 'gmail';
export const OAUTH_RETURN_WORKSPACE_KEY = 'cabms.integration.oauth.return_workspace';

export function integrationOAuthProviderForPath(pathname: string): GoogleOAuthCallbackProvider | null {
  if (pathname === '/oauth/google_calendar') return 'google_calendar';
  if (pathname === '/oauth/gmail') return 'gmail';
  return null;
}

/** A provider callback URL must never be interpreted as a public quote portal, even if it also has quote_token. */
export function publicQuoteTokenForLocation(pathname: string, search: string): string | null {
  if (integrationOAuthProviderForPath(pathname)) return null;
  const params = new URLSearchParams(search);
  return params.has('quote_token') ? params.get('quote_token') ?? '' : null;
}
