/* sense-node POC — XIAO ESP32-S3 Sense: camera + PDM mic streamed to
 * brain over a dedicated binary WebSocket (/sense).
 *
 * Wire format (station: server/src/modules/sense/index.ts):
 *   → text   {"t":"hello","id":"sense-<mac>","kind":"rover-esp32-sense",...}
 *   → binary [0x01][jpeg]                       one camera frame (~5 fps)
 *   → binary [0x02][pcm s16le mono @ 16 kHz]    one 128 ms mic chunk
 *
 * Two streaming tasks (camera + mic) run concurrently; esp_websocket_client
 * serializes sends internally. If the link is down, frames/chunks are
 * dropped on the floor — the sensors free-run either way.
 *
 * v1 of this file was serial-only sensor verification (base64 JPEG/WAV dumps
 * over USB, saved by tools/grab.py) — it proved OV3660 @ 14.5 fps VGA with
 * the mic recording concurrently before any of this networking existed.
 */

#include <stdio.h>
#include <string.h>
#include <math.h>
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "esp_log.h"
#include "esp_timer.h"
#include "esp_heap_caps.h"
#include "esp_mac.h"
#include "esp_websocket_client.h"
#include "nvs_flash.h"
#include "esp_camera.h"
#include "driver/i2s_pdm.h"

#include "secrets.h"
#include "wifi_sta.h"
#include "station_ota.h"
#include "version.h"

static const char *TAG = "sense_poc";

/* ── XIAO ESP32-S3 Sense pinout ─────────────────────────────────────── */
#define CAM_PIN_PWDN  -1
#define CAM_PIN_RESET -1
#define CAM_PIN_XCLK  10
#define CAM_PIN_SIOD  40
#define CAM_PIN_SIOC  39
#define CAM_PIN_D7    48
#define CAM_PIN_D6    11
#define CAM_PIN_D5    12
#define CAM_PIN_D4    14
#define CAM_PIN_D3    16
#define CAM_PIN_D2    18
#define CAM_PIN_D1    17
#define CAM_PIN_D0    15
#define CAM_PIN_VSYNC 38
#define CAM_PIN_HREF  47
#define CAM_PIN_PCLK  13
#define MIC_PIN_CLK   42
#define MIC_PIN_DATA  41

#define AUDIO_RATE_HZ    16000
#define MIC_CHUNK_SAMPLES 2048          /* 128 ms per binary frame */
#define VIDEO_FRAME_MS    200           /* throttle: ~5 fps up the wire */
#define SEND_TIMEOUT_MS   2000          /* bounded — drop, never wedge */

#define MSG_JPEG  0x01
#define MSG_PCM16 0x02

static esp_websocket_client_handle_t s_ws = NULL;
static volatile bool s_ws_up = false;
static char s_node_id[24] = "sense-unknown";

/* ── Camera / mic bring-up (verified in POC v1: OV2640 @14.5 fps VGA) ─ */

static esp_err_t camera_init(void) {
    camera_config_t cfg = {
        .pin_pwdn = CAM_PIN_PWDN, .pin_reset = CAM_PIN_RESET,
        .pin_xclk = CAM_PIN_XCLK,
        .pin_sccb_sda = CAM_PIN_SIOD, .pin_sccb_scl = CAM_PIN_SIOC,
        .pin_d7 = CAM_PIN_D7, .pin_d6 = CAM_PIN_D6, .pin_d5 = CAM_PIN_D5,
        .pin_d4 = CAM_PIN_D4, .pin_d3 = CAM_PIN_D3, .pin_d2 = CAM_PIN_D2,
        .pin_d1 = CAM_PIN_D1, .pin_d0 = CAM_PIN_D0,
        .pin_vsync = CAM_PIN_VSYNC, .pin_href = CAM_PIN_HREF,
        .pin_pclk = CAM_PIN_PCLK,
        .xclk_freq_hz = 20000000,
        .ledc_timer = LEDC_TIMER_0, .ledc_channel = LEDC_CHANNEL_0,
        .pixel_format = PIXFORMAT_JPEG,
        .frame_size = FRAMESIZE_VGA,
        .jpeg_quality = 12,
        .fb_count = 2,
        .fb_location = CAMERA_FB_IN_PSRAM,
        .grab_mode = CAMERA_GRAB_LATEST,
    };
    esp_err_t err = esp_camera_init(&cfg);
    if (err != ESP_OK) return err;
    sensor_t *s = esp_camera_sensor_get();
    ESP_LOGI(TAG, "camera sensor PID=0x%04x (%s)", s->id.PID,
             s->id.PID == OV2640_PID ? "OV2640" :
             s->id.PID == OV5640_PID ? "OV5640" :
             s->id.PID == OV3660_PID ? "OV3660" : "unknown");
    return ESP_OK;
}

static i2s_chan_handle_t s_rx = NULL;

static esp_err_t mic_init(void) {
    i2s_chan_config_t chan_cfg =
        I2S_CHANNEL_DEFAULT_CONFIG(I2S_NUM_0, I2S_ROLE_MASTER);
    esp_err_t err = i2s_new_channel(&chan_cfg, NULL, &s_rx);
    if (err != ESP_OK) return err;
    i2s_pdm_rx_config_t pdm_cfg = {
        .clk_cfg = I2S_PDM_RX_CLK_DEFAULT_CONFIG(AUDIO_RATE_HZ),
        .slot_cfg = I2S_PDM_RX_SLOT_DEFAULT_CONFIG(I2S_DATA_BIT_WIDTH_16BIT,
                                                   I2S_SLOT_MODE_MONO),
        .gpio_cfg = { .clk = MIC_PIN_CLK, .din = MIC_PIN_DATA },
    };
    err = i2s_channel_init_pdm_rx_mode(s_rx, &pdm_cfg);
    if (err != ESP_OK) return err;
    return i2s_channel_enable(s_rx);
}

/* ── Station link (binary WS at /sense) ─────────────────────────────── */

static void send_hello(void) {
    char hello[192];
    snprintf(hello, sizeof(hello),
             "{\"t\":\"hello\",\"id\":\"%s\",\"kind\":\"rover-esp32-sense\","
             "\"label\":\"xiao-s3-sense\",\"build\":%d,"
             "\"audio\":{\"rate\":%d,\"ch\":1,\"fmt\":\"s16le\"}}",
             s_node_id, RV_FW_BUILD, AUDIO_RATE_HZ);
    esp_websocket_client_send_text(s_ws, hello, strlen(hello),
                                   pdMS_TO_TICKS(SEND_TIMEOUT_MS));
}

static void on_ws_event(void *arg, esp_event_base_t base, int32_t id, void *data) {
    (void)arg; (void)base; (void)data;
    switch (id) {
        case WEBSOCKET_EVENT_CONNECTED:
            ESP_LOGI(TAG, "station connected (%s)", SENSE_URL);
            send_hello();
            s_ws_up = true;
            // link is proven — a freshly-OTA'd image is now safe to keep.
            station_ota_mark_valid();
            break;
        case WEBSOCKET_EVENT_DISCONNECTED:
        case WEBSOCKET_EVENT_CLOSED:
            if (s_ws_up) ESP_LOGW(TAG, "station disconnected — will retry");
            s_ws_up = false;
            break;
        default: break;
    }
}

static bool link_ready(void) {
    return s_ws_up && s_ws && esp_websocket_client_is_connected(s_ws);
}

/* Send one typed binary frame ([type][payload]) via a PSRAM staging buffer.
 * Returns false on drop (link down / timeout / alloc fail). */
static bool send_typed(uint8_t type, const uint8_t *payload, size_t len) {
    if (!link_ready()) return false;
    uint8_t *buf = heap_caps_malloc(len + 1, MALLOC_CAP_SPIRAM);
    if (!buf) return false;
    buf[0] = type;
    memcpy(buf + 1, payload, len);
    int sent = esp_websocket_client_send_bin(s_ws, (const char *)buf, len + 1,
                                             pdMS_TO_TICKS(SEND_TIMEOUT_MS));
    free(buf);
    return sent >= 0;
}

/* ── Streaming tasks ────────────────────────────────────────────────── */

static void camera_task(void *arg) {
    (void)arg;
    int sent = 0, dropped = 0;
    int64_t last_log = esp_timer_get_time();
    while (true) {
        camera_fb_t *fb = esp_camera_fb_get();
        if (!fb) { vTaskDelay(pdMS_TO_TICKS(100)); continue; }
        if (send_typed(MSG_JPEG, fb->buf, fb->len)) sent++; else dropped++;
        esp_camera_fb_return(fb);
        int64_t now = esp_timer_get_time();
        if (now - last_log > 5 * 1000000LL) {
            ESP_LOGI(TAG, "camera: %.1f fps up (%d sent, %d dropped)",
                     sent / ((now - last_log) / 1e6), sent, dropped);
            sent = dropped = 0;
            last_log = now;
        }
        vTaskDelay(pdMS_TO_TICKS(VIDEO_FRAME_MS));
    }
}

static void mic_task(void *arg) {
    (void)arg;
    int16_t *chunk = heap_caps_malloc(MIC_CHUNK_SAMPLES * sizeof(int16_t),
                                      MALLOC_CAP_SPIRAM);
    if (!chunk || !s_rx) { ESP_LOGE(TAG, "mic task: no buffer/channel"); vTaskDelete(NULL); }
    int chunks = 0;
    double rms_acc = 0;
    int64_t last_log = esp_timer_get_time();
    while (true) {
        size_t want = MIC_CHUNK_SAMPLES * sizeof(int16_t), off = 0, nread = 0;
        while (off < want) {
            if (i2s_channel_read(s_rx, (uint8_t *)chunk + off, want - off,
                                 &nread, pdMS_TO_TICKS(1000)) != ESP_OK) break;
            off += nread;
        }
        if (off == 0) continue;
        send_typed(MSG_PCM16, (const uint8_t *)chunk, off);
        double sum2 = 0;
        size_t n = off / sizeof(int16_t);
        for (size_t i = 0; i < n; i++) sum2 += (double)chunk[i] * chunk[i];
        rms_acc += sqrt(sum2 / n);
        chunks++;
        int64_t now = esp_timer_get_time();
        if (now - last_log > 5 * 1000000LL) {
            ESP_LOGI(TAG, "mic: %d chunks up, avg RMS %.0f", chunks,
                     chunks ? rms_acc / chunks : 0);
            chunks = 0; rms_acc = 0;
            last_log = now;
        }
    }
}

/* ── Boot ───────────────────────────────────────────────────────────── */

void app_main(void) {
    ESP_ERROR_CHECK(nvs_flash_init());

    uint8_t mac[6];
    if (esp_read_mac(mac, ESP_MAC_WIFI_STA) == ESP_OK) {
        snprintf(s_node_id, sizeof(s_node_id), "sense-%02x%02x%02x%02x%02x%02x",
                 mac[0], mac[1], mac[2], mac[3], mac[4], mac[5]);
    }
    ESP_LOGI(TAG, "sense-node POC — id=%s, PSRAM free %u KB", s_node_id,
             (unsigned)(heap_caps_get_free_size(MALLOC_CAP_SPIRAM) / 1024));

    esp_err_t cam = camera_init();
    if (cam != ESP_OK)
        ESP_LOGE(TAG, "CAMERA INIT FAILED: %s — Sense board seated?", esp_err_to_name(cam));
    esp_err_t mic = mic_init();
    if (mic != ESP_OK)
        ESP_LOGE(TAG, "MIC INIT FAILED: %s", esp_err_to_name(mic));

    ESP_ERROR_CHECK(wifi_sta_start(NULL));
    if (!wifi_sta_wait_connected(pdMS_TO_TICKS(60000))) {
        ESP_LOGE(TAG, "Wi-Fi failed — sensors idle, rebooting in 30s");
        vTaskDelay(pdMS_TO_TICKS(30000));
        esp_restart();
    }

    if (SENSE_URL[0] != '\0') {
        esp_websocket_client_config_t cfg = {
            .uri = SENSE_URL,
            .reconnect_timeout_ms = 5000,
            .network_timeout_ms = 8000,
            .disable_auto_reconnect = false,
            .ping_interval_sec = 10,
            .pingpong_timeout_sec = 20,
            .keep_alive_enable = true,
            .keep_alive_idle = 6,
            .keep_alive_interval = 3,
            .keep_alive_count = 3,
            /* one VGA JPEG (~20-60 KB) per WS frame */
            .buffer_size = 4096,
        };
        s_ws = esp_websocket_client_init(&cfg);
        esp_websocket_register_events(s_ws, WEBSOCKET_EVENT_ANY, on_ws_event, NULL);
        esp_websocket_client_start(s_ws);

        // Self-update: poll the station's OTA surface (docs/ota.md; poll not
        // push — this link is binary media only). HTTP base derived from
        // SENSE_URL: ws://host:port/sense → http://host:port
        static char ota_base[128];
        const char *rest = NULL;
        const char *scheme = "http";
        if (strncmp(SENSE_URL, "ws://", 5) == 0)  { rest = SENSE_URL + 5; }
        else if (strncmp(SENSE_URL, "wss://", 6) == 0) { rest = SENSE_URL + 6; scheme = "https"; }
        if (rest) {
            const char *slash = strchr(rest, '/');
            int hostlen = slash ? (int)(slash - rest) : (int)strlen(rest);
            if (!memchr(rest, ':', hostlen)) {
                ESP_LOGW(TAG, "SENSE_URL has no explicit port — OTA polls %s://host on the default port", scheme);
            }
            snprintf(ota_base, sizeof(ota_base), "%s://%.*s", scheme, hostlen, rest);
            station_ota_start(ota_base);
        } else {
            ESP_LOGW(TAG, "SENSE_URL scheme not ws://|wss:// — self-update DISABLED");
        }
    } else {
        ESP_LOGW(TAG, "SENSE_URL empty — offline mode, nothing streams");
    }

    if (cam == ESP_OK) xTaskCreate(camera_task, "cam", 6144, NULL, 5, NULL);
    if (mic == ESP_OK) xTaskCreate(mic_task, "mic", 6144, NULL, 6, NULL);
}
