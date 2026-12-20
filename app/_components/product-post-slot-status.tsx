"use client";

import { useEffect, useRef } from "react";

import { orderFormPostStatusFromResponse } from "../_lib/order-form-slots";

export default function ProductPostSlotStatus({
  formUrl,
  currentStatus,
  observeElement,
  onStatusDetected,
  onDetectionResult,
}: {
  formUrl: string | null;
  currentStatus?: "draft" | "live" | "over" | "checking" | "unavailable";
  observeElement?: Element | null;
  onStatusDetected?: (status: "live" | "over") => void;
  onDetectionResult?: (status: "live" | "over" | "checking" | "unavailable") => void;
}) {
  const onStatusDetectedRef = useRef(onStatusDetected);
  const onDetectionResultRef = useRef(onDetectionResult);
  const currentStatusRef = useRef(currentStatus);

  useEffect(() => {
    onStatusDetectedRef.current = onStatusDetected;
  }, [onStatusDetected]);

  useEffect(() => {
    onDetectionResultRef.current = onDetectionResult;
  }, [onDetectionResult]);

  useEffect(() => {
    currentStatusRef.current = currentStatus;
  }, [currentStatus]);

  useEffect(() => {
    if (!formUrl) return;
    if (observeElement === null) return;

    const requestedFormUrl = formUrl;
    const controller = new AbortController();
    let observer: IntersectionObserver | null = null;
    let started = false;

    function markUnavailable() {
      onDetectionResultRef.current?.("unavailable");
    }

    async function loadSlots() {
      if (started) return;
      started = true;
      onDetectionResultRef.current?.("checking");
      try {
        const response = await fetch(
          `/api/product-post-slots?url=${encodeURIComponent(requestedFormUrl)}`,
          { signal: controller.signal },
        );

        if (!response.ok) {
          markUnavailable();
          return;
        }

        const detectedStatus = orderFormPostStatusFromResponse(await response.json());
        if (!detectedStatus) {
          markUnavailable();
          return;
        }

        onDetectionResultRef.current?.(detectedStatus);
        if (detectedStatus !== currentStatusRef.current) {
          onStatusDetectedRef.current?.(detectedStatus);
        }
      } catch {
        if (!controller.signal.aborted) markUnavailable();
      }
    }

    if (observeElement && "IntersectionObserver" in window) {
      observer = new IntersectionObserver(
        ([entry]) => {
          if (!entry.isIntersecting) return;
          observer?.disconnect();
          void loadSlots();
        },
        { rootMargin: "150px" },
      );
      observer.observe(observeElement);
    } else {
      void loadSlots();
    }

    return () => {
      observer?.disconnect();
      controller.abort();
    };
  }, [formUrl, observeElement]);

  return null;
}
