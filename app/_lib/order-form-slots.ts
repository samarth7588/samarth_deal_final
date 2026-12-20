export type OrderFormSlot = {
  dealType: string;
  availableSlots: number;
};

export type OrderFormSlotAvailability = {
  formUrl: string;
  slots: OrderFormSlot[];
  complete: boolean;
  exhausted: boolean;
};

export type OrderFormPostStatus = "live" | "over";
export type SlotAvailabilityStatus = OrderFormPostStatus | "unknown";
export const SLOT_SUCCESS_TTL_SECONDS = 300;
export const SLOT_FAILURE_COOLDOWN_SECONDS = 300;
export const SLOT_CHECKING_RETRY_SECONDS = 10;
export const SLOT_LEASE_SECONDS = 30;
export const SLOT_MAX_CONCURRENCY = 3;
export const SLOT_STALE_RETENTION_MS = 24 * 60 * 60 * 1000;
export type SlotAvailabilityFreshness =
  | "fresh"
  | "stale"
  | "unavailable"
  | "checking";

export type SlotAvailabilityResponse = {
  status: SlotAvailabilityStatus;
  freshness: SlotAvailabilityFreshness;
  slots: OrderFormSlot[];
  complete: boolean;
  exhausted: boolean;
  lastSuccessfulCheckAt: string | null;
  lastAttemptedCheckAt: string | null;
  nextEligibleCheckAt: string | null;
};

export type ProviderSlotFetchResult =
  | { kind: "valid"; availability: OrderFormSlotAvailability }
  | {
      kind: "unknown";
      error:
        | "configuration"
        | "http"
        | "network"
        | "timeout"
        | "response_too_large"
        | "invalid_response";
    };

const jayShakthiOrderFormHost = "deal.jayshakthimarketing.com";
const requestTimeoutMs = 5_000;
const maximumResponseLength = 1_000_000;
const knownDealTypes = new Map([
  ["review", "Review"],
  ["rating", "Rating"],
  ["order only", "Order Only"],
]);

function decodeText(value: string) {
  return value
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&(?:apos|#0*39);/gi, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, code: string) => String.fromCodePoint(Number.parseInt(code, 16)))
    .replace(/&#(\d+);/g, (_, code: string) => String.fromCodePoint(Number.parseInt(code, 10)));
}

function normalizeUrl(value: string) {
  return decodeText(value)
    .replace(/\\([&()[\]])/g, "$1")
    .replace(/[.,!?;:]+$/, "")
    .replace(/[\])}*]+$/, "");
}

function isJayShakthiOrderForm(url: URL) {
  const hostname = url.hostname.toLowerCase().replace(/^www\./, "");
  const pathname = url.pathname.replace(/\/+$/, "");
  return (
    url.protocol === "https:" &&
    !url.port &&
    hostname === jayShakthiOrderFormHost &&
    pathname === "/orderform"
  );
}

export function normalizeJayShakthiOrderFormUrl(value: string) {
  try {
    const url = new URL(value);
    if (!isJayShakthiOrderForm(url)) return null;
    if (url.username || url.password || !url.searchParams.get("product_code")) {
      return null;
    }
    url.pathname = "/orderform";
    url.hash = "";
    url.searchParams.sort();
    return url.toString();
  } catch {
    return null;
  }
}

export function getJayShakthiOrderFormUrl(description: string) {
  const normalizedDescription = decodeText(description);
  const candidates = normalizedDescription.match(/https?:\/\/[^\s<>"'`]+/gi) ?? [];

  for (const candidate of candidates) {
    const normalizedUrl = normalizeUrl(candidate);
    try {
      const url = new URL(normalizedUrl);
      if (isJayShakthiOrderForm(url)) return url.toString();
    } catch {
      // Keep looking; malformed links elsewhere in a message must not hide a valid order form.
    }
  }

  return null;
}

export function getOrderFormPostStatus(
  availability: OrderFormSlotAvailability | null,
): OrderFormPostStatus | null {
  if (!availability) return null;
  if (
    !Array.isArray(availability.slots) ||
    typeof availability.complete !== "boolean" ||
    typeof availability.exhausted !== "boolean" ||
    (availability.exhausted &&
      (!availability.complete || availability.slots.length !== 0)) ||
    availability.slots.some(
      (slot) =>
        typeof slot?.dealType !== "string" ||
        !knownDealTypes.has(slot.dealType.replace(/\s+/g, " ").trim().toLowerCase()) ||
        typeof slot.availableSlots !== "number" ||
        !Number.isSafeInteger(slot.availableSlots) ||
        slot.availableSlots < 0,
    )
  ) {
    return null;
  }
  if (availability.slots.some((slot) => slot.availableSlots > 0)) return "live";
  if (!availability.complete) return null;
  if (availability.slots.length === 0) {
    return availability.exhausted ? "over" : null;
  }
  return "over";
}

type ParsedSlots = {
  slots: OrderFormSlot[];
  validEntryCount: number;
  invalidEntryCount: number;
};

function parseSlotEntries(value: unknown): ParsedSlots | null {
  if (!Array.isArray(value)) return null;
  const seenDealTypes = new Set<string>();
  const invalidDealTypes = new Set<string>();
  const slotsByDealType = new Map<string, OrderFormSlot>();
  let validEntryCount = 0;
  let invalidEntryCount = 0;

  for (const deal of value) {
    if (typeof deal !== "object" || deal === null || Array.isArray(deal)) {
      invalidEntryCount += 1;
      continue;
    }
    const record = deal as Record<string, unknown>;
    if (typeof record.type_name !== "string") {
      invalidEntryCount += 1;
      continue;
    }

    const dealTypeKey = record.type_name.replace(/\s+/g, " ").trim().toLowerCase();
    const dealType = knownDealTypes.get(dealTypeKey);
    const rawCount = record.remaining;
    if (!dealType || !Object.hasOwn(record, "remaining")) {
      invalidEntryCount += 1;
      continue;
    }

    if (seenDealTypes.has(dealTypeKey)) {
      invalidDealTypes.add(dealTypeKey);
      slotsByDealType.delete(dealTypeKey);
      invalidEntryCount += 1;
      continue;
    }
    seenDealTypes.add(dealTypeKey);

    if (
      !(
        (typeof rawCount === "number" && Number.isSafeInteger(rawCount)) ||
        (typeof rawCount === "string" && /^\d+$/.test(rawCount.trim()))
      )
    ) {
      invalidDealTypes.add(dealTypeKey);
      invalidEntryCount += 1;
      continue;
    }

    const availableSlots = Number(rawCount);
    if (!Number.isSafeInteger(availableSlots) || availableSlots < 0) {
      invalidDealTypes.add(dealTypeKey);
      invalidEntryCount += 1;
      continue;
    }
    validEntryCount += 1;
    slotsByDealType.set(dealTypeKey, { dealType, availableSlots });
  }

  for (const dealTypeKey of invalidDealTypes) {
    slotsByDealType.delete(dealTypeKey);
  }

  return {
    slots: [...slotsByDealType.values()],
    validEntryCount,
    invalidEntryCount,
  };
}

function validResponseSlots(value: unknown): OrderFormSlot[] | null {
  if (!Array.isArray(value)) return null;
  const slots: OrderFormSlot[] = [];
  const seenDealTypes = new Set<string>();

  for (const slot of value) {
    if (typeof slot !== "object" || slot === null || Array.isArray(slot)) return null;
    const record = slot as Record<string, unknown>;
    if (
      typeof record.dealType !== "string" ||
      typeof record.availableSlots !== "number" ||
      !Number.isSafeInteger(record.availableSlots) ||
      record.availableSlots < 0
    ) {
      return null;
    }

    const dealTypeKey = record.dealType.replace(/\s+/g, " ").trim().toLowerCase();
    const dealType = knownDealTypes.get(dealTypeKey);
    if (!dealType || seenDealTypes.has(dealTypeKey)) return null;
    seenDealTypes.add(dealTypeKey);
    slots.push({ dealType, availableSlots: record.availableSlots });
  }

  return slots;
}

function attributeValue(tag: string, name: string) {
  const match = tag.match(new RegExp(`\\b${name}\\s*=\\s*(["'])([\\s\\S]*?)\\1`, "i"));
  return match ? match[2] : null;
}

function hasConfigurationError(html: string) {
  const text = decodeText(
    html
      .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
      .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " "),
  ).toLowerCase();
  return /invalid\s+json|invalid\s+form|form\s+configuration|configuration\s+error|unable\s+to\s+load\s+form|failed\s+to\s+load\s+form/.test(text);
}

export type ParsedOrderFormAvailability = {
  slots: OrderFormSlot[];
  complete: boolean;
  exhausted: boolean;
};

export function parseJayShakthiOrderFormAvailability(
  html: string,
  productCode: string,
): ParsedOrderFormAvailability | null {
  if (!productCode || hasConfigurationError(html)) return null;

  const matchingOptions = [...html.matchAll(/<option\b[^>]*>/gi)].filter(
    (match) => decodeText(attributeValue(match[0], "value") ?? "") === productCode,
  );
  if (matchingOptions.length !== 1) return null;

  const encodedDeals = attributeValue(matchingOptions[0][0], "data-available-deals");
  if (encodedDeals === null) return null;

  try {
    const parsedSlots = parseSlotEntries(JSON.parse(decodeText(encodedDeals)));
    if (!parsedSlots) return null;

    const option = matchingOptions[0][0];
    const completenessDeclared =
      attributeValue(option, "data-available-deals-complete")?.toLowerCase() === "true";
    const exhaustionDeclared =
      attributeValue(option, "data-available-deals-exhausted")?.toLowerCase() === "true";
    const isEmpty = parsedSlots.validEntryCount === 0 && parsedSlots.invalidEntryCount === 0;
    const exhausted = completenessDeclared && exhaustionDeclared && isEmpty;

    return {
      slots: parsedSlots.slots,
      complete:
        parsedSlots.invalidEntryCount === 0 &&
        (completenessDeclared || parsedSlots.validEntryCount > 0),
      exhausted,
    };
  } catch {
    return null;
  }
}

export function parseJayShakthiOrderFormSlots(
  html: string,
  productCode: string,
): OrderFormSlot[] | null {
  return parseJayShakthiOrderFormAvailability(html, productCode)?.slots ?? null;
}

async function readBoundedBody(response: Response) {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalLength = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    totalLength += value.byteLength;
    if (totalLength > maximumResponseLength) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }

  const body = new Uint8Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(body);
}

export async function fetchJayShakthiOrderFormSlots(
  formUrl: string,
  fetcher: typeof fetch = fetch,
): Promise<ProviderSlotFetchResult> {
  const normalizedUrl = normalizeJayShakthiOrderFormUrl(formUrl);
  if (!normalizedUrl) return { kind: "unknown", error: "invalid_response" };

  const productCode = new URL(normalizedUrl).searchParams.get("product_code");
  if (!productCode) return { kind: "unknown", error: "invalid_response" };

  try {
    const response = await fetcher(normalizedUrl, {
      headers: { "user-agent": "OrderOnline order-form slot checker/1.0" },
      redirect: "manual",
      signal: AbortSignal.timeout(requestTimeoutMs),
    });
    if (!response.ok) return { kind: "unknown", error: "http" };

    const html = await readBoundedBody(response);
    if (html === null) return { kind: "unknown", error: "response_too_large" };
    const parsedAvailability = parseJayShakthiOrderFormAvailability(
      html,
      productCode,
    );
    if (!parsedAvailability) {
      return {
        kind: "unknown",
        error: hasConfigurationError(html) ? "configuration" : "invalid_response",
      };
    }

    const availability = {
      formUrl: normalizedUrl,
      ...parsedAvailability,
    };
    if (!getOrderFormPostStatus(availability)) {
      return { kind: "unknown", error: "invalid_response" };
    }

    return {
      kind: "valid",
      availability,
    };
  } catch (error) {
    return {
      kind: "unknown",
      error: error instanceof Error && error.name === "TimeoutError" ? "timeout" : "network",
    };
  }
}

export function orderFormPostStatusFromResponse(value: unknown): OrderFormPostStatus | null {
  const response = slotAvailabilityFromResponse(value);
  return response?.status === "live" || response?.status === "over"
    ? response.status
    : null;
}

export function slotAvailabilityFromResponse(
  value: unknown,
  now = Date.now(),
  successTtlSeconds = 300,
): SlotAvailabilityResponse | null {
  if (typeof value !== "object" || value === null) return null;
  const record = value as Record<string, unknown>;
  const slots = validResponseSlots(record.slots);
  const status = record.status;
  const freshness = record.freshness;
  const complete = record.complete;
  const exhausted = record.exhausted;
  const allowedFreshness: SlotAvailabilityFreshness[] = [
    "fresh",
    "stale",
    "unavailable",
    "checking",
  ];

  if (
    !slots ||
    (status !== "live" && status !== "over" && status !== "unknown") ||
    typeof complete !== "boolean" ||
    typeof exhausted !== "boolean" ||
    typeof freshness !== "string" ||
    !allowedFreshness.includes(freshness as SlotAvailabilityFreshness)
  ) {
    return null;
  }

  if (exhausted && (!complete || slots.length !== 0 || status !== "over")) {
    return null;
  }
  if (status === "live" && !slots.some((slot) => slot.availableSlots > 0)) return null;
  if (
    status === "over" &&
    (!complete ||
      slots.some((slot) => slot.availableSlots > 0) ||
      (slots.length === 0 && !exhausted))
  ) {
    return null;
  }

  const optionalTimestamp = (timestamp: unknown) =>
    timestamp === null || (typeof timestamp === "string" && Number.isFinite(Date.parse(timestamp)));

  if (
    !optionalTimestamp(record.lastSuccessfulCheckAt) ||
    !optionalTimestamp(record.lastAttemptedCheckAt) ||
    !optionalTimestamp(record.nextEligibleCheckAt)
  ) {
    return null;
  }

  const lastSuccessfulCheckAt = record.lastSuccessfulCheckAt as string | null;
  if (
    (status === "live" || status === "over") &&
    lastSuccessfulCheckAt === null
  ) {
    return null;
  }
  const isExpired =
    lastSuccessfulCheckAt !== null &&
    now - Date.parse(lastSuccessfulCheckAt) >= successTtlSeconds * 1000;

  return {
    status,
    freshness:
      (status === "live" || status === "over") &&
      freshness === "fresh" &&
      isExpired
        ? "stale"
        : (freshness as SlotAvailabilityFreshness),
    slots,
    complete,
    exhausted,
    lastSuccessfulCheckAt,
    lastAttemptedCheckAt: record.lastAttemptedCheckAt as string | null,
    nextEligibleCheckAt: record.nextEligibleCheckAt as string | null,
  };
}
