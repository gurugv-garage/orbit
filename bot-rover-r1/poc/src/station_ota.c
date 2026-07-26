// Rover r1 self-update — poll-based. See station_ota.h.

#include "station_ota.h"

#include <string.h>
#include <stdio.h>
#include "esp_log.h"
#include "esp_ota_ops.h"
#include "esp_https_ota.h"
#include "esp_http_client.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "cJSON.h"

#include "version.h"   // RV_FW_BUILD

static const char *TAG = "rover_ota";

#define FIRST_CHECK_MS   (30 * 1000)
#define CHECK_EVERY_MS   (60 * 60 * 1000)
#define HTTP_TIMEOUT_MS  (10 * 1000)

static char s_base[128];           // "http://host:port"
static volatile bool s_running = false;

// ── GET /api/ota/rover/latest → {build, version, ...} ──────────────────────

static int fetch_latest_build(void) {
    char url[192];
    snprintf(url, sizeof(url), "%s/api/ota/rover/latest", s_base);
    esp_http_client_config_t cfg = {
        .url = url,
        .timeout_ms = HTTP_TIMEOUT_MS,
    };
    esp_http_client_handle_t c = esp_http_client_init(&cfg);
    if (!c) return -1;
    int build = -1;
    if (esp_http_client_open(c, 0) == ESP_OK) {
        esp_http_client_fetch_headers(c);
        static char body[512];
        int n = esp_http_client_read_response(c, body, sizeof(body) - 1);
        if (n > 0 && esp_http_client_get_status_code(c) == 200) {
            body[n] = '\0';
            cJSON *j = cJSON_Parse(body);
            const cJSON *b = j ? cJSON_GetObjectItemCaseSensitive(j, "build") : NULL;
            if (cJSON_IsNumber(b)) build = b->valueint;
            cJSON_Delete(j);
        }
    }
    esp_http_client_cleanup(c);
    return build;
}

// ── apply: esp_https_ota streams the artifact into the inactive slot ───────

static void apply_update(int build) {
    char url[192];
    snprintf(url, sizeof(url), "%s/api/ota/rover/firmware.bin", s_base);
    ESP_LOGW(TAG, "updating: build %d -> %d (%s)", RV_FW_BUILD, build, url);
    esp_http_client_config_t http = {
        .url = url,
        .timeout_ms = HTTP_TIMEOUT_MS,
        .keep_alive_enable = true,
    };
    esp_https_ota_config_t ota = { .http_config = &http };
    esp_err_t err = esp_https_ota(&ota);
    if (err == ESP_OK) {
        ESP_LOGW(TAG, "update written — rebooting into build %d", build);
        vTaskDelay(pdMS_TO_TICKS(500));
        esp_restart();
    }
    ESP_LOGE(TAG, "esp_https_ota failed: %s (staying on build %d)",
             esp_err_to_name(err), RV_FW_BUILD);
}

static void ota_task(void *arg) {
    (void)arg;
    vTaskDelay(pdMS_TO_TICKS(FIRST_CHECK_MS));
    for (;;) {
        int latest = fetch_latest_build();
        if (latest > RV_FW_BUILD) {
            apply_update(latest);          // no return on success (restarts)
        } else if (latest >= 0) {
            ESP_LOGI(TAG, "up to date (mine %d, station %d)", RV_FW_BUILD, latest);
        } else {
            ESP_LOGI(TAG, "no artifact / station unreachable — will retry");
        }
        vTaskDelay(pdMS_TO_TICKS(CHECK_EVERY_MS));
    }
}

void station_ota_start(const char *base_http_url) {
    if (s_running || !base_http_url || !base_http_url[0]) return;
    s_running = true;
    strlcpy(s_base, base_http_url, sizeof(s_base));
    xTaskCreate(ota_task, "rover_ota", 6144, NULL, 3, NULL);
    ESP_LOGI(TAG, "updater armed (build %d, base %s)", RV_FW_BUILD, s_base);
}

void station_ota_mark_valid(void) {
    // Only meaningful when this boot is pending-verify; harmless otherwise.
    const esp_partition_t *run = esp_ota_get_running_partition();
    esp_ota_img_states_t st;
    if (esp_ota_get_state_partition(run, &st) == ESP_OK &&
        st == ESP_OTA_IMG_PENDING_VERIFY) {
        esp_ota_mark_app_valid_cancel_rollback();
        ESP_LOGW(TAG, "image marked VALID (rollback cancelled) — build %d", RV_FW_BUILD);
    }
}
