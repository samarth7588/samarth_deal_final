import type { SlotAvailabilityResponse } from "../_lib/order-form-slots";

export default function SlotAvailabilityDetails({
  availability,
  unavailable = false,
}: {
  availability: SlotAvailabilityResponse | null;
  unavailable?: boolean;
}) {
  if (!availability && !unavailable) return null;

  const slots = availability?.slots ?? [];
  const isStale = availability?.freshness === "stale";
  const isUnknown = !availability || availability.status === "unknown";
  const hasCounts = slots.length > 0;

  return (
    <div aria-live="polite" className="mt-2 text-xs font-medium text-slate-600">
      {isStale && <p className="mb-1 font-bold text-amber-700">Last known slot counts (stale)</p>}
      {isUnknown && (
        <p className="mb-1 text-amber-800">
          {hasCounts ? "Some availability could not be verified." : "Availability temporarily unavailable."}
        </p>
      )}
      {hasCounts && (
        <ul className="flex flex-wrap gap-x-3 gap-y-1">
          {slots.map((slot) => (
            <li key={slot.dealType}>
              {slot.dealType}: {slot.availableSlots} {slot.availableSlots === 1 ? "slot" : "slots"}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
