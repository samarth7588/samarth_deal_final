import {
  getOrderFormPostStatus,
  getJayShakthiOrderFormSlots,
  getJayShakthiOrderFormUrl,
} from "../../_lib/order-form-slots";

export async function GET(request: Request) {
  const requestedUrl = new URL(request.url).searchParams.get("url");

  if (
    !requestedUrl ||
    requestedUrl.length > 2048 ||
    !getJayShakthiOrderFormUrl(requestedUrl)
  ) {
    return Response.json(
      { error: "A supported order-form URL is required." },
      { status: 400 },
    );
  }

  const availability = await getJayShakthiOrderFormSlots(requestedUrl);
  const status = getOrderFormPostStatus(availability);

  return Response.json(
    { status },
    {
      headers: {
        "Cache-Control": status ? "public, s-maxage=300" : "no-store",
      },
    },
  );
}
