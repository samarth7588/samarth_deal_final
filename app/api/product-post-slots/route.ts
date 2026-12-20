import { getCachedOrderFormAvailability } from "../../_lib/order-form-slot-cache";
import { normalizeJayShakthiOrderFormUrl } from "../../_lib/order-form-slots";

const productIdPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export async function GET(request: Request) {
  const params = new URL(request.url).searchParams;
  const requestedUrl = params.get("url");
  const productId = params.get("productId");
  const formUrl = requestedUrl
    ? normalizeJayShakthiOrderFormUrl(requestedUrl)
    : null;

  if (
    !formUrl ||
    (requestedUrl?.length ?? 0) > 2048 ||
    (productId !== null && !productIdPattern.test(productId))
  ) {
    return Response.json(
      { error: "A supported order-form URL is required." },
      { status: 400 },
    );
  }

  try {
    const availability = await getCachedOrderFormAvailability(
      formUrl,
      productId,
    );
    return Response.json(availability, {
      headers: { "Cache-Control": "no-store" },
    });
  } catch (error) {
    console.error("Unable to load cached order-form availability.", error);
    return Response.json(
      { error: "Slot availability is temporarily unavailable." },
      { status: 503, headers: { "Cache-Control": "no-store" } },
    );
  }
}
