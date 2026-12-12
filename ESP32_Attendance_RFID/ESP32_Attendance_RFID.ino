/* Smart Attendance System - ESP32 Board 2 (Type-C) - SINGLE FILE
 * Open this .ino alone in Arduino IDE. No other sketch files required.
 * Board: ESP32 Dev Module. Libraries: MFRC522, ArduinoJson 7, LiquidCrystal_I2C.
 * Hardware test revision: A=red, B=yellow, C=green, D=DC buzzer, #=tone buzzer.
 * Keep HardwareTestOnly = true for these tests. No Wi-Fi or token needed.
 * Later: set WiFi, laptop gateway URL and terminal device token below.
 * Board 1 / OV7670 V10 stays unchanged; no UART required.
 * Use 3.3V logic on ESP32 pins, level-shift 5V I2C and drive buzzer via transistor.
 */
#include <Arduino.h>
#include <ArduinoJson.h>
#include <HTTPClient.h>
#include <LiquidCrystal_I2C.h>
#include <MFRC522.h>
#include <SPI.h>
#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <Wire.h>
#include <esp_random.h>
#include <time.h>
#include <freertos/FreeRTOS.h>
#include <freertos/task.h>
#include <freertos/queue.h>
#include <initializer_list>

// ==================== EDIT SETTINGS HERE ====================
namespace TerminalConfig {
constexpr char WifiSsid[] = "";
constexpr char WifiPassword[] = "";
// Read the laptop URL from the gateway window, NOT the camera IP.
constexpr char ApiOrigin[] = "https://attendance.example.edu";
constexpr char DeviceToken[] = "";
constexpr bool AllowLocalHttp = false; // trusted isolated test LAN ONLY; false for HTTPS deployment
constexpr bool HardwareTestOnly = true; // STEP 1: leave true. STEP 2: set false after configuring network/token.
constexpr char RootCaPem[] = ""; // production HTTPS CA certificate
constexpr char NtpServer[] = "pool.ntp.org";
constexpr unsigned char LcdAddress = 0x27;
constexpr bool ActiveBuzzer = true; // false for passive buzzer with transistor driver
constexpr bool SerialDiagnostics = true; // HTTP status only, no PIN/token
}
// ==================== END SETTINGS ====================

void setup();
void loop();

namespace {
using namespace TerminalConfig;

// Actual wiring shown in the user's diagram (GPIO numbers).
constexpr uint8_t RfidSelect = 15;
constexpr uint8_t RfidReset = 0xFF; // RC522 RST tied to 3.3V
constexpr uint8_t GreenLed = 5;
constexpr uint8_t RedLed = 19;
constexpr uint8_t YellowLed = 4;
constexpr uint8_t Buzzer = 18; // active-high driver
constexpr uint8_t RowPins[] = {13, 14, 25, 26};
constexpr uint8_t ColumnPins[] = {27, 32, 33, 23};
constexpr uint8_t KeypadRowMode = INPUT_PULLUP;
constexpr char Keys[4][4] = {
  {'1', '2', '3', 'A'}, {'4', '5', '6', 'B'},
  {'7', '8', '9', 'C'}, {'*', '0', '#', 'D'},
};

constexpr uint32_t ReconnectMs = 10000;
constexpr uint32_t SyncMs = 4000;
constexpr uint32_t PinTimeoutMs = 60000;
constexpr uint32_t StandbyMs = 300000;
constexpr uint32_t DuplicateTapMs = 1500;
constexpr uint32_t NoticeMs = 2200;
constexpr size_t SessionIdSize = 33;
constexpr size_t UidSize = 30;
constexpr size_t LcdWidth = 16;

LiquidCrystal_I2C lcd(LcdAddress, LcdWidth, 2);
MFRC522 reader(RfidSelect, RfidReset);

enum class Action : uint8_t { Sync, Stats, Start, CheckIn, Close };
enum class Result : uint8_t { Ok, Rejected, Unavailable, Unknown };

struct Request {
  Action action;
  char pin[9];
  char sessionId[SessionIdSize];
  char uid[UidSize];
  char operationId[33];
};

struct Reply {
  Action action;
  Result result;
  bool active;
  int present;
  int total;
  char sessionId[SessionIdSize];
  char course[LcdWidth + 1];
  char message[LcdWidth + 1];
  char error[33];
};

// Bound response memory while HTTPClient decodes the HTTP body framing.
class ResponseBuffer final : public Stream {
 public:
  size_t write(uint8_t byte) override { return write(&byte, 1); }
  size_t write(const uint8_t* bytes, size_t length) override {
    size_t count = min(length, sizeof(data) - used);
    memcpy(data + used, bytes, count);
    used += count;
    return count;
  }
  int available() override { return 0; }
  int read() override { return -1; }
  int peek() override { return -1; }
  void flush() override {}

  uint8_t data[768];
  size_t used = 0;
};

QueueHandle_t requestQueue = nullptr;
QueueHandle_t replyQueue = nullptr;
char sessionId[SessionIdSize] = "";
char course[LcdWidth + 1] = "";
char pin[9] = "";
char lastUid[UidSize] = "";
char noticeTop[LcdWidth + 1] = "";
char noticeBottom[LcdWidth + 1] = "";
char previousLcd[2][LcdWidth + 1] = {};
size_t pinLength = 0;

bool configured = false;
bool hardwareReady = false;
bool readyBeepPlayed = false;
bool connectedLastLoop = false;
bool timeStarted = false;
bool busy = false;
Action pendingAction = Action::Sync;
bool ipNoticeVisible = false;
uint32_t ipNoticeStarted = 0;
bool haveRoomState = false;
bool syncSoon = true;
bool confirmClose = false;
bool noticeVisible = false;
bool signaling = false;

uint32_t lastReconnect = 0;
uint32_t lastSync = 0;
uint32_t lastInteraction = 0;
uint32_t lastCardRead = 0;
uint32_t lastTap = 0;
uint32_t noticeStarted = 0;
uint32_t signalStarted = 0;
uint16_t signalDuration = 0;

// Explicit declarations for Arduino sketch preprocessing.
bool elapsed(uint32_t now, uint32_t start, uint32_t interval);
bool hasSession();
bool clockReady();
bool configValid();
void copyLcd(char* out, const char* text);
void drawLine(uint8_t row, const char* message);
void draw(const char* top, const char* bottom);
void testLed(uint8_t pin, const char* name);
void testBuzzer(bool passive);
void testKey(char key);
void signal(bool accepted, uint32_t now);
void serviceSignal(uint32_t now);
void showNotice(const char* top, const char* bottom, uint32_t now);
char readKey(uint32_t now);
bool readUid(char* out);
void newOperationId(char* out);
bool isWrite(Action action);
bool validSessionId(const char* id);
bool readCounts(JsonDocument& json, Reply& reply);
bool parseReply(const ResponseBuffer& body, int httpCode, Reply& reply);
Reply perform(const Request& request);
void networkTask(void*);
bool send(Action action, const char* uid = "");
void clearPin();
void setRoomState(const Reply& reply);
void showCounts(int present, int total, uint32_t now);
void receiveReply(uint32_t now);
void serviceConnection(uint32_t now);
void handleKey(char key, uint32_t now);
void handleCard(uint32_t now);
void render(uint32_t now);

bool elapsed(uint32_t now, uint32_t start, uint32_t interval) {
  return now - start >= interval;
}

bool hasSession() {
  return sessionId[0] != '\0';
}

bool clockReady() {
  return AllowLocalHttp || time(nullptr) >= 1704067200;  // A plausible UTC clock is required for TLS.
}

bool configValid() {
  if (AllowLocalHttp) {
    // Explicit staging opt-in: only RFC1918 numeric addresses on port 3001.
    if (strncmp(ApiOrigin, "http://", 7) != 0) return false;
    String address = String(ApiOrigin + 7);
    if (!address.endsWith(":3001")) return false;
    address.remove(address.length() - 5);
    IPAddress ip;
    if (!ip.fromString(address)) return false;
    bool privateIp = ip[0] == 10 || (ip[0] == 172 && ip[1] >= 16 && ip[1] <= 31) || (ip[0] == 192 && ip[1] == 168);
    return privateIp && WifiSsid[0] && strlen(DeviceToken) == 68 && strncmp(DeviceToken, "dev_", 4) == 0;
  }
  if (strncmp(ApiOrigin, "https://", 8) != 0) return false;
  const char* host = ApiOrigin + 8;
  const char* certificate = RootCaPem + strspn(RootCaPem, "\r\n \t");
  constexpr char PemHeader[] = "-----BEGIN CERTIFICATE-----";
  return WifiSsid[0] && WifiPassword[0]
    && strlen(DeviceToken) >= 32
    && !strpbrk(DeviceToken, "\r\n \t")
    && host[0]
    && !strpbrk(host, "/?#@ \r\n\t")
    && strncmp(certificate, PemHeader, sizeof(PemHeader) - 1) == 0;
}

void copyLcd(char* out, const char* text) {
  size_t j = 0;
  for (size_t i = 0; text[i] && j < LcdWidth; ++i) {
    unsigned char ch = text[i];
    if (ch >= ' ' && ch <= '~') out[j++] = ch;
  }
  out[j] = '\0';
}

void drawLine(uint8_t row, const char* message) {
  char line[LcdWidth + 1];
  copyLcd(line, message);
  size_t length = strlen(line);
  memset(line + length, ' ', LcdWidth - length);
  line[LcdWidth] = '\0';
  if (strcmp(previousLcd[row], line) == 0) return;
  strcpy(previousLcd[row], line);
  lcd.setCursor(0, row);
  lcd.print(line);
}

void draw(const char* top, const char* bottom) {
  drawLine(0, top);
  drawLine(1, bottom);
}

// Manual output diagnostics. Only called in HardwareTestOnly mode.
// LEDs: anode via 330 ohm to GPIO, cathode to GND.
// Buzzer: active-high transistor/driver input, NOT a direct 5V load.
void testLed(uint8_t ledPin, const char* name) {
  digitalWrite(RedLed, LOW);
  digitalWrite(YellowLed, LOW);
  digitalWrite(GreenLed, LOW);
  char info[17];
  snprintf(info, sizeof(info), "GPIO %u HIGH", (unsigned)ledPin);
  draw(name, info);
  digitalWrite(ledPin, HIGH);
  if (SerialDiagnostics) Serial.printf("TEST LED GPIO %u HIGH\n", (unsigned)ledPin);
  delay(2000);
  digitalWrite(ledPin, LOW);
  draw(name, "Test finished");
}

void testBuzzer(bool passive) {
  draw(passive ? "Buzzer tone test" : "Buzzer DC test", "GPIO 18 driver");
  if (SerialDiagnostics) Serial.println(passive ? "TEST BUZZER tone 2200 Hz" : "TEST BUZZER DC HIGH");
  if (passive) tone(Buzzer, 2200);
  else digitalWrite(Buzzer, HIGH);
  delay(1000);
  if (passive) noTone(Buzzer);
  pinMode(Buzzer, OUTPUT);
  digitalWrite(Buzzer, LOW);
  draw("Buzzer test", "Test finished");
}

void testKey(char key) {
  switch (key) {
    case 'A': testLed(RedLed, "Red LED test"); break;
    case 'B': testLed(YellowLed, "Yellow LED test"); break;
    case 'C': testLed(GreenLed, "Green LED test"); break;
    case 'D': testBuzzer(false); break;
    case '#': testBuzzer(true); break;
    default: {
      char label[] = {key, 0};
      draw("Key pressed", label);
      break;
    }
  }
}

void signal(bool accepted, uint32_t now) {
  digitalWrite(GreenLed, accepted ? HIGH : LOW);
  digitalWrite(RedLed, accepted ? LOW : HIGH);
  if (ActiveBuzzer) digitalWrite(Buzzer, HIGH);
  else tone(Buzzer, accepted ? 2200 : 400);
  signalStarted = now;
  signalDuration = accepted ? 100 : 500;
  signaling = true;
}

void serviceSignal(uint32_t now) {
  if (!signaling || !elapsed(now, signalStarted, signalDuration)) return;
  if (!ActiveBuzzer) noTone(Buzzer);
  digitalWrite(Buzzer, LOW);
  digitalWrite(GreenLed, LOW);
  digitalWrite(RedLed, LOW);
  signaling = false;
}

void showNotice(const char* top, const char* bottom, uint32_t now) {
  copyLcd(noticeTop, top);
  copyLcd(noticeBottom, bottom);
  noticeStarted = now;
  noticeVisible = true;
}

char readKey(uint32_t now) {
  static char candidate = '\0';
  static uint32_t changedAt = 0;
  static bool waitingForRelease = false;
  static uint32_t scannedAt = 0;
  if (!elapsed(now, scannedAt, 5)) return '\0';
  scannedAt = now;

  char found = '\0';
  for (size_t col = 0; col < 4; ++col) {
    digitalWrite(ColumnPins[col], LOW);
    delayMicroseconds(12);  // Let the passive matrix settle.
    for (size_t row = 0; row < 4; ++row) {
      if (digitalRead(RowPins[row]) == LOW) {
        found = found ? '\x01' : Keys[row][col];
      }
    }
    digitalWrite(ColumnPins[col], HIGH);  // Release the open-drain column.
  }

  if (found != candidate) {
    candidate = found;
    changedAt = now;
  }
  if (!elapsed(now, changedAt, 25)) return '\0';
  if (!candidate) {
    waitingForRelease = false;
  } else if (!waitingForRelease) {
    waitingForRelease = true;
    if (candidate != '\x01') return candidate;
  }
  return '\0';
}

bool readUid(char* out) {
  if (!reader.PICC_IsNewCardPresent() || !reader.PICC_ReadCardSerial()) return false;

  const byte length = reader.uid.size;
  bool validLength = length == 4 || length == 7 || length == 10;
  if (validLength) {
    size_t offset = 0;
    for (byte index = 0; index < length; ++index) {
      offset += snprintf(out + offset, UidSize - offset, index ? ":%02X" : "%02X",
                         static_cast<unsigned>(reader.uid.uidByte[index]));
    }
  }
  reader.PICC_HaltA();
  reader.PCD_StopCrypto1();
  return validLength;
}

void newOperationId(char* out) {
  uint8_t bytes[16];
  esp_fill_random(bytes, sizeof(bytes));
  for (size_t i = 0; i < sizeof(bytes); ++i) {
    snprintf(out + i * 2, 3, "%02x", static_cast<unsigned>(bytes[i]));
  }
}

const char* endpoint(Action action) {
  switch (action) {
    case Action::Start: return "/api/device/v1/session/start";
    case Action::CheckIn: return "/api/device/v1/attendance";
    case Action::Close: return "/api/device/v1/session/close";
    case Action::Sync:
    case Action::Stats: return "/api/device/v1/session/current";
  }
  return "";
}

bool isWrite(Action action) {
  return action != Action::Sync && action != Action::Stats;
}

bool validSessionId(const char* id) {
  size_t length = strlen(id);
  if (length == 0 || length >= SessionIdSize) return false;
  return strspn(id, "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-") == length;
}

bool readCounts(JsonDocument& json, Reply& reply) {
  if (!json["present"].is<int>() || !json["total"].is<int>()) return false;
  reply.present = json["present"].as<int>();
  reply.total = json["total"].as<int>();
  return reply.present >= 0 && reply.total >= reply.present && reply.total <= 10000;
}

bool parseReply(const ResponseBuffer& body, int httpCode, Reply& reply) {
  JsonDocument json;
  if (deserializeJson(json, body.data, body.used)) return false;
  const char* status = json["status"] | "";
  if (httpCode >= 400) {
    const char* error = json["code"] | "";
    if (strcmp(status, "error") != 0 || !error[0]) return false;
    strlcpy(reply.error, error, sizeof(reply.error));
    reply.result = Result::Rejected;
    return true;
  }
  if (httpCode < 200 || httpCode >= 300 || strcmp(status, "ok") != 0) return false;

  if (reply.action == Action::CheckIn) {
    if (!readCounts(json, reply)) return false;
    copyLcd(reply.message, json["lcd_message"] | "");
  } else {
    if (!json["active"].is<bool>()) return false;
    reply.active = json["active"].as<bool>();
    if (reply.action == Action::Start && !reply.active) return false;
    if (reply.action == Action::Close && reply.active) return false;
    if (reply.active) {
      const char* id = json["session_id"] | "";
      if (!validSessionId(id) || !readCounts(json, reply)) return false;
      strlcpy(reply.sessionId, id, sizeof(reply.sessionId));
      copyLcd(reply.course, json["course_name"] | "");
    }
  }

  reply.result = Result::Ok;
  return true;
}

// The worker owns all TLS and HTTP work. The display and keypad keep running
// while a request waits for the network.
Reply perform(const Request& request) {
  Reply reply{};
  reply.action = request.action;
  reply.result = Result::Unavailable;
  const bool write = isWrite(request.action);
  JsonDocument input;
  if (request.action == Action::Start || request.action == Action::Close) input["pin"] = request.pin;
  if (request.action == Action::CheckIn || request.action == Action::Close) input["session_id"] = request.sessionId;
  if (request.action == Action::CheckIn) input["rfid_uid"] = request.uid;
  String payload;
  if (write) serializeJson(input, payload);

  const int attempts = write ? 3 : 1;
  for (int attempt = 0; attempt < attempts; ++attempt) {
    if (WiFi.status() != WL_CONNECTED || !clockReady()) break;

    WiFiClient plain;
    WiFiClientSecure connection;
    if (!AllowLocalHttp) {
      connection.setCACert(RootCaPem);
      connection.setHandshakeTimeout(6);
    }
    HTTPClient http;
    const String url = String(ApiOrigin) + endpoint(request.action);
    http.setConnectTimeout(4000);
    http.setTimeout(write ? 6500 : 5500);
    http.setReuse(false);
    if (!(AllowLocalHttp ? http.begin(plain, url) : http.begin(connection, url))) break;
    http.addHeader("Authorization", String("Bearer ") + DeviceToken);
    http.addHeader("Accept", "application/json");
    if (write) {
      http.addHeader("Content-Type", "application/json");
      http.addHeader("Idempotency-Key", request.operationId);
    }
    int status = write ? http.POST(payload) : http.GET();
    if (SerialDiagnostics) Serial.printf("Terminal request type=%u HTTP=%d\n",
                                         static_cast<unsigned>(request.action), status);
    reply.result = Result::Unknown;
    if (status == 429) {
      reply.result = Result::Rejected;
      strlcpy(reply.error, "RATE_LIMITED", sizeof(reply.error));
    } else if (status >= 200 && status < 500 && status != 408) {
      ResponseBuffer body;
      int length = http.getSize();
      if (length <= static_cast<int>(sizeof(body.data)) && http.writeToStream(&body) > 0) {
        parseReply(body, status, reply);
      }
    }
    http.end();
    if (reply.result == Result::Ok || reply.result == Result::Rejected) break;
    if (attempt + 1 < attempts) vTaskDelay(pdMS_TO_TICKS(350U << attempt));
  }
  return reply;
}

void networkTask(void*) {
  Request request{};
  for (;;) {
    if (xQueueReceive(requestQueue, &request, portMAX_DELAY) != pdTRUE) continue;
    Reply reply = perform(request);
    memset(&request, 0, sizeof(request));
    xQueueSend(replyQueue, &reply, portMAX_DELAY);
  }
}

bool send(Action action, const char* uid) {
  if (busy || WiFi.status() != WL_CONNECTED || !clockReady()) return false;
  Request request{};
  request.action = action;
  strlcpy(request.pin, pin, sizeof(request.pin));
  strlcpy(request.sessionId, sessionId, sizeof(request.sessionId));
  strlcpy(request.uid, uid, sizeof(request.uid));
  if (isWrite(action)) newOperationId(request.operationId);
  if (xQueueSend(requestQueue, &request, 0) != pdTRUE) return false;
  busy = true;
  pendingAction = action;
  if (action == Action::Sync || action == Action::Stats) {
    lastSync = millis();
    syncSoon = false;
  }
  memset(&request, 0, sizeof(request));
  return true;
}

void clearPin() {
  memset(pin, 0, sizeof(pin));
  pinLength = 0;
}

void setRoomState(const Reply& reply) {
  haveRoomState = true;
  if (strcmp(sessionId, reply.sessionId) != 0 || (!reply.active && confirmClose)) {
    confirmClose = false;
    clearPin();
    lastUid[0] = '\0';
  }
  strlcpy(sessionId, reply.sessionId, sizeof(sessionId));
  strlcpy(course, reply.course, sizeof(course));
}

const char* rejectionMessage(const char* error) {
  if (!strcmp(error, "BAD_PIN")) return "Incorrect PIN";
  if (!strcmp(error, "NO_SCHEDULE")) return "No class now";
  if (!strcmp(error, "UNKNOWN_CARD")) return "Unknown card";
  if (!strcmp(error, "CARD_INACTIVE")) return "Card inactive";
  if (!strcmp(error, "NOT_ENROLLED")) return "Not enrolled";
  if (!strcmp(error, "WRONG_GROUP")) return "Wrong group";
  if (!strcmp(error, "SESSION_ACTIVE")) return "Session exists";
  if (!strcmp(error, "SESSION_CLOSED")) return "Session closed";
  if (!strcmp(error, "RATE_LIMITED")) return "Wait and retry";
  if (!strcmp(error, "DEVICE_UNAUTHORIZED")) return "Check token";
  if (!strcmp(error, "CLIENT_NOT_ALLOWED")) return "Gateway IP deny";
  if (!strcmp(error, "BACKEND_UNAVAILABLE")) return "Backend offline";
  if (!strcmp(error, "NOT_FOUND")) return "Wrong API path";
  return "Request declined";
}

void showCounts(int present, int total, uint32_t now) {
  char counts[LcdWidth + 1];
  snprintf(counts, sizeof(counts), "%d / %d", present, total);
  showNotice("Present / Total", counts, now);
}

void receiveReply(uint32_t now) {
  Reply reply{};
  if (xQueueReceive(replyQueue, &reply, 0) != pdTRUE) return;
  busy = false;
  // Space read-only sync attempts from completion, not request start.
  if (reply.action == Action::Sync || reply.action == Action::Stats) lastSync = now;
  if (reply.result == Result::Ok) {
    if (reply.action == Action::CheckIn) {
      showNotice(reply.message[0] ? reply.message : "Card recorded", "Attendance saved", now);
      signal(true, now);
      return;
    }
    setRoomState(reply);
    if (!readyBeepPlayed) {
      signal(true, now);
      readyBeepPlayed = true;
    }
    switch (reply.action) {
      case Action::Start:
        showNotice("Session started", course, now);
        signal(true, now);
        break;
      case Action::Close:
        showNotice("Session closed", "Attendance saved", now);
        signal(true, now);
        break;
      case Action::Stats:
        if (hasSession()) showCounts(reply.present, reply.total, now);
        else showNotice("No active class", "Enter PIN + #", now);
        break;
      case Action::Sync:
      case Action::CheckIn:
        break;
    }
    return;
  }

  if (reply.action == Action::Sync || reply.action == Action::Stats) {
    haveRoomState = false;
  }
  if (!strcmp(reply.error, "ALREADY_RECORDED")) {
    showNotice("Already recorded", "One entry saved", now);
    signal(true, now);
    return;
  }
  if (reply.result == Result::Rejected) {
    if (!strcmp(reply.error, "SESSION_CLOSED") || !strcmp(reply.error, "SESSION_ACTIVE")) {
      haveRoomState = false;
      syncSoon = true;
      confirmClose = false;
    }
    showNotice(rejectionMessage(reply.error), "Check and retry", now);
  } else {
    if (reply.action == Action::Start || reply.action == Action::Close || reply.action == Action::CheckIn) {
      haveRoomState = false;
      syncSoon = true;
      confirmClose = false;
    }
    showNotice(reply.result == Result::Unknown ? "Result unknown" : "Network offline",
               reply.action == Action::CheckIn ? "Tap again later" : "Check room state", now);
  }
  if (reply.action != Action::Sync) signal(false, now);
}

void serviceConnection(uint32_t now) {
  const bool connected = WiFi.status() == WL_CONNECTED;
  if (connected && !connectedLastLoop) {
    haveRoomState = false;
    syncSoon = true;
    String ip = WiFi.localIP().toString();
    showNotice("Wi-Fi IP", ip.c_str(), now);
    if (!AllowLocalHttp && !timeStarted) {
      configTime(0, 0, NtpServer);
      timeStarted = true;
    }
  }
  if (!connected && connectedLastLoop) {
    haveRoomState = false;
    confirmClose = false;
    clearPin();
  }
  if (!connected && elapsed(now, lastReconnect, ReconnectMs)) {
    WiFi.reconnect();
    lastReconnect = now;
  }
  connectedLastLoop = connected;
}

void handleKey(char key, uint32_t now) {
  if (!key) return;
  // Always allow the IP screen, even if the gateway is offline or a poll is pending.
  if (key == 'A') {
    ipNoticeVisible = true;
    ipNoticeStarted = now;
    lastInteraction = now;
    return;
  }
  if (busy && pendingAction != Action::Sync) return;
  ipNoticeVisible = false;
  lastInteraction = now;
  noticeVisible = false;

  if (key == 'C') {
    confirmClose = false;
    clearPin();
    return;
  }
  if (key == '*' && hasSession() && !confirmClose) {
    if (!send(Action::Stats)) showNotice("Stats unavailable", "Check Wi-Fi", now);
    return;
  }
  if (!haveRoomState) return;
  if (hasSession() && !confirmClose) {
    if (key == '#') confirmClose = true;
    return;
  }
  if (key >= '0' && key <= '9' && pinLength < sizeof(pin) - 1) {
    pin[pinLength++] = key;
    pin[pinLength] = '\0';
  } else if (key == '*' && pinLength > 0) {
    pin[--pinLength] = '\0';
  } else if (key == 'D') {
    clearPin();
  } else if (key == '#') {
    if (pinLength < 4) {
      showNotice("PIN needs 4-8", "digits", now);
    } else {
      if (busy) {
        showNotice("Wait for sync", "Then press #", now);
      } else if (send(confirmClose ? Action::Close : Action::Start)) {
        clearPin();
      } else {
        showNotice("Cannot send PIN", "Check Wi-Fi", now);
      }
    }
  }
}

void handleCard(uint32_t now) {
  if (busy || confirmClose || pinLength || !elapsed(now, lastCardRead, 25)) return;
  lastCardRead = now;
  char uid[UidSize];
  if (!readUid(uid)) return;
  if (strcmp(uid, lastUid) == 0 && !elapsed(now, lastTap, DuplicateTapMs)) return;
  strlcpy(lastUid, uid, sizeof(lastUid));
  lastTap = now;
  lastInteraction = now;
  if (!hasSession()) {
    showNotice("No active class", "Enter PIN + #", now);
    signal(false, now);
    return;
  }
  if (!haveRoomState || !send(Action::CheckIn, uid)) {
    showNotice("Tap not sent", "Tap again later", now);
    signal(false, now);
  }
}

void render(uint32_t now) {
  if (noticeVisible && elapsed(now, noticeStarted, NoticeMs)) noticeVisible = false;
  if (ipNoticeVisible && elapsed(now, ipNoticeStarted, 5000)) ipNoticeVisible = false;
  if (!hardwareReady) {
    draw("Startup failed", "Restart terminal");
  } else if (!configured) {
    draw("Setup required", "See wiring guide");
  } else if (ipNoticeVisible) {
    String ip = WiFi.localIP().toString();
    draw("Terminal IP", WiFi.status() == WL_CONNECTED ? ip.c_str() : "Wi-Fi offline");
  } else if (noticeVisible) {
    draw(noticeTop, noticeBottom);
  } else if (WiFi.status() != WL_CONNECTED) {
    draw("Wi-Fi offline", "Reconnecting...");
  } else if (!clockReady()) {
    draw("Setting clock", "Waiting for NTP");
  } else if (!haveRoomState || (busy && pendingAction != Action::Sync)) {
    draw(busy ? "Contacting API" : "Room not synced", "A=IP Check relay");
  } else if (elapsed(now, lastInteraction, StandbyMs)) {
    draw(hasSession() ? "Session standby" : "Terminal idle",
         hasSession() ? "Tap card to wake" : "Enter PIN + #");
  } else if (confirmClose || pinLength) {
    char mask[sizeof(pin)] = {};
    memset(mask, '*', pinLength);
    draw(confirmClose ? "Close PIN + #" : "Start PIN + #", mask);
  } else if (hasSession()) {
    draw(course[0] ? course : "Session active", "Tap card *Stats");
  } else {
    draw("System ready", "Enter PIN + #");
  }
}
}  // namespace

void setup() {
  if (SerialDiagnostics) { Serial.begin(115200); Serial.println("Board 2 - Single file attendance terminal"); }
  for (uint8_t output : {GreenLed, RedLed, YellowLed, Buzzer}) {
    pinMode(output, OUTPUT);
    digitalWrite(output, LOW);
  }

  Wire.begin(21, 22);
  lcd.init();
  lcd.backlight();
  configured = HardwareTestOnly || configValid();
  hardwareReady = true;
  if (!configured) {
    render(millis());
    return;
  }

  for (uint8_t row : RowPins) pinMode(row, KeypadRowMode);
  for (uint8_t column : ColumnPins) {
    pinMode(column, OUTPUT_OPEN_DRAIN);
    digitalWrite(column, HIGH);
  }
  SPI.begin(2, 34, 0, RfidSelect);
  reader.PCD_Init();
  if (SerialDiagnostics) Serial.printf("RFID version: 0x%02X\n", reader.PCD_ReadRegister(MFRC522::VersionReg));
  if (HardwareTestOnly) {
    testLed(RedLed, "Red LED test");
    testLed(YellowLed, "Yellow LED test");
    testLed(GreenLed, "Green LED test");
    testBuzzer(!ActiveBuzzer);
    byte version = reader.PCD_ReadRegister(MFRC522::VersionReg);
    draw(version == 0 || version == 0xFF ? "RFID check wires" : "Hardware test", "Key or tap card");
    return;
  }

  requestQueue = xQueueCreate(1, sizeof(Request));
  replyQueue = xQueueCreate(1, sizeof(Reply));
  hardwareReady = requestQueue && replyQueue
    && xTaskCreate(networkTask, "attendance-http", 16384, nullptr, 1, nullptr) == pdPASS;
  if (hardwareReady) {
    WiFi.persistent(false);
    WiFi.mode(WIFI_STA);
    WiFi.setAutoReconnect(true);
    WiFi.setSleep(false);
    WiFi.begin(WifiSsid, WifiPassword);
    lastReconnect = lastInteraction = millis();
  }
  render(millis());
}

void loop() {
  uint32_t now = millis();
  if (!hardwareReady || !configured) {
    vTaskDelay(pdMS_TO_TICKS(10));
    return;
  }

  if (HardwareTestOnly) {
    char key = readKey(now);
    if (key) testKey(key);
    char uid[UidSize] = {};
    if (readUid(uid)) {
      char first[17] = {}, second[17] = {};
      strncpy(first, uid, 16);
      if (strlen(uid) > 16) strlcpy(second, uid + 16, sizeof(second));
      draw(first, second[0] ? second : "Card UID");
      if (SerialDiagnostics) Serial.printf("TEST CARD UID: %s\n", uid);
    }
    delay(5);
    return;
  }
  serviceSignal(now);
  serviceConnection(now);
  receiveReply(now);
  if ((pinLength || confirmClose) && elapsed(now, lastInteraction, PinTimeoutMs)) {
    confirmClose = false;
    clearPin();
  }
  handleKey(readKey(now), now);
  handleCard(now);
  if (!busy && (syncSoon || elapsed(now, lastSync, SyncMs)) && !pinLength && !confirmClose) {
    send(Action::Sync);
  }
  if (!signaling) {
    const bool online = WiFi.status() == WL_CONNECTED && haveRoomState;
    digitalWrite(GreenLed, online && hasSession() ? HIGH : LOW);
    digitalWrite(YellowLed, online ? (!hasSession() ? HIGH : LOW) : ((now / 350) % 2));
  } else digitalWrite(YellowLed, LOW);
  render(now);
  vTaskDelay(1);
}
