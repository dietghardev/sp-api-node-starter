/**
 * Login-with-Amazon (LWA) token manager.
 *
 * SP-API uses a standard OAuth 2.0 refresh-token flow:
 *   POST https://api.amazon.com/auth/o2/token
 *
 * Access tokens expire after exactly 3600 seconds (1 hour).
 * The naive approach re-fetches on every call; the correct approach caches
 * and refreshes proactively ~5 minutes before expiry so no request ever
 * hits Amazon mid-flight with a stale token.
 *
 * When you're syncing 50 k+ SKUs across 5 marketplaces those extra RTTs
 * (and occasional 401 retries) add up fast.
 */

const LWA_TOKEN_URL = "https://api.amazon.com/auth/o2/token";

/** Seconds before actual expiry at which we consider the token "stale". */
const PROACTIVE_REFRESH_BUFFER_SECS = 300; // 5 minutes

export interface LwaConfig {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
}

interface TokenResponse {
  access_token: string;
  token_type: string;
  expires_in: number; // seconds; Amazon always returns 3600
  refresh_token?: string;
}

interface CachedToken {
  accessToken: string;
  expiresAt: number; // Unix ms
}

export class LwaTokenManager {
  private readonly config: LwaConfig;
  private cached: CachedToken | null = null;
  /** In-flight request deduplication: don't make two refresh calls at once. */
  private refreshPromise: Promise<string> | null = null;

  constructor(config: LwaConfig) {
    this.config = config;
  }

  /**
   * Returns a valid access token, refreshing if necessary.
   * Thread-safe: concurrent callers share the same in-flight request.
   */
  async getAccessToken(): Promise<string> {
    if (this.isTokenFresh()) {
      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
      return this.cached!.accessToken;
    }

    // Deduplicate: if a refresh is already in progress, wait for it.
    if (this.refreshPromise !== null) {
      return this.refreshPromise;
    }

    this.refreshPromise = this.fetchNewToken().finally(() => {
      this.refreshPromise = null;
    });

    return this.refreshPromise;
  }

  /** True when cached token exists and won't expire within the buffer window. */
  private isTokenFresh(): boolean {
    if (this.cached === null) return false;
    const bufferMs = PROACTIVE_REFRESH_BUFFER_SECS * 1000;
    return Date.now() < this.cached.expiresAt - bufferMs;
  }

  private async fetchNewToken(): Promise<string> {
    const body = new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: this.config.refreshToken,
      client_id: this.config.clientId,
      client_secret: this.config.clientSecret,
    });

    const res = await fetch(LWA_TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: body.toString(),
    });

    if (!res.ok) {
      const text = await res.text().catch(() => "(no body)");
      throw new LwaAuthError(
        `LWA token refresh failed: HTTP ${res.status} — ${text}`
      );
    }

    const data = (await res.json()) as TokenResponse;

    this.cached = {
      accessToken: data.access_token,
      // expiresAt is the absolute wall-clock expiry.
      expiresAt: Date.now() + data.expires_in * 1000,
    };

    return this.cached.accessToken;
  }
}

export class LwaAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LwaAuthError";
  }
}

/** Convenience: build an LwaTokenManager from environment variables. */
export function lwaTokenManagerFromEnv(): LwaTokenManager {
  const clientId = requireEnv("LWA_CLIENT_ID");
  const clientSecret = requireEnv("LWA_CLIENT_SECRET");
  const refreshToken = requireEnv("SP_API_REFRESH_TOKEN");
  return new LwaTokenManager({ clientId, clientSecret, refreshToken });
}

function requireEnv(key: string): string {
  const value = process.env[key];
  if (!value) {
    throw new Error(
      `Missing required environment variable: ${key}. Copy .env.example → .env and fill in your credentials.`
    );
  }
  return value;
}
