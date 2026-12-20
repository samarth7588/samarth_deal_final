export type ProductPostPublishedStatus = "live" | "over";

export function effectiveProductPostStatus(
  storedStatus: ProductPostPublishedStatus,
  manualOver: boolean | null,
  detectedStatus: ProductPostPublishedStatus | null,
): ProductPostPublishedStatus {
  if (manualOver === true || (manualOver === null && storedStatus === "over")) {
    return "over";
  }
  return detectedStatus ?? storedStatus;
}

export function manualStatusUpdate(status: ProductPostPublishedStatus) {
  return { status, manual_over: status === "over" };
}
