export interface OAuthUserProfile {
  provider: string;
  providerAccountId: string;
  email: string;
  emailVerified: boolean;
  displayName?: string;
}

export interface OAuthProvider {
  readonly providerId: string;
  isConfigured(): boolean;
  buildAuthorizationUrl(state: string, codeChallenge: string): string;
  exchangeCodeForProfile(code: string, codeVerifier: string): Promise<OAuthUserProfile>;
}
