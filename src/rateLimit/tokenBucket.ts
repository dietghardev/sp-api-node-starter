/**
 * Per-endpoint token-bucket rate limiter.
 *
 * Why per-endpoint?  SP-API rate limits are NOT global.  Each operation has
 * its own (burst, restoreRate) pair published in the docs.  For example:
 *
 *   getOrders              burst=1   restore=0.0167 req/s  (~1 per minute)
 *   getOrderItems          burst=1   restore=0.5 req/s
 *   getInventorySummaries  burst=1   restore=2 req/s
 *
 * A single global limiter would either be too aggressive (starving fast
 * endpoints) or too loose (burning through a slow one's quota).
 *
 * Algorithm: token bucket.
 *   - Bucket starts full (capacity = burst).
 *   - Each request consumes 1 token.
 *   - Tokens refill at restoreRate per second (fractional, up to burst cap).
 *   - If the bucket is empty, `acquire()` waits until a token is available.
 *
 * This matches Amazon's own model exactly.
 */

export interface BucketConfig {
  /** Maximum tokens (= allowed request burst). */
  burst: number;
  /** Tokens added per second during idle periods. */
  restoreRatePerSec: number;
}

/** SP-API documented rate limits for common operations. */
export const KNOWN_RATE_LIMITS: Record<string, BucketConfig> = {
  // Orders API
  getOrders: { burst: 1, restoreRatePerSec: 0.0167 },
  getOrder: { burst: 1, restoreRatePerSec: 0.5 },
  getOrderItems: { burst: 1, restoreRatePerSec: 0.5 },
  getOrderBuyerInfo: { burst: 1, restoreRatePerSec: 0.5 },

  // FBA Inventory API
  getInventorySummaries: { burst: 2, restoreRatePerSec: 2 },

  // Catalog Items API
  searchCatalogItems: { burst: 5, restoreRatePerSec: 5 },
  getCatalogItem: { burst: 2, restoreRatePerSec: 2 },

  // Listings Items
  putListingsItem: { burst: 5, restoreRatePerSec: 5 },
  deleteListingsItem: { burst: 5, restoreRatePerSec: 5 },
  getListingsItem: { burst: 5, restoreRatePerSec: 5 },

  // Reports API
  createReport: { burst: 15, restoreRatePerSec: 0.0167 },
  getReport: { burst: 2, restoreRatePerSec: 0.0167 },
  getReportDocument: { burst: 15, restoreRatePerSec: 0.0167 },

  // Notifications
  createDestination: { burst: 5, restoreRatePerSec: 5 },
  createSubscription: { burst: 5, restoreRatePerSec: 5 },
};

/** Conservative fallback when an operation isn't in KNOWN_RATE_LIMITS. */
const DEFAULT_CONFIG: BucketConfig = { burst: 1, restoreRatePerSec: 0.5 };

export class TokenBucket {
  private tokens: number;
  private lastRefillAt: number; // ms
  private readonly config: BucketConfig;

  constructor(config: BucketConfig) {
    this.config = config;
    this.tokens = config.burst; // start full
    this.lastRefillAt = Date.now();
  }

  /**
   * Waits until a token is available, then consumes it.
   * Returns the wait duration in ms (0 if the token was immediately available).
   */
  async acquire(): Promise<number> {
    this.refill();

    if (this.tokens >= 1) {
      this.tokens -= 1;
      return 0;
    }

    // Calculate how long until next token arrives.
    const tokensNeeded = 1 - this.tokens;
    const waitMs = Math.ceil(
      (tokensNeeded / this.config.restoreRatePerSec) * 1000
    );

    await sleep(waitMs);
    this.refill();
    this.tokens = Math.max(0, this.tokens - 1);
    return waitMs;
  }

  /** Refill tokens based on elapsed time since last call. */
  private refill(): void {
    const now = Date.now();
    const elapsedSec = (now - this.lastRefillAt) / 1000;
    const newTokens = elapsedSec * this.config.restoreRatePerSec;
    this.tokens = Math.min(this.config.burst, this.tokens + newTokens);
    this.lastRefillAt = now;
  }

  /** Expose current token count (useful for observability/debugging). */
  get availableTokens(): number {
    this.refill();
    return this.tokens;
  }
}

/**
 * Registry that lazily creates one TokenBucket per SP-API operation name.
 * Use a single instance per process.
 */
export class RateLimitRegistry {
  private readonly buckets = new Map<string, TokenBucket>();

  bucket(operationName: string): TokenBucket {
    let b = this.buckets.get(operationName);
    if (b === undefined) {
      const config = KNOWN_RATE_LIMITS[operationName] ?? DEFAULT_CONFIG;
      b = new TokenBucket(config);
      this.buckets.set(operationName, b);
    }
    return b;
  }

  /**
   * Convenience: acquire a token for the given operation.
   * Returns wait time in ms.
   */
  async acquire(operationName: string): Promise<number> {
    return this.bucket(operationName).acquire();
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
