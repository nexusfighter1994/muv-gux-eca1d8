// vf-custom:fish-free. 2026-12-03 owner: "nur noch 3 free nutzen s3-pro-free" (was 's2.1-pro-free' since 10.10.).
// Fish docs: s3-pro-free = S3 Pro at $0 under fair-use limits; latency "low" is not available on it (VidForge sends none).
// Probe 2026-12-03 10:10Z with the app key and voice 14a600e4: HTTP 200 MP3, API credit unchanged. Back: return 's2.1-pro-free'.
export function fishFreeModel() {
  return 's3-pro-free';
}

export function fishFreeAvailable() {
  return true;
}
