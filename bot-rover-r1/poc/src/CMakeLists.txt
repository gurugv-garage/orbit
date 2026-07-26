idf_component_register(
    SRCS "main.c" "wifi_sta.c" "station_ota.c"
    INCLUDE_DIRS "." "../include"
    REQUIRES
        esp_timer
        esp_driver_i2s   # PDM RX for the Sense mic
        esp_psram
        esp_wifi
        nvs_flash
        esp_event
        esp_netif
        app_update       # esp_ota_ops (mark-valid / rollback)
        esp_https_ota    # streamed OTA into the inactive slot
        esp_http_client
        json             # cJSON (parse /latest)
    # esp32-camera + esp_websocket_client arrive via idf_component.yml
    # (managed components); the component manager wires them into main.
)
