import { Injectable, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import type { OAuthProvider, OAuthUserProfile } from './oauth-provider.interface.js';

/**
 * Google OAuth 2.0 / OIDC provider abstraction.
 * Intentionally refuses to simulate login when real OAuth client credentials
 * are not configured in the environment.
 */
export class GoogleOAuthProvider implements OAuthProvider {
  readonly providerId = 'google';

  private readonly clientId: string | undefined;
  private readonly clientSecret: string | undefined;
  private readonly redirectUri: string | undefined;

  constructor(env: NodeJS.ProcessEnv = process.env) {
    this.clientId = env.OAUTH_GOOGLE_CLIENT_ID;
    this.clientSecret = env.OAUTH_GOOGLE_CLIENT_SECRET;
    this.redirectUri = env.OAUTH_GOOGLE_REDIRECT_URI;
  }

  isConfigured(): boolean {
    return Boolean(this.clientId && this.clientSecret && this.redirectUri);
  }

  buildAuthorizationUrl(state: string, codeChallenge: string): string {
    if (!this.isConfigured()) {
      throw new ServiceUnavailableException({
        errorCode: 'OAUTH_PROVIDER_NOT_CONFIGURED',
        message: 'Google OAuth provider is not configured.',
      });
    }

    const params = new URLSearchParams({
      client_id: this.clientId!,
      redirect_uri: this.redirectUri!,
      response_type: 'code',
      scope: 'openid email profile',
      state,
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
    });

    return `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`;
  }

  async exchangeCodeForProfile(_code: string, _codeVerifier: string): Promise<OAuthUserProfile> {
    throw new ServiceUnavailableException({
      errorCode: 'OAUTH_PROVIDER_NOT_CONFIGURED',
      message: 'Google OAuth token exchange requires live OAuth credentials and is not enabled.',
    });
  }
}

@Injectable()
export class OAuthRegistryService {
  private readonly providers = new Map<string, OAuthProvider>();

  constructor() {
    this.register(new GoogleOAuthProvider());
  }

  register(provider: OAuthProvider): void {
    this.providers.set(provider.providerId, provider);
  }

  getProvider(providerId: string): OAuthProvider {
    const provider = this.providers.get(providerId.toLowerCase());
    if (!provider) {
      throw new NotFoundException({
        errorCode: 'OAUTH_PROVIDER_UNKNOWN',
        message: `Unknown OAuth provider: ${providerId}`,
      });
    }
    return provider;
  }

  listConfiguredProviders(): string[] {
    return [...this.providers.values()]
      .filter((p) => p.isConfigured())
      .map((p) => p.providerId);
  }
}
