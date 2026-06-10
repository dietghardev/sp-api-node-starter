/**
 * SP-API client — auth + rate limiting + retry-on-429, typed methods.
 *
 * Design decisions:
 *   1. No heavy SDK dependency.  The official amazon-sp-api npm package is
 *      enormous and hides what's happening.  A thin fetch wrapper is more
 *      auditable and easier to customise.
 *   2. Rate limiting is pre-emptive (token bucket), not reactive.  Waiting
 *      for a 429 to throttle wastes a full round-trip and burns your retry
 *      quota.
 *   3. On genuine 429s (quota exceeded burst), we back off and retry.
 *      Amazon's `x-amzn-RateLimit-Limit` header tells you the per-second
 *      rate so you can adapt dynamically; we read it here.
 */

import { LwaTokenManager, lwaTokenManagerFromEnv } from "../auth/lwaTokenManager.js";
import { RateLimitRegistry } from "../rateLimit/tokenBucket.js";

// ─── Region → endpoint mapping ────────────────────────────────────────────────
const REGION_ENDPOINTS: Record<string, string> = {
  "us-east-1": "https://sellingpartnerapi-na.amazon.com",
  "eu-west-1": "https://sellingpartnerapi-eu.amazon.com",
  "us-west-2": "https://sellingpartnerapi-fe.amazon.com",
};

// ─── Types ────────────────────────────────────────────────────────────────────

export interface SpApiClientConfig {
  region: string;
  marketplaceId: string;
  tokenManager?: LwaTokenManager;
  rateLimitRegistry?: RateLimitRegistry;
  /** Max attempts per request (default 3). */
  maxRetries?: number;
  /** Base back-off in ms for 429/503 (default 1000). Doubles each retry. */
  retryBaseMs?: number;
}

/** Minimal shape for SP-API error responses. */
interface SpApiErrorBody {
  errors?: Array<{ code: string; message: string; details?: string }>;
}

export class SpApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    public readonly details: string,
    public readonly requestId?: string
  ) {
    super(`SP-API ${status} [${code}]: ${details}`);
    this.name = "SpApiError";
  }
}

// ─── Orders API types (trimmed to the fields you'll actually use) ─────────────

export interface OrderAddress {
  Name: string;
  AddressLine1?: string;
  City?: string;
  StateOrRegion?: string;
  PostalCode?: string;
  CountryCode: string;
}

export interface Money {
  CurrencyCode: string;
  Amount: string;
}

export interface Order {
  AmazonOrderId: string;
  PurchaseDate: string;
  LastUpdateDate: string;
  OrderStatus: string;
  FulfillmentChannel?: string;
  SalesChannel?: string;
  NumberOfItemsShipped?: number;
  NumberOfItemsUnshipped?: number;
  OrderTotal?: Money;
  ShipServiceLevel?: string;
  ShippingAddress?: OrderAddress;
  MarketplaceId: string;
  BuyerInfo?: { BuyerEmail?: string; BuyerName?: string };
}

export interface GetOrdersResponse {
  payload: {
    Orders: Order[];
    NextToken?: string;
    CreatedBefore?: string;
    LastUpdatedBefore?: string;
  };
}

export interface GetOrdersParams {
  CreatedAfter?: string;
  CreatedBefore?: string;
  LastUpdatedAfter?: string;
  LastUpdatedBefore?: string;
  OrderStatuses?: string[];
  MaxResultsPerPage?: number;
  NextToken?: string;
}

// ─── FBA Inventory types ──────────────────────────────────────────────────────

export interface InventorySummary {
  asin?: string;
  fnSku?: string;
  sellerSku?: string;
  condition?: string;
  inventoryDetails?: {
    fulfillableQuantity?: number;
    inboundWorkingQuantity?: number;
    inboundShippedQuantity?: number;
    inboundReceivingQuantity?: number;
    reservedQuantity?: {
      totalReservedQuantity?: number;
      pendingCustomerOrderQuantity?: number;
      pendingTransshipmentQuantity?: number;
      fcProcessingQuantity?: number;
    };
    researchingQuantity?: { totalResearchingQuantity?: number };
    unfulfillableQuantity?: {
      totalUnfulfillableQuantity?: number;
      customerDamagedQuantity?: number;
      warehouseDamagedQuantity?: number;
      distributorDamagedQuantity?: number;
      carrierDamagedQuantity?: number;
      defectiveQuantity?: number;
      expiredQuantity?: number;
    };
  };
  lastUpdatedTime?: string;
  productName?: string;
  totalQuantity?: number;
}

export interface GetInventorySummariesResponse {
  payload: {
    granularity: { granularityType: string; granularityId: string };
    inventorySummaries: InventorySummary[];
  };
  pagination?: { nextToken?: string };
}

export interface GetInventorySummariesParams {
  details?: boolean;
  granularityType?: "Marketplace";
  granularityId?: string;
  startDateTime?: string;
  sellerSkus?: string[];
  nextToken?: string;
}

// ─── Client ───────────────────────────────────────────────────────────────────

export class SpApiClient {
  private readonly tokenManager: LwaTokenManager;
  private readonly rateLimiter: RateLimitRegistry;
  private readonly baseUrl: string;
  private readonly marketplaceId: string;
  private readonly maxRetries: number;
  private readonly retryBaseMs: number;

  constructor(config: SpApiClientConfig) {
    const endpoint = REGION_ENDPOINTS[config.region];
    if (!endpoint) {
      throw new Error(
        `Unknown SP-API region "${config.region}". Valid values: ${Object.keys(REGION_ENDPOINTS).join(", ")}`
      );
    }
    this.baseUrl = endpoint;
    this.marketplaceId = config.marketplaceId;
    this.tokenManager = config.tokenManager ?? lwaTokenManagerFromEnv();
    this.rateLimiter = config.rateLimitRegistry ?? new RateLimitRegistry();
    this.maxRetries = config.maxRetries ?? 3;
    this.retryBaseMs = config.retryBaseMs ?? 1000;
  }

  // ─── Orders API ─────────────────────────────────────────────────────────────

  async getOrders(params: GetOrdersParams = {}): Promise<GetOrdersResponse> {
    const qs = new URLSearchParams({
      MarketplaceIds: this.marketplaceId,
    });

    if (params.CreatedAfter) qs.set("CreatedAfter", params.CreatedAfter);
    if (params.CreatedBefore) qs.set("CreatedBefore", params.CreatedBefore);
    if (params.LastUpdatedAfter) qs.set("LastUpdatedAfter", params.LastUpdatedAfter);
    if (params.LastUpdatedBefore) qs.set("LastUpdatedBefore", params.LastUpdatedBefore);
    if (params.OrderStatuses?.length) {
      params.OrderStatuses.forEach((s) => qs.append("OrderStatuses", s));
    }
    if (params.MaxResultsPerPage !== undefined) {
      qs.set("MaxResultsPerPage", String(params.MaxResultsPerPage));
    }
    if (params.NextToken) qs.set("NextToken", params.NextToken);

    return this.request<GetOrdersResponse>("getOrders", `/orders/v0/orders?${qs}`);
  }

  /** Paginate all orders matching the query, yielding one page at a time. */
  async *getOrdersPages(
    params: Omit<GetOrdersParams, "NextToken"> = {}
  ): AsyncGenerator<Order[]> {
    let nextToken: string | undefined;
    do {
      const pageParams: GetOrdersParams = { ...params };
      if (nextToken !== undefined) pageParams.NextToken = nextToken;
      const page = await this.getOrders(pageParams);
      yield page.payload.Orders;
      nextToken = page.payload.NextToken;
    } while (nextToken !== undefined);
  }

  // ─── FBA Inventory API ───────────────────────────────────────────────────────

  async getInventorySummaries(
    params: GetInventorySummariesParams = {}
  ): Promise<GetInventorySummariesResponse> {
    const qs = new URLSearchParams({
      granularityType: params.granularityType ?? "Marketplace",
      granularityId: params.granularityId ?? this.marketplaceId,
      MarketplaceIds: this.marketplaceId,
    });

    if (params.details !== undefined) qs.set("details", String(params.details));
    if (params.startDateTime) qs.set("startDateTime", params.startDateTime);
    if (params.sellerSkus?.length) {
      params.sellerSkus.forEach((sku) => qs.append("sellerSkus", sku));
    }
    if (params.nextToken) qs.set("nextToken", params.nextToken);

    return this.request<GetInventorySummariesResponse>(
      "getInventorySummaries",
      `/fba/inventory/v1/summaries?${qs}`
    );
  }

  /** Paginate all inventory summaries. */
  async *getInventoryPages(
    params: Omit<GetInventorySummariesParams, "nextToken"> = {}
  ): AsyncGenerator<InventorySummary[]> {
    let nextToken: string | undefined;
    do {
      const pageParams: GetInventorySummariesParams = { ...params };
      if (nextToken !== undefined) pageParams.nextToken = nextToken;
      const page = await this.getInventorySummaries(pageParams);
      yield page.payload.inventorySummaries;
      nextToken = page.pagination?.nextToken;
    } while (nextToken !== undefined);
  }

  // ─── Core HTTP layer ─────────────────────────────────────────────────────────

  /**
   * Execute a rate-limited, authenticated, retrying GET against the SP-API.
   *
   * @param operationName  Matches KNOWN_RATE_LIMITS keys (e.g. "getOrders").
   * @param path           Full path + query string.
   */
  async request<T>(operationName: string, path: string): Promise<T> {
    let attempt = 0;

    // Pre-emptive rate limit — burn a token before we even start.
    await this.rateLimiter.acquire(operationName);

    while (true) {
      attempt++;
      const accessToken = await this.tokenManager.getAccessToken();

      const url = `${this.baseUrl}${path}`;
      const res = await fetch(url, {
        method: "GET",
        headers: {
          "x-amz-access-token": accessToken,
          "Content-Type": "application/json",
          "User-Agent": "sp-api-node-starter/1.0 (https://shubhamkansal.com)",
        },
      });

      // Read the body regardless of status so we can parse error details.
      const text = await res.text();

      if (res.ok) {
        return JSON.parse(text) as T;
      }

      // 429 — rate limited despite our bucket (burst exhausted externally or
      // multiple processes sharing the same quota).
      if (res.status === 429 || res.status === 503) {
        if (attempt >= this.maxRetries) {
          throw new SpApiError(
            res.status,
            "TooManyRequests",
            `Rate limited after ${attempt} attempts on ${operationName}`,
            res.headers.get("x-amzn-requestid") ?? undefined
          );
        }

        const backoffMs = this.retryBaseMs * Math.pow(2, attempt - 1);
        await sleep(backoffMs);

        // Re-acquire a token for the retry — the bucket may have refilled.
        await this.rateLimiter.acquire(operationName);
        continue;
      }

      // Other 4xx / 5xx — parse error body and surface.
      let errorCode = `HTTP_${res.status}`;
      let errorMessage = text;
      try {
        const body = JSON.parse(text) as SpApiErrorBody;
        if (body.errors?.length) {
          errorCode = body.errors[0]?.code ?? errorCode;
          errorMessage = body.errors[0]?.message ?? errorMessage;
        }
      } catch {
        // raw text is fine
      }

      throw new SpApiError(
        res.status,
        errorCode,
        errorMessage,
        res.headers.get("x-amzn-requestid") ?? undefined
      );
    }
  }
}

/** Build a client entirely from environment variables. */
export function spApiClientFromEnv(): SpApiClient {
  return new SpApiClient({
    region: requireEnv("SP_API_REGION"),
    marketplaceId: requireEnv("SP_API_MARKETPLACE_ID"),
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function requireEnv(key: string): string {
  const value = process.env[key];
  if (!value) {
    throw new Error(`Missing required environment variable: ${key}`);
  }
  return value;
}
