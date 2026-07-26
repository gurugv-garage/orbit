// Rover r1 self-update. POLL-based (unlike the dock body's push offers): the
// rover's station link is the binary /sense media socket, so instead of
// receiving `ota/available` frames it periodically GETs the station's
// /api/ota/rover/latest and applies any build newer than its own via
// esp_https_ota into the inactive slot (dual-slot + rollback, docs/ota.md §4).
#pragma once

#include <stdbool.h>

// Start the updater task: first check ~30 s after boot, then hourly.
// base_http_url e.g. "http://192.168.1.17:8099" (derived from SENSE_URL).
void station_ota_start(const char *base_http_url);

// Call once the station link is up and streaming — marks a pending-verify
// image valid so the bootloader cancels rollback (docs/ota.md §4.3).
void station_ota_mark_valid(void);
