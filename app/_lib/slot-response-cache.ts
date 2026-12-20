import {
  SLOT_FAILURE_COOLDOWN_SECONDS,
  SLOT_CHECKING_RETRY_SECONDS,
  SLOT_STALE_RETENTION_MS,
  SLOT_SUCCESS_TTL_SECONDS,
  slotAvailabilityFromResponse,
  type SlotAvailabilityResponse,
} from "./order-form-slots.ts";

const storageKey = "samarth-deals:slot-availability:v1";
const storageVersion = 1;
const failedRequestRetryMs = SLOT_FAILURE_COOLDOWN_SECONDS * 1000;

type CacheEntry = {
  result: SlotAvailabilityResponse | null;
  refreshAt: number;
  retainUntil: number;
};

type CacheListener = (result: SlotAvailabilityResponse | null) => void;

type InFlightRequest = {
  promise: Promise<SlotAvailabilityResponse | null>;
  listeners: Set<CacheListener>;
};

type SessionStorageLike = Pick<Storage, "getItem" | "setItem" | "removeItem">;

function browserSessionStorage(): SessionStorageLike | null {
  if (typeof window === "undefined") return null;
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
}

function expiryFor(result: SlotAvailabilityResponse | null, now: number) {
  if (!result) {
    return { refreshAt: now + failedRequestRetryMs, retainUntil: now + failedRequestRetryMs };
  }

  if (result.freshness === "checking" && !result.nextEligibleCheckAt) {
    const retryAt = now + SLOT_CHECKING_RETRY_SECONDS * 1000;
    return { refreshAt: retryAt, retainUntil: retryAt };
  }

  const nextEligibleAt = result.nextEligibleCheckAt
    ? Date.parse(result.nextEligibleCheckAt)
    : Number.NaN;
  const successfulAt = result.lastSuccessfulCheckAt
    ? Date.parse(result.lastSuccessfulCheckAt)
    : Number.NaN;
  const fallbackRefreshAt = Number.isFinite(successfulAt)
    ? successfulAt + SLOT_SUCCESS_TTL_SECONDS * 1000
    : now + failedRequestRetryMs;
  const refreshAt = Number.isFinite(nextEligibleAt)
    ? nextEligibleAt
    : fallbackRefreshAt;
  const retainUntil = Number.isFinite(successfulAt)
    ? Math.max(refreshAt, successfulAt + SLOT_STALE_RETENTION_MS)
    : Math.max(refreshAt, now + failedRequestRetryMs);

  return { refreshAt, retainUntil };
}

export function createSlotResponseCache(
  now: () => number = Date.now,
  maximumEntries = 500,
  storage: () => SessionStorageLike | null = browserSessionStorage,
) {
  const responses = new Map<string, CacheEntry>();
  const inFlight = new Map<string, InFlightRequest>();
  let hydrated = false;

  function prune() {
    const currentTime = now();
    for (const [key, entry] of responses) {
      if (entry.retainUntil <= currentTime) responses.delete(key);
    }
    while (responses.size > maximumEntries) {
      const oldestKey = responses.keys().next().value;
      if (oldestKey === undefined) break;
      responses.delete(oldestKey);
    }
  }

  function persist() {
    prune();
    const session = storage();
    if (!session) return;
    try {
      const entries = [...responses].map(([key, entry]) => ({
        key,
        result: entry.result,
        refreshAt: entry.refreshAt,
        retainUntil: entry.retainUntil,
      }));
      session.setItem(storageKey, JSON.stringify({ version: storageVersion, entries }));
    } catch {
      // Session storage is optional; the in-memory cache remains usable.
    }
  }

  function hydrate() {
    if (hydrated) return;
    hydrated = true;
    const session = storage();
    if (!session) return;

    try {
      const serialized = session.getItem(storageKey);
      if (!serialized) return;
      const parsed: unknown = JSON.parse(serialized);
      if (
        typeof parsed !== "object" ||
        parsed === null ||
        !("version" in parsed) ||
        parsed.version !== storageVersion ||
        !("entries" in parsed) ||
        !Array.isArray(parsed.entries)
      ) {
        session.removeItem(storageKey);
        return;
      }

      for (const value of parsed.entries) {
        if (typeof value !== "object" || value === null) continue;
        const entry = value as Record<string, unknown>;
        if (
          typeof entry.key !== "string" ||
          typeof entry.refreshAt !== "number" ||
          !Number.isFinite(entry.refreshAt) ||
          typeof entry.retainUntil !== "number" ||
          !Number.isFinite(entry.retainUntil) ||
          entry.retainUntil <= now()
        ) {
          continue;
        }
        const result =
          entry.result === null
            ? null
            : slotAvailabilityFromResponse(entry.result, now());
        if (entry.result !== null && !result) continue;
        responses.set(entry.key, {
          result,
          refreshAt: entry.refreshAt,
          retainUntil: entry.retainUntil,
        });
      }
      prune();
    } catch {
      try {
        session.removeItem(storageKey);
      } catch {
        // A blocked storage API must not prevent availability checks.
      }
    }
  }

  function peek(key: string) {
    hydrate();
    prune();
    const entry = responses.get(key);
    if (!entry?.result) return null;
    responses.delete(key);
    responses.set(key, entry);
    return slotAvailabilityFromResponse(entry.result, now());
  }

  function has(key: string) {
    hydrate();
    prune();
    return responses.has(key);
  }

  function storeResult(
    key: string,
    result: SlotAvailabilityResponse | null,
  ): SlotAvailabilityResponse | null {
    const current = responses.get(key);
    const parsedResult = result
      ? slotAvailabilityFromResponse(result, now())
      : null;

    if (!parsedResult && current?.result) {
      const failedAt = now();
      current.result = slotAvailabilityFromResponse(
        {
          ...current.result,
          freshness: "stale",
        },
        failedAt,
      );
      current.refreshAt = failedAt + failedRequestRetryMs;
      responses.delete(key);
      responses.set(key, current);
      persist();
      return current.result;
    }

    if (!parsedResult) {
      const expiry = expiryFor(null, now());
      responses.set(key, { result: null, ...expiry });
      persist();
      return null;
    }

    const existingSuccessfulAt = current?.result?.lastSuccessfulCheckAt
      ? Date.parse(current.result.lastSuccessfulCheckAt)
      : Number.NEGATIVE_INFINITY;
    const incomingSuccessfulAt = parsedResult.lastSuccessfulCheckAt
      ? Date.parse(parsedResult.lastSuccessfulCheckAt)
      : Number.NEGATIVE_INFINITY;
    const existingAttemptedAt = current?.result?.lastAttemptedCheckAt
      ? Date.parse(current.result.lastAttemptedCheckAt)
      : Number.NEGATIVE_INFINITY;
    const incomingAttemptedAt = parsedResult.lastAttemptedCheckAt
      ? Date.parse(parsedResult.lastAttemptedCheckAt)
      : Number.NEGATIVE_INFINITY;
    const isOlder =
      current?.result &&
      (incomingSuccessfulAt < existingSuccessfulAt ||
        (incomingSuccessfulAt === existingSuccessfulAt &&
          incomingAttemptedAt < existingAttemptedAt));

    if (isOlder) return slotAvailabilityFromResponse(current.result, now());

    const expiry = expiryFor(parsedResult, now());
    responses.delete(key);
    responses.set(key, { result: parsedResult, ...expiry });
    persist();
    return parsedResult;
  }

  function load(
    key: string,
    loader: () => Promise<SlotAvailabilityResponse | null>,
    listener?: CacheListener,
  ) {
    const existing = inFlight.get(key);
    if (existing) {
      if (listener) existing.listeners.add(listener);
      return existing.promise;
    }

    const listeners = new Set<CacheListener>();
    if (listener) listeners.add(listener);
    const request = loader()
      .catch(() => null)
      .then((result) => {
        const stored = storeResult(key, result);
        for (const notify of listeners) notify(stored);
        return stored;
      })
      .finally(() => inFlight.delete(key));
    inFlight.set(key, { promise: request, listeners });
    return request;
  }

  function get(
    key: string,
    loader: () => Promise<SlotAvailabilityResponse | null>,
    onRevalidated?: CacheListener,
  ) {
    hydrate();
    prune();
    const entry = responses.get(key);
    if (entry && entry.refreshAt > now()) {
      return Promise.resolve(entry.result
        ? slotAvailabilityFromResponse(entry.result, now())
        : null);
    }

    if (entry?.result) {
      const stale = slotAvailabilityFromResponse(entry.result, now());
      void load(key, loader, onRevalidated);
      return Promise.resolve(stale);
    }

    return load(key, loader, onRevalidated);
  }

  return { get, has, peek };
}
