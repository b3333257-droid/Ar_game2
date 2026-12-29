/**
 * M5 placeholder contract ported from CameraStatus.kt.
 * CameraX preview deferred until M5 (after M2/M3 baseline is verified).
 * No AI person detection or color-based detection.
 */
export interface CameraStatus {
  previewActive: boolean;
  note: string;
}

export const defaultCameraStatus: CameraStatus = {
  previewActive: false,
  note: 'CameraX preview deferred until M5 (after M2/M3 TCP baseline is verified).',
};
