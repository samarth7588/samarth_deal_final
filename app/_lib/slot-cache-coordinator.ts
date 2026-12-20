import type {
  OrderFormSlot,
  ProviderSlotFetchResult,
  SlotAvailabilityResponse,
} from "./order-form-slots.ts";
import {
  SLOT_FAILURE_COOLDOWN_SECONDS,
  SLOT_LEASE_SECONDS,
  SLOT_MAX_CONCURRENCY,
  SLOT_SUCCESS_TTL_SECONDS,
} from "./order-form-slots.ts";

export type SlotCacheRecord = {
  status: "live" | "over" | "unknown";
  slots: OrderFormSlot[];
  complete: boolean;
  exhausted: boolean;
  lastSuccessfulCheckAt: string | null;
  lastAttemptedCheckAt: string | null;
  nextEligibleCheckAt: string | null;
  lastError: string | null;
  leaseExpiresAt: string | null;
};

export type SlotCacheClaim = {
  record: SlotCacheRecord;
  leaseToken: string | null;
};

export interface SlotCacheStore {
  claim(
    urlHash: string,
    productId: string | null,
    leaseSeconds: number,
    maxConcurrency: number,
  ): Promise<SlotCacheClaim>;
  complete(
    urlHash: string,
    leaseToken: string,
    result: ProviderSlotFetchResult,
    successTtlSeconds: number,
    failureCooldownSeconds: number,
  ): Promise<SlotCacheRecord>;
}

export type SlotAvailabilityFetcher = (
  formUrl: string,
) => Promise<ProviderSlotFetchResult>;

export type SlotCacheCoordinatorOptions = {
  successTtlSeconds?: number;
  failureCooldownSeconds?: number;
  leaseSeconds?: number;
  maxConcurrency?: number;
  now?: () => number;
};

function responseFromRecord(
  record: SlotCacheRecord,
  now: number,
  successTtlSeconds: number,
): SlotAvailabilityResponse {
  const successfulAt = record.lastSuccessfulCheckAt
    ? Date.parse(record.lastSuccessfulCheckAt)
    : Number.NaN;
  const hasSuccessfulResult = Number.isFinite(successfulAt);
  const isFresh =
    hasSuccessfulResult && now - successfulAt < successTtlSeconds * 1000;
  const isChecking =
    !hasSuccessfulResult &&
    record.leaseExpiresAt !== null &&
    Date.parse(record.leaseExpiresAt) > now;

  return {
    status: record.status,
    freshness: isFresh
      ? "fresh"
      : hasSuccessfulResult
        ? "stale"
        : isChecking
          ? "checking"
          : record.lastError
            ? "unavailable"
            : "checking",
    slots: record.slots,
    complete: record.complete,
    exhausted: record.exhausted,
    lastSuccessfulCheckAt: record.lastSuccessfulCheckAt,
    lastAttemptedCheckAt: record.lastAttemptedCheckAt,
    nextEligibleCheckAt: record.nextEligibleCheckAt,
  };
}

function createSemaphore(limit: number) {
  let active = 0;
  const waiting: Array<() => void> = [];

  return async function run<T>(task: () => Promise<T>): Promise<T> {
    if (active >= limit) {
      await new Promise<void>((resolve) => waiting.push(resolve));
    }
    active += 1;
    try {
      return await task();
    } finally {
      active -= 1;
      waiting.shift()?.();
    }
  };
}

export function createSlotCacheCoordinator(
  store: SlotCacheStore,
  fetchAvailability: SlotAvailabilityFetcher,
  options: SlotCacheCoordinatorOptions = {},
) {
  const successTtlSeconds = options.successTtlSeconds ?? SLOT_SUCCESS_TTL_SECONDS;
  const failureCooldownSeconds =
    options.failureCooldownSeconds ?? SLOT_FAILURE_COOLDOWN_SECONDS;
  const leaseSeconds = options.leaseSeconds ?? SLOT_LEASE_SECONDS;
  const now = options.now ?? Date.now;
  const runBounded = createSemaphore(options.maxConcurrency ?? SLOT_MAX_CONCURRENCY);
  const inFlight = new Map<string, Promise<SlotAvailabilityResponse>>();

  return function getAvailability(
    urlHash: string,
    formUrl: string,
    productId: string | null,
  ): Promise<SlotAvailabilityResponse> {
    const pending = inFlight.get(urlHash);
    if (pending) return pending;

    const request = runBounded(async () => {
      const claim = await store.claim(
        urlHash,
        productId,
        leaseSeconds,
        options.maxConcurrency ?? SLOT_MAX_CONCURRENCY,
      );
      if (!claim.leaseToken) {
        return responseFromRecord(claim.record, now(), successTtlSeconds);
      }

      const result = await fetchAvailability(formUrl);
      const record = await store.complete(
        urlHash,
        claim.leaseToken,
        result,
        successTtlSeconds,
        failureCooldownSeconds,
      );
      return responseFromRecord(record, now(), successTtlSeconds);
    }).finally(() => {
      inFlight.delete(urlHash);
    });

    inFlight.set(urlHash, request);
    return request;
  };
}
