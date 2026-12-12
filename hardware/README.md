# ESP32 attendance terminal

The sketch targets an ESP32 DevKit V1 with an **ESP32-WROOM-32 or WROOM-32E** module, an RC522 SPI reader, a 16×2 I²C LCD, a 4×4 passive keypad, two LEDs and an active buzzer. For the default wiring, confirm the board exposes GPIO34, GPIO35, GPIO36 and GPIO39. The firmware calls the implemented [versioned device API](#device-api). Provision a staging room and HTTPS gateway before commissioning. [Backend provisioning](../backend/README.md#provision-a-room-terminal)

## Wiring

Power down before connecting modules. Use the GPIO numbers printed on the board and connect all grounds. Some boards label GPIO36 as **VP** and GPIO39 as **VN**.

| Module | Signal | ESP32 connection |
| --- | --- | --- |
| RC522 | SCK, MISO, MOSI | GPIO18, GPIO19, GPIO23 |
| RC522 | SDA/SS, RST | GPIO17, GPIO4 |
| RC522 | Power | 3.3 V and GND. Leave IRQ disconnected. |
| LCD backpack | SDA, SCL | GPIO21 and GPIO22 on the **3.3 V side** of an I²C level shifter when the backpack runs at 5 V |
| LCD backpack | Power | Use the voltage the backpack is rated for. For a 5 V backpack, connect its SDA/SCL and pull-ups on the high-voltage side of the shifter. |
| Keypad | R1–R4 | GPIO34, GPIO35, GPIO36, GPIO39. Add **one 10 kΩ pull-up to 3.3 V per row**. |
| Keypad | C1–C4 | GPIO13, GPIO14, GPIO25, GPIO26 |
| LEDs | Green and red | GPIO16 and GPIO27, each through its own 330 Ω series resistor. LED cathodes go to GND. |
| Buzzer | Active-high control | GPIO33 through a low-side transistor or an appropriate driver module. Power the buzzer at its rated voltage. |

The keypad connector order varies. Use its pinout or a continuity meter to identify rows and columns. The keypad layout is the standard `123A / 456B / 789C / *0#D`. The firmware polls the rows and releases all inactive columns in open-drain mode. GPIO16 and GPIO17 must be available on the module. ESP32 GPIO34–39 are input-only and require external pull-ups. [Espressif GPIO reference](https://docs.espressif.com/projects/esp-idf/en/stable/esp32/api-reference/peripherals/gpio.html#gpio-summary)

Use a transistor driver even if the buzzer has a small current rating. A bare electromagnetic buzzer also needs a flyback diode across it. Keep 5 V pull-ups off the ESP32 pins. The RC522’s pin labeled `SDA` is chip select in this wiring. Power it at 3.3 V. [NXP MFRC522 datasheet](https://www.nxp.com/docs/en/data-sheet/MFRC522.pdf)

### Original wiring

For a terminal assembled with the original GPIO assignments, uncomment `#define ATTENDANCE_LEGACY_WIRING` in `terminal_config.h` and build with these connections.

| Module | Signal | ESP32 connection |
| --- | --- | --- |
| Keypad | R1–R4 | GPIO13, GPIO15, GPIO14, GPIO33. The firmware enables the internal row pull-ups. |
| Keypad | C1–C4 | GPIO26, GPIO25, GPIO32, GPIO4 |
| RC522 | SDA/SS, RST | GPIO16, GPIO27 |
| LEDs | Green and red | GPIO2 and GPIO0, each through a 330 Ω series resistor. The old yellow LED output on GPIO17 is unused. |
| Buzzer | Active-high control | GPIO12 through the driver described above. |

Keep the SPI data lines, I²C lines and module power connections from the main wiring table. GPIO0, GPIO2, GPIO12 and GPIO15 affect boot configuration. Keep keys released during reset and use driver circuits that preserve the board's reset levels. If the board fails to boot or flash, power it down and disconnect the peripherals before retrying. [ESP32 boot mode selection](https://docs.espressif.com/projects/esptool/en/latest/esp32/advanced-topics/boot-mode-selection.html)

### Two-board camera diagram wiring

For the Type-C attendance board with three LEDs shown alongside the OV7670 camera, use the primary sketch with `ATTENDANCE_DIAGRAM_WIRING` in `terminal_config.h`. The Windows bench setup below enables this profile automatically. Use the ESP32-WROOM-32 pin labels to identify each connection.

| Module | Signal | ESP32 connection |
| --- | --- | --- |
| RC522 | SCK, MISO, MOSI, SDA/SS | GPIO2, GPIO34, GPIO0, GPIO15 |
| RC522 | RST, power | Tie RST to 3.3 V. Power the module at 3.3 V. |
| LCD backpack | SDA, SCL | GPIO21 and GPIO22 on the 3.3 V side of a bidirectional I²C level shifter. Power a 5 V backpack on the 5 V side and keep the two sides' pull-ups on their respective supply rails. |
| Keypad | R1–R4, C1–C4 | GPIO13, GPIO14, GPIO25, GPIO26 for rows. GPIO27, GPIO32, GPIO33, GPIO23 for columns. The firmware enables the internal row pull-ups. Verify the keypad's connector order before wiring. |
| LEDs | Green, red, yellow | GPIO5, GPIO19, GPIO4, each through its own 330 Ω series resistor. Connect each cathode to GND. |
| Buzzer | Active-high control | GPIO18 drives a 3.3 V-compatible low-side transistor or driver module. Power the buzzer at its rated voltage. Fit a flyback diode across a bare electromagnetic buzzer. |

The diagram omits the LCD level shifter and shows the buzzer connected directly. Add both the shifter and buzzer driver before powering the assembly. The diagram's current values are estimates. Check the actual modules and their supply ratings. [Espressif ESP32 datasheet](https://documentation.espressif.com/esp32_datasheet_en.pdf) · [TI PCF8574 datasheet](https://www.ti.com/lit/ds/symlink/pcf8574.pdf)

Power each ESP32 through its own USB input and connect the grounds. Leave the boards' 5 V rails separate. The camera pilot uses Wi-Fi and PocketBase for coordination, so leave the diagram's UART crossover disconnected for this workflow. On the attendance board, the RC522 uses GPIO0, GPIO2 and GPIO15, and the green LED uses GPIO5. These pins are sampled at reset. If the board cannot boot or enter download mode, power it down and disconnect the RC522 before retrying. [ESP32 boot mode selection](https://docs.espressif.com/projects/esptool/en/latest/esp32/advanced-topics/boot-mode-selection.html)

The [OV7670 sketch](../ESP32_CAM/ESP32_CAM.ino) uses the diagram's video signal mapping. The camera's RESET and PWDN are wired directly on the module side as shown, with RESET at 3.3 V and PWDN at GND. Confirm the module's actual labels, including whether it prints RESET as RET. Fill the camera sketch's local Wi-Fi settings before flashing and keep those values out of Git.

#### Test with the local portal on Windows

For the RFID firmware that uses a signed LAN clock on `tedata`, see [the Windows DHCP and gateway setup](terminal_lan/README.md).

Keep PocketBase and the portal running on localhost. Run these commands from the project root and enter the laptop's IPv4 address on the 2.4 GHz network used by the ESP32.

```powershell
$lanAddress = Read-Host 'IPv4 address of the laptop on the ESP32 network'
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\hardware\terminal_bench\prepare.ps1 -LanAddress $lanAddress
node .\hardware\terminal_bench\gateway.mjs $lanAddress
```

The preparation script prompts for the room code, local portal administrator credentials, and Wi-Fi details, then creates the terminal's private configuration. Leave the gateway running while testing. The gateway forwards the terminal's four device routes to loopback PocketBase. Select the port for the attendance board in Arduino IDE and upload the sketch using **ESP32 Dev Module**. On the LCD, wait for `System ready` or the name of an active class. Open a published test class for that room with the instructor PIN followed by `#`, or join the class already opened by the camera app. Tap an active test card assigned to a student on the roster. Confirm `Card recorded`, tap the card again, and check that the attendance view shows one entry.

## Build and configure

Use Arduino CLI or Arduino IDE with Espressif’s ESP32 board package **3.3.8**. Install **MFRC522 1.4.12**, **ArduinoJson 7.4.3** and **LiquidCrystal_I2C 2.0.0** by Martin Kubovčík and Frank de Brabander. WiFi, WiFiClientSecure, HTTPClient, Wire and SPI are supplied by the ESP32 core. This sketch scans the keypad directly. [ESP32 core release](https://github.com/espressif/arduino-esp32/releases/tag/3.3.8) · [LCD library](https://github.com/markub3327/LiquidCrystal_I2C)

1. Copy [terminal_config.example.h](attendance_terminal/terminal_config.example.h) to `attendance_terminal/terminal_config.h`. Fill the 2.4 GHz Wi-Fi SSID and password, HTTPS API origin, provisioned device token, and CA certificate in PEM format. Use the issuing trust chain approved for the deployment. Configure an accessible NTP server and adjust the LCD address if needed. The private header is ignored by Git.
2. Compile from the repository root with the ESP32 Dev Module profile. The real board should have the WROOM pinout above. Confirm the serial port by unplugging and reconnecting the specific board before uploading.
3. Upload only to the identified terminal with the room’s credentials. Treat any provisioned binary as sensitive because a local build embeds those credentials. Bench-test with a staging token and revoke it before deployment.

Build command for the DOIT ESP32 DevKit V1

```sh
arduino-cli compile --fqbn esp32:esp32:esp32doit-devkit-v1 hardware/attendance_terminal
```

After confirming the port, replace `COMx` with that port and build/upload the provisioned sketch.

```sh
arduino-cli compile --upload --port COMx --fqbn esp32:esp32:esp32doit-devkit-v1 hardware/attendance_terminal
```

## Terminal controls

| Control | Behavior |
| --- | --- |
| Digits, then `#` | Start the scheduled room session with a 4–8 digit masked instructor PIN. |
| RFID tap | Send the UID to the server. The terminal displays success only after the server confirms the result. A duplicate displays “Already recorded”. |
| `*` while a session is open | Show the server’s present and total counts. During PIN entry, `*` deletes the last digit. |
| `#` during a session | Enter close mode, enter the current PIN of the instructor who opened the class, and press `#` again. |
| `C` / `D` | Cancel PIN entry / clear its digits. |
| Five minutes of inactivity | Put the display into standby. The backend still owns the session, and a card tap wakes an open room. |

Use [the primary attendance terminal sketch](attendance_terminal/attendance_terminal.ino) for this workflow. The standalone RFID sketch is for the alternative bench setup in the hardware handoff. The primary terminal polls PocketBase every four seconds on a healthy connection. PIN digits survive a background sync when the room state stays the same. If the class changes while you type, enter the PIN again for the new state. The terminal retries uncertain writes with the same request identifier and restores the room state after a restart.

## Device API

Expose these routes on the same HTTPS origin given to the firmware. Authenticate every call with `Authorization: Bearer <device-token>` and derive the room from that token. The terminal does not supply a room identifier. Require the device credential type and its active server-side room binding. Use UTC in storage and compute timetable windows in Africa/Cairo on the server.

Each POST supplies an `Idempotency-Key` header containing 32 lowercase hexadecimal characters. Scope persistence to the device and key, and commit the result and attendance mutation together. A retry of the same operation returns the same normalized result. Reject a reused key with a different operation or body. Keep the key for at least 24 hours. Use a protected digest of normalized inputs so stored idempotency metadata cannot be used to recover a PIN. Keep response bodies at or below 768 bytes, including gateway errors where possible.

| Method and path | JSON request | Successful response fields |
| --- | --- | --- |
| `GET /api/device/v1/session/current` | — | `status: "ok"`, `active: false` when idle. When active, return `active: true`, `session_id`, `course_name`, `present`, `total`. |
| `POST /api/device/v1/session/start` | `pin` | `status: "ok"`, `active: true`, `session_id`, `course_name`, `present`, `total`. |
| `POST /api/device/v1/attendance` | `session_id`, `rfid_uid` | `status: "ok"`, `present`, `total`, optional `lcd_message`. |
| `POST /api/device/v1/session/close` | `session_id`, `pin` | `status: "ok"`, `active: false`. |

Session IDs use 1–32 ASCII letters, digits, hyphens, or underscores. UIDs are uppercase hexadecimal octets separated by colons, with 4, 7 or 10 octets. PINs are strings so leading zeroes survive. Counts are integers, with 0 ≤ present ≤ total ≤ 10,000. `present` includes present and late students. `total` is the session roster size. The LCD uses printable ASCII with a 16-character limit per line. Supply a short ASCII course label and use a non-personal default such as “Card recorded”. If the institution approves a public greeting, send only a short display name in `lcd_message`.

Return JSON with `status: "error"` and a stable `code` on rejected requests. Use 401 for `DEVICE_UNAUTHORIZED`, 403 for `BAD_PIN`, `CARD_INACTIVE`, `NOT_ENROLLED` or `WRONG_GROUP`, 404 for `NO_SCHEDULE` or `UNKNOWN_CARD`, 409 for `SESSION_ACTIVE`, `SESSION_CLOSED`, `ALREADY_RECORDED` or `IDEMPOTENCY_CONFLICT`, and 429 for `RATE_LIMITED`. Use 400 with `INVALID_REQUEST` for an invalid request body. For a new request containing a previously accepted student/session pair, return `ALREADY_RECORDED`. A replay of the original idempotency key retains the original successful response.

## Bench checks

- Confirm the RC522 can read the test cards, each keypad key maps correctly, and both LEDs and the buzzer work. If the LCD is blank, verify its address, contrast, supply and level shifter.
- On a staging room, try a valid and invalid PIN, valid and rejected student taps, a repeated card and close confirmation. Compare the record count on the server after every case.
- Enter a PIN beginning with zero while the room status is syncing, then press `#`. Open a class from the camera app and verify the terminal shows it within five seconds on the local network. Close it with `#`, the opener's PIN, and `#`, and verify camera attendance stops.
- Disconnect Wi-Fi during a tap. Confirm the terminal never reports success without a server response. Restore Wi-Fi, repeat the tap and verify a single record. Power-cycle an open room and confirm the session is recovered.
- Test a revoked device token, an offline NTP server, a clock with the wrong time, a TLS certificate outside the configured chain and a stale session. The terminal should fail closed and recover when the prerequisites are restored.
- Use the [production plan](../docs/production-readiness.txt) for room commissioning and launch acceptance.

## Room commissioning and replacement

1. Record the room code, device ID, board marking, firmware revision, build date and trust-anchor expiry. Keep this record free of room tokens, instructor PINs and Wi-Fi passwords.
2. Verify the installed terminal reaches the HTTPS gateway and configured time server from its room. Run the bench checks with test instructors and cards. Reconcile the terminal counts against the portal and the PDF or Excel export.
3. During a network outage, record the affected period and ask students to retry after reconnection. If the class ends offline, the assigned instructor reconciles the class from the approved backup roster and gives a reason for each manual correction.
4. For a replacement or credential rotation, provision a fresh token for the same room. Configure and bench-check the identified replacement, then revoke the outgoing token. Record the new device and firmware revision. Verify that the response from the replaced credential is unauthorized and that the new terminal restores the room's active state.
