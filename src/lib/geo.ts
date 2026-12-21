import { config } from '../config.js';

export interface LatLng {
  lat: number;
  lng: number;
}

const EARTH_RADIUS_KM = 6371;
const ROAD_FACTOR = 1.28; // City street network multiplier over straight-line Haversine

function toRad(deg: number): number {
  return (deg * Math.PI) / 180;
}

export function haversineDistanceKm(a: LatLng, b: LatLng): number {
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const lat1 = toRad(a.lat);
  const lat2 = toRad(b.lat);

  const sinDLat = Math.sin(dLat / 2);
  const sinDLng = Math.sin(dLng / 2);
  const h = sinDLat * sinDLat + Math.cos(lat1) * Math.cos(lat2) * sinDLng * sinDLng;
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.min(1, Math.sqrt(h)));
}

export function roadDistanceKm(a: LatLng, b: LatLng): number {
  return haversineDistanceKm(a, b) * ROAD_FACTOR;
}

export function estimateEtaMinutes(params: {
  status: string;
  pickup: LatLng;
  dropoff: LatLng;
  riderLocation?: LatLng | null;
  riderSpeedMps?: number | null;
  surgeMultiplier?: number;
  prepMinutesRemaining?: number;
}): number {
  const { status, pickup, dropoff, riderLocation, riderSpeedMps, surgeMultiplier = 1 } = params;

  if (status === 'DELIVERED' || status === 'CANCELLED') {
    return 0;
  }

  // Blend observed rider speed (if moving realistically between 2 m/s and 18 m/s) with city baseline
  const baseSpeedKmph = config.DEFAULT_CITY_SPEED_KMPH;
  const trafficPenalty = 1 + Math.max(0, surgeMultiplier - 1) * 0.25;
  let effectiveSpeedKmph = baseSpeedKmph / trafficPenalty;

  if (riderSpeedMps && riderSpeedMps >= 2 && riderSpeedMps <= 18) {
    const observedKmph = riderSpeedMps * 3.6;
    effectiveSpeedKmph = observedKmph * 0.6 + effectiveSpeedKmph * 0.4;
  }
  effectiveSpeedKmph = Math.max(10, Math.min(45, effectiveSpeedKmph));

  const kmToMinutes = (km: number) => (km / effectiveSpeedKmph) * 60;

  const prepBuffer = params.prepMinutesRemaining ?? (status === 'PLACED' ? 14 : status === 'ACCEPTED' ? 10 : 0);
  const pickupToDropoffMin = kmToMinutes(roadDistanceKm(pickup, dropoff)) + 2; // 2 min handoff buffer

  if (status === 'PICKED_UP') {
    const from = riderLocation ?? pickup;
    const min = kmToMinutes(roadDistanceKm(from, dropoff)) + 1.5;
    return Number(Math.max(1, min).toFixed(1));
  }

  if (status === 'READY') {
    if (riderLocation) {
      const toPickupMin = kmToMinutes(roadDistanceKm(riderLocation, pickup)) + 1.5;
      return Number(Math.max(2, toPickupMin + pickupToDropoffMin).toFixed(1));
    }
    // No rider yet: add avg dispatch wait
    return Number(Math.max(3, 3 + pickupToDropoffMin).toFixed(1));
  }

  // PLACED / ACCEPTED
  return Number(Math.max(5, prepBuffer + pickupToDropoffMin).toFixed(1));
}
