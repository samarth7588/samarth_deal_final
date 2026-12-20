import assert from "node:assert/strict";
import test from "node:test";

import {
  createSlotCacheCoordinator,
} from "../app/_lib/slot-cache-coordinator.ts";
import { createSlotResponseCache } from "../app/_lib/slot-response-cache.ts";
import { effectiveProductPostStatus, manualStatusUpdate } from "../app/_lib/product-post-status.ts";

class MemorySlotStore {
  constructor(now) {
    this.now = now;
    this.records = new Map();
    this.nextToken = 0;
  }

  async claim(key, productId, leaseSeconds) {
    let record = this.records.get(key);
    if (!record) {
      record = {
        status: "unknown",
        slots: [],
        complete: false,
        exhausted: false,
        lastSuccessfulCheckAt: null,
        lastAttemptedCheckAt: null,
        nextEligibleCheckAt: null,
        lastError: null,
        leaseExpiresAt: null,
      };
      this.records.set(key, record);
    }

    const now = this.now();
    const nextEligible = record.nextEligibleCheckAt
      ? Date.parse(record.nextEligibleCheckAt)
      : Number.NEGATIVE_INFINITY;
    const leaseExpires = record.leaseExpiresAt
      ? Date.parse(record.leaseExpiresAt)
      : Number.NEGATIVE_INFINITY;
    if (nextEligible > now || leaseExpires > now) {
      return { record: { ...record }, leaseToken: null };
    }

    const leaseToken = `lease-${++this.nextToken}`;
    record.lastAttemptedCheckAt = new Date(now).toISOString();
    record.leaseExpiresAt = new Date(now + leaseSeconds * 1000).toISOString();
    record.productId = productId;
    record.leaseToken = leaseToken;
    return { record: { ...record }, leaseToken };
  }

  async complete(key, leaseToken, result, successTtlSeconds, failureCooldownSeconds) {
    const record = this.records.get(key);
    assert.equal(record.leaseToken, leaseToken);
    const now = this.now();

    if (result.kind === "valid") {
      record.slots = result.availability.slots;
      record.complete = result.availability.complete;
      record.exhausted = result.availability.exhausted;
      record.status = result.availability.slots.some((slot) => slot.availableSlots > 0)
        ? "live"
        : result.availability.complete &&
            (record.slots.length > 0 || result.availability.exhausted)
          ? "over"
          : "unknown";
      record.lastSuccessfulCheckAt = new Date(now).toISOString();
      record.lastError = null;
      record.nextEligibleCheckAt = new Date(
        now + successTtlSeconds * 1000,
      ).toISOString();
    } else {
      record.lastError = result.error;
      record.nextEligibleCheckAt = new Date(
        now + failureCooldownSeconds * 1000,
      ).toISOString();
    }

    record.leaseToken = null;
    record.leaseExpiresAt = null;
    return { ...record };
  }
}

function liveResult() {
  return {
    kind: "valid",
    availability: {
      formUrl: "https://deal.jayshakthimarketing.com/orderform?product_code=A",
      slots: [{ dealType: "Review", availableSlots: 2 }],
      complete: true,
      exhausted: false,
    },
  };
}

test("deduplicates simultaneous requests for the same normalized cache key", async () => {
  let now = Date.parse("2026-12-20T00:00:00.000Z");
  const store = new MemorySlotStore(() => now);
  let fetchCount = 0;
  const getAvailability = createSlotCacheCoordinator(
    store,
    async () => {
      fetchCount += 1;
      await new Promise((resolve) => setTimeout(resolve, 15));
      return liveResult();
    },
    { now: () => now },
  );

  const first = getAvailability("same-url-hash", "https://form.invalid", "post-1");
  const second = getAvailability("same-url-hash", "https://form.invalid", "post-2");
  const results = await Promise.all([first, second]);

  assert.equal(fetchCount, 1);
  assert.deepEqual(results[0], results[1]);
  assert.equal(results[0].status, "live");
});

test("reuses persistent cache until expiry, then refreshes once", async () => {
  let now = Date.parse("2026-12-20T00:00:00.000Z");
  const store = new MemorySlotStore(() => now);
  let fetchCount = 0;
  const getAvailability = createSlotCacheCoordinator(
    store,
    async () => {
      fetchCount += 1;
      return liveResult();
    },
    { now: () => now, successTtlSeconds: 300 },
  );

  assert.equal((await getAvailability("hash", "https://form.invalid", null)).freshness, "fresh");
  assert.equal((await getAvailability("hash", "https://form.invalid", null)).freshness, "fresh");
  assert.equal(fetchCount, 1);

  now += 301_000;
  assert.equal((await getAvailability("hash", "https://form.invalid", null)).freshness, "fresh");
  assert.equal(fetchCount, 2);
});

test("failure cooldown preserves the last valid result instead of overwriting it", async () => {
  let now = Date.parse("2026-12-20T00:00:00.000Z");
  const store = new MemorySlotStore(() => now);
  let fetchCount = 0;
  const getAvailability = createSlotCacheCoordinator(
    store,
    async () => {
      fetchCount += 1;
      return fetchCount === 1
        ? liveResult()
        : { kind: "unknown", error: "network" };
    },
    { now: () => now, successTtlSeconds: 300, failureCooldownSeconds: 300 },
  );

  await getAvailability("hash", "https://form.invalid", null);
  now += 301_000;
  const stale = await getAvailability("hash", "https://form.invalid", null);
  assert.equal(stale.status, "live");
  assert.equal(stale.freshness, "stale");
  assert.equal(stale.slots[0].availableSlots, 2);

  const cooldown = await getAvailability("hash", "https://form.invalid", null);
  assert.equal(cooldown.status, "live");
  assert.equal(cooldown.freshness, "stale");
  assert.equal(fetchCount, 2);
});

test("bounds concurrent upstream work for distinct URLs", async () => {
  let now = Date.parse("2026-12-20T00:00:00.000Z");
  const store = new MemorySlotStore(() => now);
  let active = 0;
  let maximumActive = 0;
  const getAvailability = createSlotCacheCoordinator(
    store,
    async () => {
      active += 1;
      maximumActive = Math.max(maximumActive, active);
      await new Promise((resolve) => setTimeout(resolve, 10));
      active -= 1;
      return liveResult();
    },
    { now: () => now, maxConcurrency: 2 },
  );

  await Promise.all(
    ["a", "b", "c", "d", "e"].map((key) =>
      getAvailability(key, "https://form.invalid", null),
    ),
  );
  assert.equal(maximumActive, 2);
});

test("client response cache deduplicates requests across component remounts", async () => {
  let now = Date.parse("2026-12-20T00:00:00.000Z");
  let loads = 0;
  const cache = createSlotResponseCache(() => now);
  const result = {
    status: "over",
    freshness: "fresh",
    slots: [{ dealType: "Review", availableSlots: 0 }],
    complete: true,
    exhausted: false,
    lastSuccessfulCheckAt: new Date(now).toISOString(),
    lastAttemptedCheckAt: new Date(now).toISOString(),
    nextEligibleCheckAt: new Date(now + 300_000).toISOString(),
  };
  const loader = async () => {
    loads += 1;
    return result;
  };

  await Promise.all([cache.get("url", loader), cache.get("url", loader)]);
  assert.equal((await cache.get("url", loader)).status, "over");
  assert.equal(loads, 1);

  now += 301_000;
  await cache.get("url", loader);
  assert.equal(loads, 2);
});

test("session cache survives a reload without extending the original freshness window", async () => {
  let now = Date.parse("2026-12-20T00:00:00.000Z");
  const storageData = new Map();
  const storage = {
    getItem: (key) => storageData.get(key) ?? null,
    setItem: (key, value) => storageData.set(key, value),
    removeItem: (key) => storageData.delete(key),
  };
  const result = {
    status: "live",
    freshness: "fresh",
    slots: [{ dealType: "Review", availableSlots: 5 }],
    complete: true,
    exhausted: false,
    lastSuccessfulCheckAt: new Date(now).toISOString(),
    lastAttemptedCheckAt: new Date(now).toISOString(),
    nextEligibleCheckAt: new Date(now + 300_000).toISOString(),
  };
  const firstTabCache = createSlotResponseCache(() => now, 500, () => storage);
  await firstTabCache.get("normalized-url", async () => result);

  now += 120_000;
  const afterReload = createSlotResponseCache(() => now, 500, () => storage);
  let loads = 0;
  const cached = await afterReload.get("normalized-url", async () => {
    loads += 1;
    return result;
  });
  assert.equal(cached.status, "live");
  assert.equal(cached.lastSuccessfulCheckAt, result.lastSuccessfulCheckAt);
  assert.equal(loads, 0);

  now += 181_000;
  const stale = await afterReload.get("normalized-url", async () => {
    loads += 1;
    return result;
  });
  assert.equal(stale.freshness, "stale");
  assert.equal(stale.lastSuccessfulCheckAt, result.lastSuccessfulCheckAt);
  assert.equal(loads, 1);
});

test("ignores corrupted session cache data and validates restored responses", async () => {
  const storageData = new Map([["samarth-deals:slot-availability:v1", "{invalid"]]);
  const storage = {
    getItem: (key) => storageData.get(key) ?? null,
    setItem: (key, value) => storageData.set(key, value),
    removeItem: (key) => storageData.delete(key),
  };
  const cache = createSlotResponseCache(Date.now, 500, () => storage);
  let loads = 0;
  const result = {
    status: "live",
    freshness: "fresh",
    slots: [{ dealType: "Review", availableSlots: 1 }],
    complete: true,
    exhausted: false,
    lastSuccessfulCheckAt: new Date().toISOString(),
    lastAttemptedCheckAt: new Date().toISOString(),
    nextEligibleCheckAt: new Date(Date.now() + 300_000).toISOString(),
  };
  await cache.get("key", async () => {
    loads += 1;
    return result;
  });
  assert.equal(loads, 1);
});

test("manual OVER wins over detected LIVE and an explicit LIVE action reopens it", () => {
  assert.equal(effectiveProductPostStatus("live", true, "live"), "over");
  assert.equal(effectiveProductPostStatus("over", null, "live"), "over");
  assert.equal(effectiveProductPostStatus("live", null, "over"), "over");
  assert.deepEqual(manualStatusUpdate("over"), {
    status: "over",
    manual_over: true,
  });
  assert.deepEqual(manualStatusUpdate("live"), {
    status: "live",
    manual_over: false,
  });
  assert.equal(
    effectiveProductPostStatus("over", false, "live"),
    "live",
  );
});
