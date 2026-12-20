import "server-only";

import { createHash } from "node:crypto";
import { createClient } from "@supabase/supabase-js";

import {
  fetchJayShakthiOrderFormSlots,
  getOrderFormPostStatus,
  normalizeJayShakthiOrderFormUrl,
  type OrderFormSlot,
  type ProviderSlotFetchResult,
  SLOT_FAILURE_COOLDOWN_SECONDS,
  SLOT_LEASE_SECONDS,
  SLOT_MAX_CONCURRENCY,
  SLOT_SUCCESS_TTL_SECONDS,
} from "./order-form-slots";
import {
  createSlotCacheCoordinator,
  type SlotCacheClaim,
  type SlotCacheRecord,
  type SlotCacheStore,
} from "./slot-cache-coordinator";

type SlotCacheDatabaseRow = {
  status: unknown;
  slots: unknown;
  availability_complete: unknown;
  availability_exhausted: unknown;
  last_successful_check_at: unknown;
  last_attempted_check_at: unknown;
  next_eligible_check_at: unknown;
  last_error: unknown;
  lease_expires_at: unknown;
  lease_token?: unknown;
  should_fetch?: unknown;
};

function nullableTimestamp(value: unknown) {
  return typeof value === "string" && Number.isFinite(Date.parse(value))
    ? value
    : null;
}

function validSlots(value: unknown): OrderFormSlot[] | null {
  if (!Array.isArray(value)) return null;
  const slots: OrderFormSlot[] = [];

  for (const item of value) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) return null;
    const row = item as Record<string, unknown>;
    if (
      typeof row.dealType !== "string" ||
      !["Review", "Rating", "Order Only"].includes(row.dealType) ||
      typeof row.availableSlots !== "number" ||
      !Number.isSafeInteger(row.availableSlots) ||
      row.availableSlots < 0
    ) {
      return null;
    }
    slots.push({ dealType: row.dealType, availableSlots: row.availableSlots });
  }

  return slots;
}

function recordFromDatabaseRow(row: SlotCacheDatabaseRow): SlotCacheRecord {
  const status =
    row.status === "live" || row.status === "over" || row.status === "unknown"
      ? row.status
      : null;
  const slots = validSlots(row.slots);
  if (
    !status ||
    !slots ||
    typeof row.availability_complete !== "boolean" ||
    typeof row.availability_exhausted !== "boolean" ||
    (row.availability_exhausted === true &&
      (row.availability_complete !== true ||
        slots.length !== 0 ||
        status !== "over")) ||
    (status === "live" && !slots.some((slot) => slot.availableSlots > 0)) ||
    (status === "over" &&
      (!row.availability_complete ||
        slots.some((slot) => slot.availableSlots > 0) ||
        (slots.length === 0 && !row.availability_exhausted)))
  ) {
    throw new Error("The slot availability cache contains an invalid record.");
  }

  return {
    status,
    slots,
    complete: row.availability_complete === true,
    exhausted: row.availability_exhausted === true,
    lastSuccessfulCheckAt: nullableTimestamp(row.last_successful_check_at),
    lastAttemptedCheckAt: nullableTimestamp(row.last_attempted_check_at),
    nextEligibleCheckAt: nullableTimestamp(row.next_eligible_check_at),
    lastError: typeof row.last_error === "string" ? row.last_error : null,
    leaseExpiresAt: nullableTimestamp(row.lease_expires_at),
  };
}

function firstDatabaseRow(data: unknown): SlotCacheDatabaseRow {
  const row = Array.isArray(data) ? data[0] : data;
  if (typeof row !== "object" || row === null) {
    throw new Error("Supabase returned no slot availability cache record.");
  }
  return row as SlotCacheDatabaseRow;
}

function createSlotCacheStore(): SlotCacheStore {
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const missingVariables = [
    !supabaseUrl ? "NEXT_PUBLIC_SUPABASE_URL" : null,
    !serviceRoleKey ? "SUPABASE_SERVICE_ROLE_KEY" : null,
  ].filter((variable): variable is string => variable !== null);
  if (missingVariables.length > 0) {
    throw new Error(
      `Supabase slot cache configuration is missing: ${missingVariables.join(", ")}.`,
    );
  }
  if (!supabaseUrl || !serviceRoleKey) {
    throw new Error("Supabase slot cache configuration is incomplete.");
  }

  const supabase = createClient(supabaseUrl, serviceRoleKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  });

  return {
    async claim(
      urlHash,
      productId,
      leaseSeconds,
      maxConcurrency,
    ): Promise<SlotCacheClaim> {
      const { data, error } = await supabase.rpc("claim_product_slot_check", {
        p_url_hash: urlHash,
        p_product_id: productId,
        p_lease_seconds: leaseSeconds,
        p_max_concurrency: maxConcurrency,
      });
      if (error) throw error;

      const row = firstDatabaseRow(data);
      return {
        record: recordFromDatabaseRow(row),
        leaseToken:
          row.should_fetch === true && typeof row.lease_token === "string"
            ? row.lease_token
            : null,
      };
    },
    async complete(
      urlHash,
      leaseToken,
      result: ProviderSlotFetchResult,
      successTtlSeconds,
      failureCooldownSeconds,
    ) {
      const valid = result.kind === "valid";
      const { data, error } = await supabase.rpc("complete_product_slot_check", {
        p_url_hash: urlHash,
        p_lease_token: leaseToken,
        p_success: valid,
        p_status: valid
          ? getOrderFormPostStatus(result.availability)
          : null,
        p_slots: valid ? result.availability.slots : [],
        p_complete: valid ? result.availability.complete : false,
        p_exhausted: valid ? result.availability.exhausted : false,
        p_error: valid ? null : result.error,
        p_success_ttl_seconds: successTtlSeconds,
        p_failure_cooldown_seconds: failureCooldownSeconds,
      });
      if (error) throw error;
      return recordFromDatabaseRow(firstDatabaseRow(data));
    },
  };
}

let getCachedAvailability:
  | ReturnType<typeof createSlotCacheCoordinator>
  | undefined;

export async function getCachedOrderFormAvailability(
  value: string,
  productId: string | null,
) {
  const formUrl = normalizeJayShakthiOrderFormUrl(value);
  if (!formUrl) {
    return {
      status: "unknown" as const,
      freshness: "unavailable" as const,
      slots: [],
      complete: false,
      exhausted: false,
      lastSuccessfulCheckAt: null,
      lastAttemptedCheckAt: null,
      nextEligibleCheckAt: null,
    };
  }

  const urlHash = createHash("sha256").update(formUrl).digest("hex");
  if (!getCachedAvailability) {
    getCachedAvailability = createSlotCacheCoordinator(
      createSlotCacheStore(),
      fetchJayShakthiOrderFormSlots,
      {
        successTtlSeconds: SLOT_SUCCESS_TTL_SECONDS,
        failureCooldownSeconds: SLOT_FAILURE_COOLDOWN_SECONDS,
        leaseSeconds: SLOT_LEASE_SECONDS,
        maxConcurrency: SLOT_MAX_CONCURRENCY,
      },
    );
  }
  return getCachedAvailability(urlHash, formUrl, productId);
}
