import { config } from '../../config.js';
import { haversineDistanceKm, type LatLng } from '../../lib/geo.js';

export interface ActiveOrderRoute {
  id: string;
  pickup: LatLng;
  dropoff: LatLng;
  status: string;
}

export interface BatchEvaluation {
  compatible: boolean;
  detourKm: number;
  detourRatio: number;
  pickupSeparationKm: number;
  reason?: string;
}

/**
 * Evaluates whether a second order can be batched onto a rider's current route.
 * Checks pickup proximity and compares the best 2-stop delivery sequence against
 * the rider's existing solo distance to bound extra detour.
 */
export function evaluateBatchCompatibility(
  existingOrder: ActiveOrderRoute,
  candidatePickup: LatLng,
  candidateDropoff: LatLng,
  riderLocation: LatLng,
  maxPickupKm = config.DISPATCH_BATCH_MAX_PICKUP_KM,
  maxDetourRatio = config.DISPATCH_BATCH_MAX_DETOUR_RATIO,
): BatchEvaluation {
  // Only batch orders before or near pickup phase to keep first order SLA tight
  const pickupSeparationKm = haversineDistanceKm(existingOrder.pickup, candidatePickup);
  const riderToCandidatePickupKm = haversineDistanceKm(riderLocation, candidatePickup);

  if (Math.min(pickupSeparationKm, riderToCandidatePickupKm) > maxPickupKm) {
    return {
      compatible: false,
      detourKm: Number(pickupSeparationKm.toFixed(3)),
      detourRatio: 99,
      pickupSeparationKm: Number(pickupSeparationKm.toFixed(3)),
      reason: 'PICKUP_TOO_FAR',
    };
  }

  // Solo baseline: rider -> existing pickup (if not picked up) -> existing dropoff
  const existingRemainingBase =
    existingOrder.status === 'PICKED_UP'
      ? haversineDistanceKm(riderLocation, existingOrder.dropoff)
      : haversineDistanceKm(riderLocation, existingOrder.pickup) +
        haversineDistanceKm(existingOrder.pickup, existingOrder.dropoff);

  const candidateSolo =
    haversineDistanceKm(riderLocation, candidatePickup) +
    haversineDistanceKm(candidatePickup, candidateDropoff);

  const combinedSolo = Math.max(0.5, existingRemainingBase + candidateSolo);

  // Two possible delivery sequences after picking up candidate
  const routeA =
    haversineDistanceKm(riderLocation, candidatePickup) +
    haversineDistanceKm(candidatePickup, existingOrder.dropoff) +
    haversineDistanceKm(existingOrder.dropoff, candidateDropoff);

  const routeB =
    haversineDistanceKm(riderLocation, candidatePickup) +
    haversineDistanceKm(candidatePickup, candidateDropoff) +
    haversineDistanceKm(candidateDropoff, existingOrder.dropoff);

  const bestBatched = Math.min(routeA, routeB);
  const extraForExisting = Math.max(0, bestBatched - existingRemainingBase);
  const detourKm = Math.max(0, bestBatched - Math.max(existingRemainingBase, candidateSolo));
  const detourRatio = Math.max(0, detourKm / Math.max(0.5, existingRemainingBase));
  const efficiencySavings = combinedSolo - bestBatched;

  // Compatible if detour stays within threshold AND batching saves distance vs two separate riders
  const compatible =
    efficiencySavings > 0 &&
    (detourRatio <= maxDetourRatio || extraForExisting <= 2.5);

  return {
    compatible,
    detourKm: Number(detourKm.toFixed(3)),
    detourRatio: Number(detourRatio.toFixed(3)),
    pickupSeparationKm: Number(pickupSeparationKm.toFixed(3)),
    reason: compatible ? 'COMPATIBLE_ROUTE' : 'DETOUR_EXCEEDS_THRESHOLD',
  };
}
