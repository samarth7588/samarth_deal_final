"use client";

import { useEffect, useRef } from "react";

import {
  normalizeJayShakthiOrderFormUrl,
  slotAvailabilityFromResponse,
  type SlotAvailabilityResponse,
} from "../_lib/order-form-slots";
import { createSlotResponseCache } from "../_lib/slot-response-cache";

const slotResponseCache = createSlotResponseCache();

function loadAvailability(postId: string, normalizedUrl: string) {
  return async () => {
    const params = new URLSearchParams({ url: normalizedUrl });
    if (postId) params.set("productId", postId);
    const response = await fetch(`/api/product-post-slots?${params}`);
    if (!response.ok) return null;
    return slotAvailabilityFromResponse(await response.json());
  };
}

export default function ProductPostSlotStatus({
  postId,
  formUrl,
  currentStatus,
  manualOver = false,
  observeElement,
  onStatusDetected,
  onDetectionResult,
  onAvailabilityResult,
}: {
  postId?: string;
  formUrl: string | null;
  currentStatus?: "draft" | "live" | "over" | "checking" | "unavailable";
  manualOver?: boolean | null;
  observeElement?: Element | null;
  onStatusDetected?: (status: "live" | "over") => void;
  onDetectionResult?: (status: "live" | "over" | "checking" | "unavailable") => void;
  onAvailabilityResult?: (result: SlotAvailabilityResponse) => void;
}) {
  const onStatusDetectedRef = useRef(onStatusDetected);
  const onDetectionResultRef = useRef(onDetectionResult);
  const onAvailabilityResultRef = useRef(onAvailabilityResult);
  const currentStatusRef = useRef(currentStatus);
  const ownObserveElementRef = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    onStatusDetectedRef.current = onStatusDetected;
  }, [onStatusDetected]);

  useEffect(() => {
    onDetectionResultRef.current = onDetectionResult;
  }, [onDetectionResult]);

  useEffect(() => {
    onAvailabilityResultRef.current = onAvailabilityResult;
  }, [onAvailabilityResult]);

  useEffect(() => {
    currentStatusRef.current = currentStatus;
  }, [currentStatus]);

  useEffect(() => {
    const activeFormUrl = formUrl ?? "";
    if (!activeFormUrl || manualOver) return;
    if (observeElement === null) return;

    const target = observeElement ?? ownObserveElementRef.current;
    if (!target) return;
    const validatedUrl = normalizeJayShakthiOrderFormUrl(activeFormUrl);
    if (!validatedUrl) return;
    const normalizedUrl: string = validatedUrl;
    let observer: IntersectionObserver | null = null;
    let started = false;
    let active = true;

    function markUnavailable() {
      onDetectionResultRef.current?.("unavailable");
    }

    function applyAvailability(result: SlotAvailabilityResponse | null) {
      if (!active) return;
      if (!result) {
        markUnavailable();
        return;
      }
      if (result.status === "unknown") {
        onAvailabilityResultRef.current?.(result);
        onDetectionResultRef.current?.(
          result.freshness === "checking" ? "checking" : "unavailable",
        );
        return;
      }

      onAvailabilityResultRef.current?.(result);
      if (
        result.freshness === "fresh" &&
        result.status !== currentStatusRef.current
      ) {
        onStatusDetectedRef.current?.(result.status);
      }
    }

    async function loadSlots() {
      if (started) return;
      started = true;
      const cached = slotResponseCache.peek(normalizedUrl);
      if (cached) {
        applyAvailability(cached);
      } else if (slotResponseCache.has(normalizedUrl)) {
        markUnavailable();
      } else {
        onDetectionResultRef.current?.("checking");
      }

      await slotResponseCache.get(
        normalizedUrl,
        loadAvailability(postId ?? "", normalizedUrl),
        applyAvailability,
      );
    }

    if ("IntersectionObserver" in window) {
      observer = new IntersectionObserver(
        ([entry]) => {
          if (!entry.isIntersecting) return;
          observer?.disconnect();
          void loadSlots();
        },
        { rootMargin: "150px" },
      );
      observer.observe(target);
    } else {
      void loadSlots();
    }

    return () => {
      active = false;
      observer?.disconnect();
    };
  }, [formUrl, manualOver, observeElement, postId]);

  return <span aria-hidden="true" className="block h-px w-full" ref={ownObserveElementRef} />;
}
