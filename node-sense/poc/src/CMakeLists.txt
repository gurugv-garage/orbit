idf_component_register(
    SRCS "main.c" "wifi_sta.c"
    INCLUDE_DIRS "." "../include"
    REQUIRES
        esp_timer
        esp_driver_i2s   # PDM RX for the Sense mic
        esp_psram
        esp_wifi
        nvs_flash
        esp_event
        esp_netif
    # esp32-camera + esp_websocket_client arrive via idf_component.yml
    # (managed components); the component manager wires them into main.
)
