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
#include <sys/time.h>
#include <mbedtls/md.h>

#define ATTENDANCE_DIAGRAM_WIRING
#include "terminal_config.h"

namespace {
using namespace TerminalConfig;

#if defined(ATTENDANCE_DIAGRAM_WIRING)
constexpr uint8_t RfidClock = 2;
constexpr uint8_t RfidMiso = 34;
constexpr uint8_t RfidMosi = 0;
constexpr uint8_t RfidSelect = 15;
constexpr uint8_t RfidReset = MFRC522::UNUSED_PIN;
constexpr uint8_t GreenLed = 5;
constexpr uint8_t RedLed = 19;
constexpr uint8_t YellowLed = 4;
constexpr uint8_t Buzzer = 18;
constexpr uint8_t RowPins[] = {13, 14, 25, 26};
constexpr uint8_t ColumnPins[] = {27, 32, 33, 23};
constexpr uint8_t KeypadRowMode = INPUT_PULLUP;
#else
constexpr uint8_t RfidClock = 18;
constexpr uint8_t RfidMiso = 19;
constexpr uint8_t RfidMosi = 23;
#if defined(ATTENDANCE_LEGACY_WIRING)
constexpr uint8_t RfidSelect = 16;
constexpr uint8_t RfidReset = 27;
constexpr uint8_t GreenLed = 2;
constexpr uint8_t RedLed = 0;
constexpr uint8_t Buzzer = 12;
constexpr uint8_t RowPins[] = {13, 15, 14, 33};
constexpr uint8_t ColumnPins[] = {26, 25, 32, 4};
constexpr uint8_t KeypadRowMode = INPUT_PULLUP;
#else
constexpr uint8_t RfidSelect = 17;
constexpr uint8_t RfidReset = 4;
constexpr uint8_t GreenLed = 16;
constexpr uint8_t RedLed = 27;
constexpr uint8_t Buzzer = 33;
constexpr uint8_t RowPins[] = {34, 35, 36, 39};
constexpr uint8_t ColumnPins[] = {13, 14, 25, 26};
constexpr uint8_t KeypadRowMode = INPUT;  // External 10 kΩ pull-up per row.
#endif
#endif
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
enum class Result : uint8_t { Ok, Rejected, Unavailable, Unknown, ClockUnavailable, ClockRejected };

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
char pendingUid[UidSize] = "";
char noticeTop[LcdWidth + 1] = "";
char noticeBottom[LcdWidth + 1] = "";
char previousLcd[2][LcdWidth + 1] = {};
size_t pinLength = 0;

bool configured = false;
bool hardwareReady = false;
bool readyBeepPlayed = false;
bool connectedLastLoop = false;
bool busy = false;
Action pendingAction = Action::Sync;
bool submitAfterSync = false;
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

bool elapsed(uint32_t now, uint32_t start, uint32_t interval) {
  return now - start >= interval;
}

bool hasSession() {
  return sessionId[0] != '\0';
}

bool clockReady() {
  return time(nullptr) >= 1704067200;  // A plausible UTC clock is required for TLS.
}

bool configValid() {
  if (strncmp(ApiOrigin, "https://", 8) != 0) return false;
  const char* host = ApiOrigin + 8;
  const char* certificate = RootCaPem + strspn(RootCaPem, "\r\n \t");
  constexpr char PemHeader[] = "-----BEGIN CERTIFICATE-----";
  return WifiSsid[0]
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

void signal(bool accepted, uint32_t now) {
  digitalWrite(GreenLed, accepted ? HIGH : LOW);
  digitalWrite(RedLed, accepted ? LOW : HIGH);
  digitalWrite(Buzzer, HIGH);
  signalStarted = now;
  signalDuration = accepted ? 100 : 500;
  signaling = true;
}

void serviceSignal(uint32_t now) {
  if (!signaling || !elapsed(now, signalStarted, signalDuration)) return;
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
Result syncLanClock() {
  char nonce[33];
  newOperationId(nonce);
  WiFiClient socket;
  HTTPClient request;
  request.setConnectTimeout(2300);
  request.setTimeout(2300);
  request.setReuse(false);
  if (!request.begin(socket, String(ClockOrigin) + "/clock/" + nonce)) {
    return Result::ClockUnavailable;
  }

  const int status = request.GET();
  ResponseBuffer response;
  const int length = request.getSize();
  const bool received = status == 200 && length > 0 &&
      length <= static_cast<int>(sizeof(response.data)) &&
      request.writeToStream(&response) == length;
  request.end();
  if (!received) {
    if (SerialDiagnostics) Serial.printf("LAN clock HTTP=%d\n", status);
    return Result::ClockUnavailable;
  }

  JsonDocument data;
  if (deserializeJson(data, response.data, response.used) || !data["utc"].is<uint32_t>()) {
    return Result::ClockRejected;
  }
  const uint32_t seconds = data["utc"].as<uint32_t>();
  const char* mac = data["mac"] | "";
  if (seconds < 1704067200UL || seconds > 4102444800UL || strlen(mac) != 64) {
    return Result::ClockRejected;
  }

  const mbedtls_md_info_t* sha256 = mbedtls_md_info_from_type(MBEDTLS_MD_SHA256);
  if (!sha256) return Result::ClockRejected;
  const char keyLabel[] = "attendance-clock/key/v1";
  unsigned char clockKey[32];
  unsigned char digest[32];
  char message[80];
  const int used = snprintf(message, sizeof(message), "attendance-clock/response/v1\n%s\n%lu",
                            nonce, static_cast<unsigned long>(seconds));
  if (used <= 0 || used >= static_cast<int>(sizeof(message)) ||
      mbedtls_md_hmac(sha256, reinterpret_cast<const unsigned char*>(DeviceToken), strlen(DeviceToken),
                      reinterpret_cast<const unsigned char*>(keyLabel), strlen(keyLabel), clockKey) != 0 ||
      mbedtls_md_hmac(sha256, clockKey, sizeof(clockKey),
                      reinterpret_cast<const unsigned char*>(message), used, digest) != 0) {
    return Result::ClockRejected;
  }

  const char hex[] = "0123456789abcdef";
  unsigned int difference = 0;
  for (size_t i = 0; i < sizeof(digest); ++i) {
    difference |= mac[i * 2] ^ hex[digest[i] >> 4];
    difference |= mac[i * 2 + 1] ^ hex[digest[i] & 0x0F];
  }
  if (difference) return Result::ClockRejected;

  timeval utc = {};
  utc.tv_sec = static_cast<time_t>(seconds);
  if (settimeofday(&utc, nullptr) != 0) return Result::ClockRejected;
  if (SerialDiagnostics) Serial.println("LAN clock verified");
  return Result::Ok;
}



Reply perform(const Request& request) {
  Reply reply{};
  reply.action = request.action;
  reply.result = Result::Unavailable;
  if (WiFi.status() != WL_CONNECTED) return reply;
  if (!clockReady()) {
    reply.result = syncLanClock();
    if (reply.result != Result::Ok) return reply;
    reply.result = Result::Unavailable;
  }
  const bool write = isWrite(request.action);
  JsonDocument input;
  if (request.action == Action::Start || request.action == Action::Close) input["pin"] = request.pin;
  if (request.action == Action::CheckIn || request.action == Action::Close) input["session_id"] = request.sessionId;
  if (request.action == Action::CheckIn) input["rfid_uid"] = request.uid;
  String payload;
  if (write) serializeJson(input, payload);

  for (int attempt = 0; attempt < 4; ++attempt) {
    if (WiFi.status() != WL_CONNECTED || !clockReady()) break;

    WiFiClientSecure connection;
    connection.setCACert(RootCaPem);
    connection.setHandshakeTimeout(6);
    HTTPClient http;
    const String url = String(ApiOrigin) + endpoint(request.action);
    http.setConnectTimeout(4000);
    http.setTimeout(4000);
    http.setReuse(false);
    if (!http.begin(connection, url)) break;
    http.addHeader("Authorization", String("Bearer ") + DeviceToken);
    http.addHeader("Accept", "application/json");
    if (write) {
      http.addHeader("Content-Type", "application/json");
      http.addHeader("Idempotency-Key", request.operationId);
    }
    int status = write ? http.POST(payload) : http.GET();
    if (SerialDiagnostics) Serial.printf("Terminal request type=%u HTTP=%d\n",
                                         static_cast<unsigned>(request.action), status);
    reply.result = status <= 0 && !write ? Result::Unavailable : Result::Unknown;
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
    if (attempt < 3) vTaskDelay(pdMS_TO_TICKS(350U << attempt));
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

bool send(Action action, const char* uid = "") {
  if (busy || WiFi.status() != WL_CONNECTED || (isWrite(action) && !clockReady())) return false;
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
  submitAfterSync = false;
}

void setRoomState(const Reply& reply) {
  haveRoomState = true;
  if (strcmp(sessionId, reply.sessionId) != 0) {
    confirmClose = false;
    clearPin();
    lastUid[0] = '\0';
    pendingUid[0] = '\0';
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
  if (!strcmp(error, "DEVICE_UNAUTHORIZED")) return "Check device key";
  if (!strcmp(error, "ATTENDANCE_UNAVAILABLE")) return "Backend offline";
  if (!strcmp(error, "NOT_FOUND")) return "Check API path";
  return "Request declined";
}

void showCounts(int present, int total, uint32_t now) {
  char counts[LcdWidth + 1];
  snprintf(counts, sizeof(counts), "%d / %d", present, total);
  showNotice("Present / Total", counts, now);
}

void submitPin(uint32_t now) {
  if (send(confirmClose ? Action::Close : Action::Start)) {
    clearPin();
  } else {
    showNotice("Cannot send PIN", "Check Wi-Fi", now);
  }
}

void receiveReply(uint32_t now) {
  Reply reply{};
  if (xQueueReceive(replyQueue, &reply, 0) != pdTRUE) return;
  busy = false;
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
        if (submitAfterSync) {
          submitAfterSync = false;
          submitPin(now);
        }
        break;
      case Action::CheckIn:
        break;
    }
    return;
  }

  if (reply.action == Action::Sync || reply.action == Action::Stats) {
    haveRoomState = false;
    submitAfterSync = false;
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
      clearPin();
    }
    showNotice(rejectionMessage(reply.error),
               reply.action == Action::Close && !strcmp(reply.error, "BAD_PIN")
                 ? "Use opener PIN" : "Check and retry", now);
  } else {
    if (reply.action == Action::Start || reply.action == Action::Close) {
      haveRoomState = false;
      syncSoon = true;
      confirmClose = false;
    }
    if (reply.result == Result::ClockUnavailable) {
      showNotice("Clock unreachable", "Check LAN gateway", now);
      return;
    }
    if (reply.result == Result::ClockRejected) {
      showNotice("Clock rejected", "Check device key", now);
      return;
    }
    if (reply.action == Action::Sync && reply.result == Result::Unavailable) {
      showNotice("HTTPS no reply", "Check LAN gateway", now);
      return;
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
    if (SerialDiagnostics) Serial.println(String("Board IP: ") + WiFi.localIP().toString());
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
  if (!key || (busy && pendingAction != Action::Sync)) return;
  lastInteraction = now;
  noticeVisible = false;
  if (key == 'A') {
    const byte version = reader.PCD_ReadRegister(MFRC522::VersionReg);
    if (version == 0 || version == 0xFF) {
      showNotice("RC522 not found", "Check SPI & 3V3", now);
    } else {
      char details[LcdWidth + 1];
      snprintf(details, sizeof(details), "Version 0x%02X", static_cast<unsigned>(version));
      showNotice("RC522 SPI OK", details, now);
    }
    return;
  }
  if (key == 'B') {
    const String ip = WiFi.localIP().toString();
    showNotice("Board IP", ip.c_str(), now);
    return;
  }



  if (key == 'C') {
    confirmClose = false;
    clearPin();
    return;
  }
  if (!haveRoomState || submitAfterSync) return;
  if (key == '*' && hasSession() && !confirmClose) {
    if (!send(Action::Stats)) showNotice("Stats unavailable", "Check Wi-Fi", now);
    return;
  }
  if (hasSession() && !confirmClose) {
    if (key == '#') confirmClose = true;
    else if (key >= '0' && key <= '9') showNotice("Session active", "Press # to close", now);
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
    } else if (busy) {
      submitAfterSync = true;
    } else submitPin(now);
  }
}

void handleCard(uint32_t now) {
  if (confirmClose || !hasSession()) {
    pendingUid[0] = '\0';
    return;
  }

  const bool scanningAllowed = !busy || pendingAction == Action::Sync || pendingAction == Action::Stats;
  if (scanningAllowed && !pendingUid[0] && elapsed(now, lastCardRead, 25)) {
    lastCardRead = now;
    char uid[UidSize];
    if (readUid(uid) && (strcmp(uid, lastUid) != 0 || elapsed(now, lastTap, DuplicateTapMs))) {
      strlcpy(pendingUid, uid, sizeof(pendingUid));
      lastInteraction = now;
      showNotice("Card detected", busy ? "Waiting for sync" : "Checking...", now);
    }
  }

  if (busy || !pendingUid[0]) return;
  if (!haveRoomState || !send(Action::CheckIn, pendingUid)) {
    showNotice("Tap not sent", "Tap again later", now);
    signal(false, now);
  } else {
    strlcpy(lastUid, pendingUid, sizeof(lastUid));
    lastTap = now;
  }
  pendingUid[0] = '\0';
}


void render(uint32_t now) {
#if defined(ATTENDANCE_DIAGRAM_WIRING)
  digitalWrite(YellowLed, !hasSession() && !signaling ? HIGH : LOW);
#endif
  if (noticeVisible && elapsed(now, noticeStarted, NoticeMs)) noticeVisible = false;
  if (!hardwareReady) {
    draw("Startup failed", "Restart terminal");
  } else if (!configured) {
    draw("Setup required", "See wiring guide");
  } else if (noticeVisible) {
    draw(noticeTop, noticeBottom);
  } else if (WiFi.status() != WL_CONNECTED) {
    draw("Wi-Fi offline", "Reconnecting...");
  } else if (!clockReady()) {
    draw("Setting clock", "Local LAN clock");
  } else if (submitAfterSync || (busy && pendingAction != Action::Sync) || !haveRoomState) {
    draw(!haveRoomState ? "Room not synced" : "Contacting API", "Please wait");
  } else if (elapsed(now, lastInteraction, StandbyMs)) {
    draw(hasSession() ? "Session standby" : "Terminal idle",
         hasSession() ? "Tap card to wake" : "Enter PIN + #");
  } else if (confirmClose || pinLength) {
    char mask[sizeof(pin)] = {};
    memset(mask, '*', pinLength);
    draw(confirmClose ? "Close PIN + #" : "Start PIN + #", mask);
  } else if (hasSession()) {
    draw(course[0] ? course : "Session active", "Tap card #Close");
  } else {
    draw("System ready", "Enter PIN + #");
  }
}
}  // namespace

void setup() {
  if (SerialDiagnostics) Serial.begin(115200);
  for (uint8_t output : {GreenLed, RedLed, Buzzer}) {
    pinMode(output, OUTPUT);
    digitalWrite(output, LOW);
  }
#if defined(ATTENDANCE_DIAGRAM_WIRING)
  pinMode(YellowLed, OUTPUT);
#endif

  Wire.begin(21, 22);
  lcd.init();
  lcd.backlight();
  configured = configValid();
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
  SPI.begin(RfidClock, RfidMiso, RfidMosi, RfidSelect);
  reader.PCD_Init();

  requestQueue = xQueueCreate(1, sizeof(Request));
  replyQueue = xQueueCreate(1, sizeof(Reply));
  hardwareReady = requestQueue && replyQueue
    && xTaskCreate(networkTask, "attendance-http", 16384, nullptr, 1, nullptr) == pdPASS;
  if (hardwareReady) {
    WiFi.persistent(false);
    WiFi.mode(WIFI_STA);
    WiFi.setAutoReconnect(true);
    WiFi.begin(WifiSsid, WifiPassword[0] ? WifiPassword : nullptr);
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

  serviceSignal(now);
  serviceConnection(now);
  receiveReply(now);
  if ((pinLength || confirmClose) && elapsed(now, lastInteraction, PinTimeoutMs)) {
    confirmClose = false;
    clearPin();
  }
  handleKey(readKey(now), now);
  handleCard(now);
  if (!busy && (syncSoon || elapsed(now, lastSync, SyncMs))) {
    send(Action::Sync);
  }
  render(now);
  vTaskDelay(1);
}