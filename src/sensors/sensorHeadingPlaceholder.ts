/**
 * M6 placeholder contract ported from SensorHeadingPlaceholder.kt.
 * NOTE: GPS is approximate indoors and cannot verify line-of-sight.
 */
export interface PoseSnapshot {
  latitude: number | null;
  longitude: number | null;
  accuracyMeters: number | null;
  headingDegrees: number | null;
  calibrated: boolean;
}
