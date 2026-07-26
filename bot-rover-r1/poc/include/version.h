// Rover r1 firmware version. docs/ota.md §3: `build` is the ONLY number on
// the wire (hello + OTA negotiation); version is human-facing metadata. The
// OTA build hook (brain/scripts/build-rover.sh) parses BOTH from this
// file, so the artifact's recorded identity can never disagree with the
// binary. Bump RV_FW_BUILD on every OTA-able release.
#pragma once

#define RV_FW_BUILD   2
#define RV_FW_VERSION "0.2.0"
// build 2 / v0.2.0 — OTA-capable: dual-slot partitions + rollback + poll
//   updater (station /api/ota/rover/latest); hello carries kind
//   rover-esp32-sense + build. (build 1 = the pre-OTA POC.)
