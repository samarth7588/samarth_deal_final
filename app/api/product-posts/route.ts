import {
  getPublishedProductPosts,
  publishedProductPostsPageSize,
} from "../../_lib/product-posts";

const maximumOffset = 1_000_000;

export async function GET(request: Request) {
  const params = new URL(request.url).searchParams;
  const rawOffset = params.get("offset") ?? "0";
  const offset = Number(rawOffset);
  if (
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    offset > maximumOffset
  ) {
    return Response.json({ error: "A valid product offset is required." }, { status: 400 });
  }

  const search = (params.get("q") ?? "")
    .replace(/[%_*]/g, " ")
    .replace(/[\u0000-\u001f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 100);
  const result = await getPublishedProductPosts(offset, search);

  if (result.errorMessage) {
    return Response.json({ error: result.errorMessage }, { status: 500 });
  }

  return Response.json(
    {
      posts: result.posts,
      hasMore: result.hasMore,
      nextOffset: offset + publishedProductPostsPageSize,
    },
    {
      headers: {
        "Cache-Control": "public, s-maxage=60, stale-while-revalidate=300",
      },
    },
  );
}
