"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";

import type { ProductPost } from "../_lib/product-posts";
import type {
  SlotAvailabilityFreshness,
  SlotAvailabilityResponse,
} from "../_lib/order-form-slots";
import { effectiveProductPostStatus } from "../_lib/product-post-status";
import ProductPostCard from "./product-post-card";
import Header from "./header";

interface DealsHomepageProps {
  posts: ProductPost[];
  hasMore: boolean;
  errorMessage: string | null;
}

type VisibleProductPost = {
  post: ProductPost;
  status: ProductPost["status"] | "checking" | "unavailable";
  freshness?: SlotAvailabilityFreshness;
  availability?: SlotAvailabilityResponse;
};

type ProductPostPageResponse = {
  posts: ProductPost[];
  hasMore: boolean;
  nextOffset: number;
};

export default function DealsHomepage({
  posts: initialPosts,
  hasMore: initialHasMore,
  errorMessage: initialErrorMessage,
}: DealsHomepageProps) {
  const router = useRouter();
  const [query, setQuery] = useState("");
  const [posts, setPosts] = useState(initialPosts);
  const [hasMore, setHasMore] = useState(initialHasMore);
  const [nextOffset, setNextOffset] = useState(initialPosts.length);
  const [resultsQuery, setResultsQuery] = useState("");
  const [isSearching, setIsSearching] = useState(false);
  const [isLoadingMore, setIsLoadingMore] = useState(false);
  const [searchAttempt, setSearchAttempt] = useState(0);
  const [productError, setProductError] = useState(initialErrorMessage);
  const [isHowItWorksOpen, setIsHowItWorksOpen] = useState(false);
  const [isRefundTimeOpen, setIsRefundTimeOpen] = useState(false);
  const [detectedStatuses, setDetectedStatuses] = useState<
    Record<
      string,
      { formUrl: string; status: ProductPost["status"] | "checking" | "unavailable" | "unknown"; freshness?: SlotAvailabilityFreshness; availability?: SlotAvailabilityResponse }
    >
  >({});
  const closeDialogRef = useRef<HTMLButtonElement>(null);
  const loadMoreRef = useRef<HTMLDivElement>(null);
  const requestSequenceRef = useRef(0);
  const loadingMoreRef = useRef(false);
  const normalizedQuery = query.trim().toLowerCase();
  const previousInitialPostsRef = useRef(initialPosts);
  const visiblePosts: VisibleProductPost[] = posts.map((post) => {
    const isLegacyClosure = post.status === "over" && post.manual_over === null;
    const detected = detectedStatuses[post.id]?.formUrl === post.order_form_url
      ? detectedStatuses[post.id]
      : null;
    const detectedStatus =
      detected?.status === "live" || detected?.status === "over"
        ? detected.status
        : null;
    return {
      post,
      status: post.manual_over === true || isLegacyClosure
        ? "over"
        : detected?.status === "checking"
          ? "checking"
          : detected?.status === "unavailable" || detected?.status === "unknown"
            ? "unavailable"
            : effectiveProductPostStatus(post.status, post.manual_over, detectedStatus),
      freshness: post.manual_over ? "fresh" : detected?.freshness,
      availability: detected?.availability,
    };
  });
  const livePosts = visiblePosts.filter(({ post, status }) =>
    status === "checking" || status === "unavailable"
      ? post.status === "live"
      : status === "live",
  );
  const overPosts = visiblePosts.filter(({ post, status }) =>
    status === "checking" || status === "unavailable"
      ? post.status === "over"
      : status === "over",
  );

  const renderProductCard = ({ post, status, freshness, availability }: VisibleProductPost) => (
    <ProductPostCard
      key={post.id}
      freshness={freshness}
      availability={availability}
      manualOver={post.manual_over === true || (post.status === "over" && post.manual_over === null)}
      onAvailabilityResult={(availability) =>
        setDetectedStatuses((current) => {
          const formUrl = post.order_form_url;
          if (!formUrl) return current;
          const previous = current[post.id];
          if (
            previous?.formUrl === formUrl &&
            previous.status === availability.status &&
            previous.freshness === availability.freshness &&
            JSON.stringify(previous.availability) === JSON.stringify(availability)
          ) {
            return current;
          }
          return {
            ...current,
            [post.id]: {
              formUrl,
              status: availability.status,
              freshness: availability.freshness,
              availability,
            },
          };
        })
      }
      onDetectionResult={(detectedStatus) => {
        if (detectedStatus !== "checking" && detectedStatus !== "unavailable") return;
        setDetectedStatuses((current) => {
          const formUrl = post.order_form_url;
          if (!formUrl) return current;
          const previous = current[post.id];
          if (previous?.formUrl === formUrl && previous.status === detectedStatus) {
            return current;
          }
          return {
            ...current,
            [post.id]: {
              ...previous,
              formUrl,
              status: detectedStatus,
              freshness: detectedStatus === "checking" ? "checking" : "unavailable",
            },
          };
        });
      }}
      post={post}
      postId={post.id}
      status={status}
    />
  );

  useEffect(() => {
    if (previousInitialPostsRef.current === initialPosts) return;
    previousInitialPostsRef.current = initialPosts;
    if (normalizedQuery) return;

    const timer = window.setTimeout(() => {
      setPosts(initialPosts);
      setHasMore(initialHasMore);
      setNextOffset(initialPosts.length);
      setProductError(initialErrorMessage);
    }, 0);
    return () => window.clearTimeout(timer);
  }, [initialErrorMessage, initialHasMore, initialPosts, normalizedQuery]);

  useEffect(() => {
    if (!normalizedQuery) return;
    const requestId = ++requestSequenceRef.current;
    const controller = new AbortController();

    const timer = window.setTimeout(async () => {
      try {
        const params = new URLSearchParams({ q: normalizedQuery });
        const response = await fetch(`/api/product-posts?${params}`, {
          signal: controller.signal,
        });
        const result = await response.json();
        if (!response.ok) {
          throw new Error(
            typeof result.error === "string"
              ? result.error
              : "We could not search products right now.",
          );
        }

        if (requestId !== requestSequenceRef.current) return;
        const page = result as ProductPostPageResponse;
        setPosts(page.posts);
        setHasMore(page.hasMore);
        setNextOffset(page.nextOffset);
        setResultsQuery(normalizedQuery);
      } catch (error) {
        if (!controller.signal.aborted && requestId === requestSequenceRef.current) {
          setProductError(
            error instanceof Error
              ? error.message
              : "We could not search products right now.",
          );
        }
      } finally {
        if (requestId === requestSequenceRef.current) setIsSearching(false);
      }
    }, 300);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [normalizedQuery, searchAttempt]);

  function handleSearchChange(nextQuery: string) {
    const nextNormalizedQuery = nextQuery.trim().toLowerCase();
    setQuery(nextQuery);
    if (nextNormalizedQuery === normalizedQuery) return;

    requestSequenceRef.current += 1;
    loadingMoreRef.current = false;
    setIsLoadingMore(false);
    setProductError(null);
    setResultsQuery("");

    if (!nextNormalizedQuery) {
      setPosts(initialPosts);
      setHasMore(initialHasMore);
      setNextOffset(initialPosts.length);
      setIsSearching(false);
      return;
    }

    setPosts([]);
    setHasMore(false);
    setNextOffset(0);
    setIsSearching(true);
  }

  const loadMoreProducts = useCallback(async () => {
    if (
      !hasMore ||
      isSearching ||
      loadingMoreRef.current ||
      resultsQuery !== normalizedQuery
    ) {
      return;
    }

    loadingMoreRef.current = true;
    const requestId = requestSequenceRef.current;
    setIsLoadingMore(true);
    setProductError(null);

    try {
      const params = new URLSearchParams({ offset: String(nextOffset) });
      if (normalizedQuery) params.set("q", normalizedQuery);
      const response = await fetch(`/api/product-posts?${params}`);
      const result = await response.json();
      if (!response.ok) {
        throw new Error(
          typeof result.error === "string"
            ? result.error
            : "We could not load more products right now.",
        );
      }

      if (requestId !== requestSequenceRef.current) return;
      const page = result as ProductPostPageResponse;
      setPosts((current) => {
        const existingIds = new Set(current.map((post) => post.id));
        return [...current, ...page.posts.filter((post) => !existingIds.has(post.id))];
      });
      setHasMore(page.hasMore);
      setNextOffset(page.nextOffset);
    } catch (error) {
      if (requestId === requestSequenceRef.current) {
        setProductError(
          error instanceof Error
            ? error.message
            : "We could not load more products right now.",
        );
      }
    } finally {
      loadingMoreRef.current = false;
      if (requestId === requestSequenceRef.current) setIsLoadingMore(false);
    }
  }, [hasMore, isSearching, nextOffset, normalizedQuery, resultsQuery]);

  useEffect(() => {
    const target = loadMoreRef.current;
    if (!target || !hasMore || isSearching || productError) return;
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry.isIntersecting) void loadMoreProducts();
      },
      { rootMargin: "200px" },
    );
    observer.observe(target);
    return () => observer.disconnect();
  }, [hasMore, isSearching, loadMoreProducts, productError]);

  useEffect(() => {
    if (!isHowItWorksOpen && !isRefundTimeOpen) return;

    const previousActiveElement = document.activeElement as HTMLElement | null;
    closeDialogRef.current?.focus();
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setIsHowItWorksOpen(false);
        setIsRefundTimeOpen(false);
      }
    };

    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("keydown", handleKeyDown);
      previousActiveElement?.focus();
    };
  }, [isHowItWorksOpen, isRefundTimeOpen]);

  return (
    <div id="top" className="min-h-screen bg-[#f7f8fa] text-slate-950">
      <Header
        onHowItWorks={() => setIsHowItWorksOpen(true)}
        onRefundTime={() => setIsRefundTimeOpen(true)}
        searchValue={query}
        onSearchChange={handleSearchChange}
      />
      <main id="live-deals" className="mx-auto max-w-7xl px-4 py-4 sm:px-6 sm:py-6 lg:px-8">
        {productError && visiblePosts.length === 0 && !isSearching ? (
          <div className="mt-5 rounded-2xl border border-amber-200 bg-amber-50 px-6 py-8 text-center sm:px-10">
            <h3 className="text-lg font-bold text-slate-950">Unable to load deals</h3>
            <p className="mx-auto mt-2 max-w-sm text-sm leading-6 text-slate-600">{productError}</p>
            <button
              className="mt-4 text-sm font-bold text-slate-950 underline decoration-slate-300 underline-offset-4"
              onClick={() => {
                if (normalizedQuery) {
                  setSearchAttempt((attempt) => attempt + 1);
                } else {
                  router.refresh();
                }
              }}
              type="button"
            >
              Try again
            </button>
          </div>
        ) : productError && visiblePosts.length > 0 ? (
          <p className="mb-4 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900" role="alert">
            {productError}
          </p>
        ) : null}
        {isSearching && visiblePosts.length === 0 ? (
          <p aria-live="polite" className="mt-8 text-center text-sm font-semibold text-slate-600">
            Searching products...
          </p>
        ) : visiblePosts.length > 0 ? (
          <>
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 lg:gap-4">
              {livePosts.length > 0 && (
                <h2 className="col-span-full mb-1 text-xl font-black tracking-tight text-slate-950 sm:text-2xl" id="live-deals-heading">
                  LIVE DEALS
                </h2>
              )}
              {livePosts.map(renderProductCard)}
              {overPosts.length > 0 && (
                <h2 className="col-span-full mb-1 mt-5 text-xl font-black tracking-tight text-slate-700 sm:text-2xl" id="over-deals-heading">
                  OVER DEALS
                </h2>
              )}
              {overPosts.map(renderProductCard)}
            </div>
            {hasMore && (
              <div className="mt-6 flex min-h-12 flex-col items-center justify-center gap-2" ref={loadMoreRef}>
                {isLoadingMore ? (
                  <p aria-live="polite" className="text-sm font-semibold text-slate-600">Loading more products...</p>
                ) : (
                  <button
                    className="rounded-full border border-slate-300 bg-white px-5 py-2.5 text-sm font-bold text-slate-700 transition hover:border-slate-500 hover:bg-slate-50"
                    disabled={isLoadingMore}
                    onClick={() => void loadMoreProducts()}
                    type="button"
                  >
                    {productError ? "Retry loading products" : "Load more products"}
                  </button>
                )}
              </div>
            )}
          </>
        ) : productError ? null : (
          <div className="mt-5 rounded-2xl border border-dashed border-slate-300 bg-white px-6 py-10 text-center sm:px-10">
            <h3 className="text-lg font-bold text-slate-950">No deals found</h3>
            <p className="mx-auto mt-2 max-w-sm text-sm leading-6 text-slate-600">
              {normalizedQuery ? "Try a different search." : "Please check back soon for new product deals."}
            </p>
            {normalizedQuery && (
              <button
                className="mt-4 text-sm font-bold text-slate-950 underline decoration-slate-300 underline-offset-4 hover:decoration-slate-950"
                onClick={() => setQuery("")}
                type="button"
              >
                Clear search
              </button>
            )}
          </div>
        )}
      </main>

      {isHowItWorksOpen && (
        <div
          aria-label="How SAMARTH DEALS works"
          aria-modal="true"
          className="fixed inset-0 z-50 flex items-end justify-center bg-slate-950/60 p-4 sm:items-center"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) setIsHowItWorksOpen(false);
          }}
          role="dialog"
        >
          <div className="w-full max-w-lg rounded-3xl bg-white p-6 shadow-2xl sm:p-8">
            <div className="flex items-start justify-between gap-4">
              <div>
                <p className="text-xs font-black uppercase tracking-[0.14em] text-emerald-700">Before you order</p>
                <h2 className="mt-2 text-2xl font-black tracking-tight text-slate-950">How it works</h2>
              </div>
              <button
                aria-label="Close how it works"
                className="inline-flex h-10 w-10 items-center justify-center rounded-full border border-slate-200 text-xl text-slate-600 transition hover:border-slate-400 hover:text-slate-950 focus:outline-none focus:ring-4 focus:ring-emerald-500/20"
                onClick={() => setIsHowItWorksOpen(false)}
                ref={closeDialogRef}
                type="button"
              >
                ×
              </button>
            </div>
            <ol className="mt-6 space-y-4">
              {[
                ["01", "Check the deal"],
                ["02", "Check Order Form availability"],
                ["03", "Place your order only when a slot is available"],
                ["04", "Send your order reference on WhatsApp when required"],
                ["05", "Complete required forms and follow deal instructions"],
              ].map(([number, instruction]) => (
                <li className="flex gap-4 border-b border-slate-100 pb-4 last:border-0 last:pb-0" key={number}>
                  <span className="text-sm font-black text-emerald-700">{number}</span>
                  <span className="text-sm font-semibold leading-6 text-slate-700">{instruction}</span>
                </li>
              ))}
            </ol>
          </div>
        </div>
      )}
      {isRefundTimeOpen && (
        <div
          aria-label="Refund time information"
          aria-modal="true"
          className="fixed inset-0 z-50 flex items-end justify-center bg-slate-950/60 p-4 sm:items-center"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) setIsRefundTimeOpen(false);
          }}
          role="dialog"
        >
          <div className="w-full max-w-xl rounded-3xl border border-orange-100 bg-white p-6 shadow-2xl sm:p-8">
            <div className="flex items-start justify-between gap-4">
              <div>
                <p className="text-xs font-black uppercase tracking-[0.14em] text-orange-700">Payment information</p>
                <h2 className="mt-2 text-2xl font-black tracking-tight text-slate-950">Refund Time</h2>
              </div>
              <button
                aria-label="Close refund time"
                className="inline-flex h-10 w-10 items-center justify-center rounded-full border border-slate-200 text-xl text-slate-600 transition hover:border-orange-400 hover:text-slate-950 focus:outline-none focus:ring-4 focus:ring-orange-500/20"
                onClick={() => setIsRefundTimeOpen(false)}
                ref={closeDialogRef}
                type="button"
              >
                ×
              </button>
            </div>
            <div className="mt-6 space-y-4 text-sm leading-7 text-slate-700 sm:text-base">
              <p>No need to ask me for a refund. I will personally inform everyone whose payment is still pending and will also update the group.</p>
              <p>Refund time is <strong className="font-black text-orange-700">40 to 55+ days</strong>, depending on the brand.</p>
              <p>The sheet will be checked before 45 days, so don&apos;t worry about deletion errors.</p>
              <p>Your review has to remain <strong className="font-black text-rose-700">LIVE for a minimum of 45 days</strong>. If your payment gets rejected, it means your review may have been deleted before 45 days.</p>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
