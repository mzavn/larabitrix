import type { Env } from "../types";
import { sleep, throttle } from "../middleware/rate-limiter";

export class BitrixApiError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly httpStatus?: number
  ) {
    super(message);
    this.name = "BitrixApiError";
  }
}

export interface PagedResult<T> {
  items: T;
  total: number;
}

export interface BatchResult {
  results: Record<string, unknown>;
  totals: Record<string, number>;
  errors: Record<string, unknown>;
}

type BitrixBody<T> = {
  result?: T;
  total?: number;
  error?: string;
  error_description?: string;
};

const MAX_RETRIES = 3;

/** Throws if the webhook URL is not a valid HTTPS URL (guards against SSRF misconfiguration). */
function assertValidWebhookUrl(url: string): void {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new BitrixApiError("invalid_config", "BITRIX_WEBHOOK_URL is not a valid URL");
  }
  if (parsed.protocol !== "https:") {
    throw new BitrixApiError("invalid_config", "BITRIX_WEBHOOK_URL must use HTTPS");
  }
}

/** Serializes a nested params object to Bitrix-compatible query string (e.g. FILTER[ID]=1). */
function toQueryString(params: Record<string, unknown>, prefix = ""): string {
  const parts: string[] = [];
  for (const [k, v] of Object.entries(params)) {
    if (v === null || v === undefined) continue;
    const key = prefix ? `${prefix}[${k}]` : k;
    if (typeof v === "object" && !Array.isArray(v)) {
      parts.push(toQueryString(v as Record<string, unknown>, key));
    } else if (Array.isArray(v)) {
      (v as unknown[]).forEach((item, i) => {
        parts.push(`${encodeURIComponent(`${key}[${i}]`)}=${encodeURIComponent(String(item))}`);
      });
    } else {
      parts.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(v))}`);
    }
  }
  return parts.join("&");
}

/** Shared fetch+retry logic. Returns parsed body on success, throws on exhaustion. */
async function fetchBitrix<T>(
  url: string,
  params: Record<string, unknown>
): Promise<BitrixBody<T>> {
  for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
    // Pre-throttle: only waits if a prior call was made within the rate-limit window.
    // Old behavior slept 550ms unconditionally — wasting ~550ms on every first call.
    await throttle();

    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(params),
    });

    // Parse body first; guard against non-JSON responses (e.g. Bitrix HTML error pages on 500)
    let body: BitrixBody<T>;
    try {
      body = (await res.json()) as BitrixBody<T>;
    } catch {
      if (attempt < MAX_RETRIES - 1) {
        await sleep(Math.pow(2, attempt) * 1000);
        continue;
      }
      throw new BitrixApiError("parse_error", "non-JSON response from Bitrix", res.status);
    }

    // Bitrix application-level error — never retry, surface immediately
    if (body.error) {
      throw new BitrixApiError(
        body.error,
        body.error_description ?? body.error,
        res.status
      );
    }

    // HTTP-level server error — retry or exhaust
    if (res.status === 503 || res.status >= 500) {
      if (attempt < MAX_RETRIES - 1) {
        await sleep(Math.pow(2, attempt) * 1000);
        continue;
      }
      throw new BitrixApiError("rate_limit_exhausted", "max retries reached", res.status);
    }

    return body;
  }

  throw new BitrixApiError("rate_limit_exhausted", "max retries reached", 503);
}

export async function callApi<T = unknown>(
  env: Env,
  method: string,
  params: Record<string, unknown> = {}
): Promise<T> {
  assertValidWebhookUrl(env.BITRIX_WEBHOOK_URL);
  const url = `${env.BITRIX_WEBHOOK_URL.replace(/\/$/, "")}/${method}.json`;
  const body = await fetchBitrix<T>(url, params);
  return body.result as T;
}

/** Like callApi but also returns the `total` count from paged list responses. */
export async function callApiPaged<T = unknown>(
  env: Env,
  method: string,
  params: Record<string, unknown> = {}
): Promise<PagedResult<T>> {
  assertValidWebhookUrl(env.BITRIX_WEBHOOK_URL);
  const url = `${env.BITRIX_WEBHOOK_URL.replace(/\/$/, "")}/${method}.json`;
  const body = await fetchBitrix<T>(url, params);
  return { items: body.result as T, total: body.total ?? 0 };
}

/**
 * Sends multiple Bitrix24 API calls in a single HTTP request using the batch endpoint.
 * Counts as 1 call toward the 2 req/s rate limit, regardless of how many commands are included.
 * Ideal for combining schema fetch + data fetch on cold isolate starts.
 */
export async function callApiBatch(
  env: Env,
  commands: Record<string, { method: string; params?: Record<string, unknown> }>
): Promise<BatchResult> {
  assertValidWebhookUrl(env.BITRIX_WEBHOOK_URL);
  const url = `${env.BITRIX_WEBHOOK_URL.replace(/\/$/, "")}/batch.json`;

  const cmd: Record<string, string> = {};
  for (const [key, { method, params = {} }] of Object.entries(commands)) {
    const qs = toQueryString(params);
    cmd[key] = qs ? `${method}?${qs}` : method;
  }

  type BatchBody = {
    result: Record<string, unknown>;
    result_total: Record<string, number>;
    result_error: Record<string, unknown>;
  };

  const body = await fetchBitrix<BatchBody>(url, { halt: 0, cmd });
  const inner = body.result!;
  return {
    results: inner.result as Record<string, unknown>,
    totals: (inner.result_total ?? {}) as Record<string, number>,
    errors: (inner.result_error ?? {}) as Record<string, unknown>,
  };
}
