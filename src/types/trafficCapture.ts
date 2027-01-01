// ---------------------------------------------------------------------------------------
// Traffic capture (src/trafficCapture.ts, TRAFFIC_CAPTURE=true)
// ---------------------------------------------------------------------------------------

/** Which listener a capture file belongs to. */
export type TrafficCaptureKind = 'userd' | 'room' | 'room-link' | 'web-admin' | 'game-search' | 'http-admin';

/** TRAFFIC_CAPTURE_* settings, parsed. */
export interface TrafficCaptureConfig {
  /** Directory the capture files are written to. */
  dir: string;
}

/** One file in a directory the web UI lists: a capture file (/captures) or a generated plugin (/plugin and the homepage). */
export interface StoredFileRecord {
  file: string;
  size: number;
  /** Last-modified time, unix seconds. */
  modifiedAt: number;
}
