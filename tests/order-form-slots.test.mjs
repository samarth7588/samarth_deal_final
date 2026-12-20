import assert from "node:assert/strict";
import test from "node:test";

import {
  fetchJayShakthiOrderFormSlots,
  getJayShakthiOrderFormUrl,
  getOrderFormPostStatus,
  orderFormPostStatusFromResponse,
  parseJayShakthiOrderFormSlots,
  normalizeJayShakthiOrderFormUrl,
  slotAvailabilityFromResponse,
} from "../app/_lib/order-form-slots.ts";

const productUrl =
  "https://deal.jayshakthimarketing.com/orderform?product_code=Product_A&deal_type_id=123";

test("finds a Jay Shakthi order form in a WhatsApp-style Markdown message", () => {
  const description =
    "📝 *Order Form:* [**Open**](https://deal.jayshakthimarketing.com/orderform?product_code=Unigen_WiFiDongle5g_Az\\&deal_type_id=7079\\&mediator_name=Samarth)";

  assert.equal(
    getJayShakthiOrderFormUrl(description),
    "https://deal.jayshakthimarketing.com/orderform?product_code=Unigen_WiFiDongle5g_Az&deal_type_id=7079&mediator_name=Samarth",
  );
});

test("rejects unsupported hosts and form paths", () => {
  assert.equal(
    getJayShakthiOrderFormUrl("https://example.com/orderform?deal_type_id=7079"),
    null,
  );
  assert.equal(
    getJayShakthiOrderFormUrl("https://deal.jayshakthimarketing.com/other"),
    null,
  );
});

test("normalizes equivalent order-form URLs without merging distinct product parameters", () => {
  const first =
    "https://deal.jayshakthimarketing.com/orderform?product_code=A&deal_type_id=1&mediator_name=Samarth";
  const reordered =
    "https://deal.jayshakthimarketing.com/orderform?mediator_name=Samarth&deal_type_id=1&product_code=A";
  assert.equal(
    normalizeJayShakthiOrderFormUrl(first),
    normalizeJayShakthiOrderFormUrl(reordered),
  );
  assert.notEqual(
    normalizeJayShakthiOrderFormUrl(first),
    normalizeJayShakthiOrderFormUrl(first.replace("product_code=A", "product_code=B")),
  );
  assert.equal(
    normalizeJayShakthiOrderFormUrl(
      "https://deal.jayshakthimarketing.com:444/orderform?product_code=A",
    ),
    null,
  );
});

test("reads product-specific Review and Rating counts from embedded JSON", () => {
  const html =
    '<option value="Product_A" data-available-deals=\'[{&quot;type_name&quot;:&quot;Review&quot;,&quot;remaining&quot;:1},{&quot;type_name&quot;:&quot;Rating&quot;,&quot;remaining&quot;:0}]\'>';

  assert.deepEqual(parseJayShakthiOrderFormSlots(html, "Product_A"), [
    { dealType: "Review", availableSlots: 1 },
    { dealType: "Rating", availableSlots: 0 },
  ]);
});

test("requires explicit exhaustion metadata for an empty product-specific array", async () => {
  const result = await fetchJayShakthiOrderFormSlots(
    productUrl,
    async () =>
      new Response(
        '<option value="Product_A" data-available-deals="[]" data-available-deals-complete="true" data-available-deals-exhausted="true"></option>',
        { status: 200 },
      ),
  );

  assert.equal(result.kind, "valid");
  assert.deepEqual(result.availability.slots, []);
  assert.equal(getOrderFormPostStatus(result.availability), "over");
});

test("supports Order Only and multiple available categories", () => {
  assert.deepEqual(
    parseJayShakthiOrderFormSlots(
      '<option value="Product_A" data-available-deals=\'[{"type_name":"Order Only","remaining":"2"},{"type_name":"Rating","remaining":0}]\'></option>',
      "Product_A",
    ),
    [
      { dealType: "Order Only", availableSlots: 2 },
      { dealType: "Rating", availableSlots: 0 },
    ],
  );
  assert.equal(
    getOrderFormPostStatus({
      formUrl: productUrl,
      slots: [
        { dealType: "Review", availableSlots: 0 },
        { dealType: "Rating", availableSlots: 2 },
      ],
      complete: true,
      exhausted: false,
    }),
    "live",
  );
});

test("preserves an independently valid positive category when another category is invalid", async () => {
  const result = await fetchJayShakthiOrderFormSlots(
    productUrl,
    async () => new Response(
      '<option value="Product_A" data-available-deals=\'[{"type_name":"Review","remaining":5},{"type_name":"Rating","remaining":""}]\'></option>',
      { status: 200 },
    ),
  );
  assert.equal(result.kind, "valid");
  assert.equal(getOrderFormPostStatus(result.availability), "live");
  assert.deepEqual(result.availability.slots, [
    { dealType: "Review", availableSlots: 5 },
  ]);
});

test("keeps zero plus malformed categories UNKNOWN and recognizes explicit category completeness", async () => {
  const partialZero = await fetchJayShakthiOrderFormSlots(
    productUrl,
    async () => new Response(
      '<option value="Product_A" data-available-deals=\'[{"type_name":"Review","remaining":0},{"type_name":"Rating","remaining":" "}]\'></option>',
      { status: 200 },
    ),
  );
  assert.equal(partialZero.kind, "unknown");

  const fullyExhausted = await fetchJayShakthiOrderFormSlots(
    productUrl,
    async () => new Response(
      '<option value="Product_A" data-available-deals=\'[{"type_name":"Review","remaining":0},{"type_name":"Rating","remaining":0}]\'></option>',
      { status: 200 },
    ),
  );
  assert.equal(fullyExhausted.kind, "valid");
  assert.equal(getOrderFormPostStatus(fullyExhausted.availability), "over");
});

test("treats empty arrays and all-invalid entries as UNKNOWN absent verified exhaustion", async () => {
  for (const data of ["[]", '[{"type_name":"Other","remaining":0}]']) {
    const result = await fetchJayShakthiOrderFormSlots(
      productUrl,
      async () => new Response(
        `<option value="Product_A" data-available-deals='${data}'></option>`,
        { status: 200 },
      ),
    );
    assert.equal(result.kind, "unknown");
  }
});

test("treats invalid JSON and malformed or incomplete deal entries as UNKNOWN", async () => {
  const cases = [
    '<option value="Product_A" data-available-deals="not-json"></option>',
    '<option value="Product_A" data-available-deals=\'[{"type_name":"Review","remaining":""}]\'></option>',
    '<option value="Product_A" data-available-deals=\'[{"type_name":"Review","remaining":"  "}]\'></option>',
    '<option value="Product_A" data-available-deals=\'[{"type_name":"Review"}]\'></option>',
    '<option value="Product_A" data-available-deals=\'[{"type_name":"Unknown","remaining":2}]\'></option>',
    '<option value="Product_A" data-available-deals=\'[{"type_name":"Review","remaining":-1}]\'></option>',
    '<option value="Product_A" data-available-deals=\'[{"type_name":"Rating","remaining":1.5}]\'></option>',
    '<option value="Product_A" data-available-deals=\'[{"type_name":"Review","remaining":0},{}]\'></option>',
    '<option value="Product_A"></option>',
  ];

  for (const html of cases) {
    const result = await fetchJayShakthiOrderFormSlots(productUrl, async () =>
      new Response(html, { status: 200 }),
    );
    assert.equal(result.kind, "unknown");
  }
});

test("rejects duplicate category names rather than silently dropping one", () => {
  const slots = parseJayShakthiOrderFormSlots(
    '<option value="Product_A" data-available-deals=\'[{"type_name":"Review","remaining":0},{"type_name":"review","remaining":3}]\'></option>',
    "Product_A",
  );
  assert.deepEqual(slots, []);
});

test("does not use generic page text without a matching product option", () => {
  assert.equal(
    parseJayShakthiOrderFormSlots(
      "<p>Available Slots: Review: 10 Rating: 5</p>",
      "Product_A",
    ),
    null,
  );
});

test("provider configuration-error HTML is UNKNOWN even when it contains an option", async () => {
  assert.equal(
    parseJayShakthiOrderFormSlots(
      '<h1>Invalid JSON form configuration error</h1><option value="Product_A" data-available-deals="[]"></option>',
      "Product_A",
    ),
    null,
  );

  assert.deepEqual(
    await fetchJayShakthiOrderFormSlots(productUrl, async () =>
      new Response("<h1>Invalid JSON form configuration error</h1>", {
        status: 200,
      }),
    ),
    { kind: "unknown", error: "configuration" },
  );
});

test("provider HTTP errors and network failures are UNKNOWN", async () => {
  assert.deepEqual(
    await fetchJayShakthiOrderFormSlots(
      productUrl,
      async () => new Response("", { status: 503 }),
    ),
    { kind: "unknown", error: "http" },
  );
  assert.deepEqual(
    await fetchJayShakthiOrderFormSlots(productUrl, async () => {
      throw new TypeError("network unavailable");
    }),
    { kind: "unknown", error: "network" },
  );
});

test("provider timeouts are UNKNOWN", async () => {
  const timeout = new Error("request timed out");
  timeout.name = "TimeoutError";

  assert.deepEqual(
    await fetchJayShakthiOrderFormSlots(productUrl, async () => {
      throw timeout;
    }),
    { kind: "unknown", error: "timeout" },
  );
});

test("only a fully valid response produces LIVE or OVER", () => {
  assert.equal(
    getOrderFormPostStatus({
      formUrl: productUrl,
      slots: [
        { dealType: "Review", availableSlots: 0 },
        { dealType: "Rating", availableSlots: 0 },
      ],
      complete: true,
      exhausted: false,
    }),
    "over",
  );
  assert.equal(getOrderFormPostStatus(null), null);
});

test("validates API response status, slots, and freshness", () => {
  const response = {
    status: "live",
    freshness: "fresh",
    slots: [{ dealType: "Review", availableSlots: 1 }],
    complete: true,
    exhausted: false,
    lastSuccessfulCheckAt: "2026-12-20T00:00:00.000Z",
    lastAttemptedCheckAt: "2026-12-20T00:00:00.000Z",
    nextEligibleCheckAt: "2026-12-20T00:05:00.000Z",
  };
  const checkedAt = Date.parse(response.lastSuccessfulCheckAt);
  assert.deepEqual(slotAvailabilityFromResponse(response, checkedAt + 1_000), response);
  assert.equal(
    slotAvailabilityFromResponse(response, checkedAt + 300_000).freshness,
    "stale",
  );
  assert.equal(
    slotAvailabilityFromResponse({
      ...response,
      status: "over",
    }),
    null,
  );
  assert.equal(
    slotAvailabilityFromResponse({
      ...response,
      slots: [{ dealType: "Review", availableSlots: "" }],
    }),
    null,
  );
  assert.equal(orderFormPostStatusFromResponse(response), "live");
  assert.equal(orderFormPostStatusFromResponse({ status: "unknown" }), null);
});
