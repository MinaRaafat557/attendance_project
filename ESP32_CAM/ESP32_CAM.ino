
#include "esp_camera.h"
#include <WiFi.h>
#include <WebServer.h>

// =====================================
// WiFi Settings
// =====================================

const char* ssid = "";
const char* password = "";

// =====================================
// Camera Settings
// =====================================

#define CAMERA_CLOCK 20000000

#define WIDTH 160
#define HEIGHT 120

// 0 = Maximum speed
// 5 = Maximum 5 FPS
// 8 = Maximum 8 FPS

#define TARGET_FPS 8

#define LAG_THRESHOLD 250

constexpr size_t RAW_SIZE =
    WIDTH * HEIGHT * 2;

constexpr size_t BMP_SIZE =
    WIDTH * HEIGHT * 3;

constexpr size_t BMP_HEADER_SIZE = 54;

WebServer server(80);

bool cameraReady = false;

uint8_t bmpHeader[BMP_HEADER_SIZE];

uint8_t chunkBuffer[WIDTH * 3 * 8];

// =====================================
// SCCB Camera Registers
// =====================================

extern "C" {

  int SCCB_Write(
    uint8_t addr,
    uint8_t reg,
    uint8_t value
  );

  uint8_t SCCB_Read(
    uint8_t addr,
    uint8_t reg
  );
}

// =====================================
// BMP Helper Functions
// =====================================

void write16(uint8_t* p, uint16_t v) {
  p[0] = v & 255;
  p[1] = (v >> 8) & 255;
}

void write32(uint8_t* p, uint32_t v) {
  p[0] = v & 255;
  p[1] = (v >> 8) & 255;
  p[2] = (v >> 16) & 255;
  p[3] = (v >> 24) & 255;
}

uint8_t clipColor(int v) {
  if (v < 0) return 0;
  if (v > 255) return 255;
  return (uint8_t)v;
}

// =====================================
// Create BMP Header
// =====================================

void createBMPHeader() {

  memset(bmpHeader, 0, sizeof(bmpHeader));

  bmpHeader[0] = 'B';
  bmpHeader[1] = 'M';

  write32(
    bmpHeader + 2,
    BMP_HEADER_SIZE + BMP_SIZE
  );

  write32(bmpHeader + 10, BMP_HEADER_SIZE);
  write32(bmpHeader + 14, 40);
  write32(bmpHeader + 18, WIDTH);

  write32(
    bmpHeader + 22,
    (uint32_t)(-(int32_t)HEIGHT)
  );

  write16(bmpHeader + 26, 1);
  write16(bmpHeader + 28, 24);

  write32(bmpHeader + 34, BMP_SIZE);
}

// =====================================
// Validate Frame
// =====================================

bool validFrame(camera_fb_t* fb) {

  return fb != nullptr &&
         fb->len == RAW_SIZE &&
         fb->width == WIDTH &&
         fb->height == HEIGHT &&
         fb->format == PIXFORMAT_YUV422;
}

// =====================================
// Send Complete Data
// =====================================

bool sendAll(
  WiFiClient& client,
  const uint8_t* data,
  size_t length
) {

  size_t sent = 0;

  while (
    sent < length &&
    client.connected()
  ) {

    size_t written = client.write(
      data + sent,
      length - sent
    );

    if (written == 0) {
      return false;
    }

    sent += written;

    yield();
  }

  return sent == length;
}

// =====================================
// Continuous RAW Streaming V10
// =====================================

void streamRaw() {

  WiFiClient client = server.client();

  client.setNoDelay(true);

  Serial.println("STREAM CLIENT CONNECTED");

  const char* header =

    "HTTP/1.1 200 OK\r\n"
    "Content-Type: application/octet-stream\r\n"
    "Cache-Control: no-store\r\n"
    "Connection: close\r\n"
    "X-Content-Type-Options: nosniff\r\n"
    "\r\n";

  if (!sendAll(
        client,
        (const uint8_t*)header,
        strlen(header)
      )) {

    client.stop();
    return;
  }

  unsigned long statsStart = millis();

  unsigned long totalCapture = 0;
  unsigned long totalSend = 0;

  unsigned int frameCount = 0;
  unsigned int droppedFrames = 0;
  unsigned int consecutiveErrors = 0;

  // Continuous streaming
  // No forced 15-second disconnection

  while (
    client.connected() &&
    WiFi.status() == WL_CONNECTED
  ) {

    unsigned long frameStart = millis();

    // =================================
    // Capture Image
    // =================================

    camera_fb_t* fb =
      esp_camera_fb_get();

    unsigned long captureTime =
      millis() - frameStart;

    // =================================
    // Handle Invalid Frames
    // =================================

    if (!validFrame(fb)) {

      if (fb) {

        Serial.printf(
          "INVALID SIZE: %u bytes\n",
          (unsigned)fb->len
        );

        esp_camera_fb_return(fb);
      }

      droppedFrames++;
      consecutiveErrors++;

      Serial.printf(
        "FRAME DROPPED | Capture: %lu ms | Errors: %u | RSSI: %d dBm\n",
        captureTime,
        consecutiveErrors,
        WiFi.RSSI()
      );

      if (consecutiveErrors >= 3) {

        Serial.println(
          "Too many capture errors"
        );

        break;
      }

      delay(10);
      continue;
    }

    consecutiveErrors = 0;

    // =================================
    // Send RAW Image
    // =================================

    unsigned long sendStart = millis();

    bool sent = sendAll(
      client,
      fb->buf,
      fb->len
    );

    unsigned long sendTime =
      millis() - sendStart;

    esp_camera_fb_return(fb);

    // =================================
    // LAG DIAGNOSTIC TEST
    // Correct location
    // =================================

    unsigned long frameTotal =
      millis() - frameStart;

    if (frameTotal > LAG_THRESHOLD) {

      Serial.printf(

        "LAG | Capture: %lu ms"
        " | Send: %lu ms"
        " | Total: %lu ms"
        " | RSSI: %d dBm"
        " | RAM: %u\n",

        captureTime,
        sendTime,
        frameTotal,
        WiFi.RSSI(),
        (unsigned)ESP.getFreeHeap()
      );
    }

    // =================================
    // Check Send Result
    // =================================

    if (!sent) {

      Serial.println("STREAM SEND FAILED");

      break;
    }

    frameCount++;

    totalCapture += captureTime;
    totalSend += sendTime;

    // =================================
    // Performance Statistics
    // Every 3 seconds
    // =================================

    unsigned long elapsed =
      millis() - statsStart;

    if (elapsed >= 3000 &&
        frameCount > 0) {

      float fps =
        frameCount * 1000.0 / elapsed;

      Serial.printf(

        "STREAM OK | FPS: %.2f"
        " | Capture: %lu ms"
        " | Send: %lu ms"
        " | Dropped: %u"
        " | RSSI: %d dBm"
        " | RAM: %u\n",

        fps,
        totalCapture / frameCount,
        totalSend / frameCount,
        droppedFrames,
        WiFi.RSSI(),
        (unsigned)ESP.getFreeHeap()
      );

      frameCount = 0;

      totalCapture = 0;
      totalSend = 0;

      droppedFrames = 0;

      statsStart = millis();
    }

    // =================================
    // FPS Limiter
    // =================================

#if TARGET_FPS > 0

    unsigned long frameInterval =
      1000UL / TARGET_FPS;

    unsigned long frameTime =
      millis() - frameStart;

    if (frameTime < frameInterval) {

      delay(frameInterval - frameTime);
    }

#endif

    delay(1);
  }

  client.stop();

  Serial.println("STREAM CLIENT CLOSED");
}

// =====================================
// Single RAW Image
// =====================================

void captureRaw() {

  camera_fb_t* fb =
    esp_camera_fb_get();

  if (!validFrame(fb)) {

    if (fb) {
      esp_camera_fb_return(fb);
    }

    server.send(
      500,
      "text/plain",
      "Capture failed"
    );

    return;
  }

  WiFiClient client = server.client();

  client.setNoDelay(true);

  server.sendHeader(
    "Cache-Control",
    "no-store"
  );

  server.setContentLength(fb->len);

  server.send(
    200,
    "application/octet-stream",
    ""
  );

  bool sent = sendAll(
    client,
    fb->buf,
    fb->len
  );

  esp_camera_fb_return(fb);

  if (!sent) {
    client.stop();
  }
}

// =====================================
// BMP Capture for Python / OpenCV
// =====================================

void captureBMP() {

  camera_fb_t* fb =
    esp_camera_fb_get();

  if (!validFrame(fb)) {

    if (fb) {
      esp_camera_fb_return(fb);
    }

    server.send(
      500,
      "text/plain",
      "Capture failed"
    );

    return;
  }

  WiFiClient client = server.client();

  client.setNoDelay(true);

  server.sendHeader(
    "Cache-Control",
    "no-store"
  );

  server.setContentLength(
    BMP_HEADER_SIZE + BMP_SIZE
  );

  server.send(
    200,
    "image/bmp",
    ""
  );

  bool ok = sendAll(
    client,
    bmpHeader,
    BMP_HEADER_SIZE
  );

  int position = 0;

  for (int y = 0; y < HEIGHT && ok; y++) {

    for (int x = 0; x < WIDTH; x++) {

      int pixel = y * WIDTH + x;

      int pair = (pixel / 2) * 4;

      int Y = fb->buf[
        pair + ((pixel % 2) ? 2 : 0)
      ];

      int U = fb->buf[pair + 1] - 128;
      int V = fb->buf[pair + 3] - 128;

      int R = Y + ((359 * V) >> 8);

      int G = Y -
        ((88 * U + 183 * V) >> 8);

      int B = Y + ((454 * U) >> 8);

      chunkBuffer[position++] = clipColor(B);
      chunkBuffer[position++] = clipColor(G);
      chunkBuffer[position++] = clipColor(R);

      if (position == sizeof(chunkBuffer)) {

        ok = sendAll(
          client,
          chunkBuffer,
          position
        );

        position = 0;

        if (!ok) break;
      }
    }
  }

  if (ok && position > 0) {

    ok = sendAll(
      client,
      chunkBuffer,
      position
    );
  }

  esp_camera_fb_return(fb);

  if (!ok) {
    client.stop();
  }
}

// =====================================
// Camera Website V10
// =====================================

void handleRoot() {

  server.sendHeader(
    "Cache-Control",
    "no-store"
  );

  server.send(200, "text/html", R"HTML(

<!DOCTYPE html>
<html>

<head>

<meta name="viewport"
content="width=device-width, initial-scale=1">

<title>OV7670 Stable Camera V10</title>

<style>

* {
  box-sizing: border-box;
}

body {
  background: #0f172a;
  color: white;
  font-family: Arial, sans-serif;
  text-align: center;
  margin: 0;
  padding: 16px;
}

h1 {
  color: #38bdf8;
  font-size: 28px;
}

h2 {
  color: #cbd5e1;
  font-size: 20px;
}

.camera-box {
  background: #111827;
  padding: 15px;
  border-radius: 16px;
  max-width: 680px;
  margin: auto;
}

canvas {
  max-width: 100%;
  height: auto;
  border: 3px solid #38bdf8;
  border-radius: 12px;
  background: black;
}

.stats {
  display: flex;
  justify-content: center;
  gap: 12px;
  flex-wrap: wrap;
  margin: 15px 0;
}

.stat {
  background: #1e293b;
  padding: 14px;
  border-radius: 12px;
  min-width: 115px;
}

.value {
  color: #4ade80;
  font-size: 28px;
  font-weight: bold;
}

.label {
  color: #94a3b8;
  font-size: 13px;
  margin-top: 5px;
}

#status {
  color: #facc15;
  font-size: 19px;
}

button {
  background: #0284c7;
  color: white;
  padding: 13px 22px;
  border: none;
  border-radius: 9px;
  font-size: 16px;
  margin: 5px;
  cursor: pointer;
}

.stop {
  background: #dc2626;
}

.info {
  color: #94a3b8;
  line-height: 1.8;
  margin-top: 20px;
}

</style>

</head>

<body>

<h1>Smart Attendance System</h1>

<h2>ESP32 + OV7670</h2>

<div class="camera-box">

<p id="status">Starting Camera...</p>

<canvas id="camera"
width="360"
height="480">
</canvas>

<div class="stats">

  <div class="stat">

    <div id="fps" class="value">0.0</div>

    <div class="label">Average FPS</div>

  </div>

  <div class="stat">

    <div id="interval" class="value">0</div>

    <div class="label">Frame Interval ms</div>

  </div>

  <div class="stat">

    <div id="count" class="value">0</div>

    <div class="label">Total Frames</div>

  </div>

  <div class="stat">

    <div id="reconnects" class="value">0</div>

    <div class="label">Reconnects</div>

  </div>

  <div class="stat">

    <div id="lag" class="value">0</div>

    <div class="label">Delayed Frames</div>

  </div>

</div>

<div>

<button onclick="startCamera()">
  Start Camera
</button>

<button class="stop"
onclick="stopCamera()">
  Stop Camera
</button>

</div>

<div>

<button onclick="rotateCamera()">
  Rotate 90
</button>

<button onclick="mirrorCamera()">
  Mirror
</button>

</div>

<div class="info">

Resolution: 160 x 120

<br>

Mode: YUV422 RAW Color

<br>

Continuous Streaming V10

<br>

Performance Diagnostics Enabled

</div>

</div>

<script>

// =================================
// Camera Variables
// =================================

const W = 160;
const H = 120;

const FRAME_SIZE = W * H * 2;

const canvas =
  document.getElementById("camera");

const ctx = canvas.getContext("2d");

const sourceCanvas =
  document.createElement("canvas");

sourceCanvas.width = W;
sourceCanvas.height = H;

const sourceCtx =
  sourceCanvas.getContext("2d");

const image =
  sourceCtx.createImageData(W, H);

const pixels = image.data;

const frameBuffer =
  new Uint8Array(FRAME_SIZE);

const fpsText =
  document.getElementById("fps");

const intervalText =
  document.getElementById("interval");

const countText =
  document.getElementById("count");

const reconnectText =
  document.getElementById("reconnects");

const lagText =
  document.getElementById("lag");

const statusText =
  document.getElementById("status");

let running = false;
let busy = false;

let timer = null;
let statsTimer = null;

let streamController = null;

let rotation = 90;
let mirrored = false;

let frames = 0;
let totalFrames = 0;
let reconnectCount = 0;
let lagCount = 0;

let lastStats = performance.now();
let lastFrameTime = 0;
let averageInterval = 0;

// =================================
// Convert YUV422 to RGB
// =================================

function convertYUV(data) {

  let p = 0;

  for (let i = 0;
       i < FRAME_SIZE;
       i += 4) {

    const y1 = data[i];

    const u = data[i + 1] - 128;

    const y2 = data[i + 2];

    const v = data[i + 3] - 128;

    const r = 1.402 * v;

    const g =
      -0.344136 * u -
      0.714136 * v;

    const b = 1.772 * u;

    pixels[p++] = y1 + r;
    pixels[p++] = y1 + g;
    pixels[p++] = y1 + b;
    pixels[p++] = 255;

    pixels[p++] = y2 + r;
    pixels[p++] = y2 + g;
    pixels[p++] = y2 + b;
    pixels[p++] = 255;
  }

  sourceCtx.putImageData(
    image,
    0,
    0
  );

  drawCamera();
}

// =================================
// Draw, Rotate and Mirror
// =================================

function drawCamera() {

  const vertical =
    rotation === 90 ||
    rotation === 270;

  const scale = 3;

  const newWidth =
    (vertical ? H : W) * scale;

  const newHeight =
    (vertical ? W : H) * scale;

  if (
    canvas.width !== newWidth ||
    canvas.height !== newHeight
  ) {

    canvas.width = newWidth;
    canvas.height = newHeight;
  }

  ctx.save();

  ctx.clearRect(
    0,
    0,
    canvas.width,
    canvas.height
  );

  ctx.translate(
    canvas.width / 2,
    canvas.height / 2
  );

  if (mirrored) {
    ctx.scale(-1, 1);
  }

  ctx.rotate(
    rotation * Math.PI / 180
  );

  ctx.drawImage(
    sourceCanvas,
    -W * scale / 2,
    -H * scale / 2,
    W * scale,
    H * scale
  );

  ctx.restore();
}

// =================================
// Update Statistics
// =================================

function updateStatistics() {

  const now = performance.now();

  frames++;
  totalFrames++;

  countText.innerText = totalFrames;

  if (lastFrameTime > 0) {

    const interval =
      now - lastFrameTime;

    // Detect delayed displayed frames

    if (interval > 250) {

      lagCount++;

      lagText.innerText = lagCount;

      console.log(
        "Browser frame delay:",
        interval.toFixed(0),
        "ms"
      );
    }

    if (averageInterval === 0) {

      averageInterval = interval;

    } else {

      averageInterval =
        averageInterval * 0.85 +
        interval * 0.15;
    }

    intervalText.innerText =
      averageInterval.toFixed(0);
  }

  lastFrameTime = now;
}

// =================================
// Average FPS
// =================================

function updateFPS() {

  const now = performance.now();

  const elapsed = now - lastStats;

  if (elapsed > 0) {

    const fps =
      frames * 1000 / elapsed;

    fpsText.innerText =
      fps.toFixed(1);
  }

  frames = 0;
  lastStats = now;
}

// =================================
// Continuous Camera Stream
// =================================

async function updateCamera() {

  if (!running || busy) return;

  busy = true;

  const controller =
    new AbortController();

  streamController = controller;

  let position = 0;

  let reader = null;
  let watchdog = null;

  let reconnectDelay = 250;

  function resetWatchdog() {

    clearTimeout(watchdog);

    watchdog = setTimeout(

      () => controller.abort(),

      10000
    );
  }

  try {

    resetWatchdog();

    const response = await fetch(

      "/stream?t=" + Date.now(),

      {
        cache: "no-store",
        signal: controller.signal
      }
    );

    if (!response.ok ||
        !response.body) {

      throw new Error("Stream failed");
    }

    reader = response.body.getReader();

    while (
      running &&
      !controller.signal.aborted
    ) {

      resetWatchdog();

      const {value, done} =
        await reader.read();

      if (done) break;

      resetWatchdog();

      let offset = 0;

      while (
        offset < value.length &&
        running &&
        !controller.signal.aborted
      ) {

        const count = Math.min(
          FRAME_SIZE - position,
          value.length - offset
        );

        frameBuffer.set(

          value.subarray(
            offset,
            offset + count
          ),

          position
        );

        position += count;
        offset += count;

        if (position === FRAME_SIZE) {

          convertYUV(frameBuffer);

          updateStatistics();

          position = 0;

          statusText.innerText =
            "Camera Online";

          statusText.style.color =
            "#4ade80";
        }
      }
    }

  } catch (error) {

    if (running) {

      statusText.innerText =
        "Connection interrupted";

      statusText.style.color =
        "#facc15";

      reconnectDelay = 500;
    }

  } finally {

    clearTimeout(watchdog);

    if (reader) {

      try {

        await reader.cancel();

      } catch (error) {
      }

      reader.releaseLock();
    }

    if (streamController === controller) {

      streamController = null;
    }

    busy = false;

    if (running) {

      reconnectCount++;

      reconnectText.innerText =
        reconnectCount;

      statusText.innerText =
        "Reconnecting Camera...";

      statusText.style.color =
        "#facc15";

      timer = setTimeout(
        updateCamera,
        reconnectDelay
      );
    }
  }
}

// =================================
// Start Camera
// =================================

function startCamera() {

  if (running) return;

  running = true;

  frames = 0;
  totalFrames = 0;
  reconnectCount = 0;
  lagCount = 0;

  lastStats = performance.now();

  lastFrameTime = 0;

  averageInterval = 0;

  clearTimeout(timer);
  clearInterval(statsTimer);

  fpsText.innerText = "0.0";
  countText.innerText = "0";
  reconnectText.innerText = "0";
  intervalText.innerText = "0";
  lagText.innerText = "0";

  statusText.innerText =
    "Connecting Camera...";

  statusText.style.color =
    "#facc15";

  statsTimer = setInterval(
    updateFPS,
    3000
  );

  updateCamera();
}

// =================================
// Stop Camera
// =================================

function stopCamera() {

  running = false;

  clearTimeout(timer);

  clearInterval(statsTimer);

  if (streamController) {

    streamController.abort();
  }

  statusText.innerText =
    "Camera Stopped";

  statusText.style.color =
    "#facc15";

  fpsText.innerText = "0.0";
  intervalText.innerText = "0";
}

// =================================
// Rotate Camera
// =================================

function rotateCamera() {

  rotation = (rotation + 90) % 360;

  drawCamera();
}

// =================================
// Mirror Camera
// =================================

function mirrorCamera() {

  mirrored = !mirrored;

  drawCamera();
}

window.addEventListener(
  "pagehide",
  stopCamera
);

startCamera();

</script>

</body>

</html>

)HTML");
}

// =====================================
// Initialize OV7670 Camera
// =====================================

bool initCamera() {

  camera_config_t config = {};

  config.ledc_channel =
    LEDC_CHANNEL_0;

  config.ledc_timer =
    LEDC_TIMER_0;

  // Camera Data Pins

  config.pin_d0 = 34;
  config.pin_d1 = 35;
  config.pin_d2 = 32;
  config.pin_d3 = 33;
  config.pin_d4 = 36;
  config.pin_d5 = 39;
  config.pin_d6 = 26;
  config.pin_d7 = 27;

  // Camera Control Pins

  config.pin_xclk = 18;
  config.pin_pclk = 19;
  config.pin_vsync = 25;
  config.pin_href = 23;

  // SCCB Pins

  config.pin_sccb_sda = 21;
  config.pin_sccb_scl = 22;

  config.pin_pwdn = -1;
  config.pin_reset = -1;

  // Camera Settings

  config.xclk_freq_hz =
    CAMERA_CLOCK;

  config.pixel_format =
    PIXFORMAT_YUV422;

  config.frame_size =
    FRAMESIZE_QQVGA;

  config.jpeg_quality = 12;

  config.fb_count = 1;

  config.fb_location =
    CAMERA_FB_IN_DRAM;

  config.grab_mode =
    CAMERA_GRAB_WHEN_EMPTY;

  Serial.println(
    "Initializing OV7670..."
  );

  esp_err_t err =
    esp_camera_init(&config);

  if (err != ESP_OK) {

    Serial.printf(
      "Camera init failed: 0x%x\n",
      err
    );

    return false;
  }

  sensor_t* s =
    esp_camera_sensor_get();

  if (!s || s->id.PID != 0x76) {

    Serial.println("OV7670 not found");

    return false;
  }

  Serial.printf(
    "Sensor PID: 0x%X\n",
    s->id.PID
  );

  uint8_t addr = s->slv_addr;

  // =================================
  // FB-SIZE ERROR FIX
  // =================================

  int r1 = SCCB_Write(
    addr, 0x19, 0x03
  );

  int r2 = SCCB_Write(
    addr, 0x1A, 0x7B
  );

  int r3 = SCCB_Write(
    addr, 0x03, 0x0A
  );

  if (
    r1 != 0 ||
    r2 != 0 ||
    r3 != 0
  ) {

    Serial.println(
      "Register write failed"
    );

    return false;
  }

  delay(500);

  Serial.println("Camera Registers:");

  Serial.printf(
    "VSTRT: 0x%02X\n",
    SCCB_Read(addr, 0x19)
  );

  Serial.printf(
    "VSTOP: 0x%02X\n",
    SCCB_Read(addr, 0x1A)
  );

  Serial.printf(
    "VREF: 0x%02X\n",
    SCCB_Read(addr, 0x03)
  );

  Serial.println("CAMERA READY");

  return true;
}

// =====================================
// Connect WiFi
// =====================================

bool connectWiFi() {

  WiFi.mode(WIFI_STA);

  WiFi.setSleep(false);

  WiFi.setAutoReconnect(true);

  WiFi.begin(ssid, password);

  Serial.println(
    "Connecting to WiFi..."
  );

  unsigned long start = millis();

  while (
    WiFi.status() != WL_CONNECTED
  ) {

    delay(500);

    Serial.print(".");

    if (millis() - start > 30000) {

      Serial.println(
        "\nWiFi connection failed"
      );

      return false;
    }
  }

  Serial.println();

  Serial.println("WiFi Connected");

  Serial.print("Camera IP: ");

  Serial.println(WiFi.localIP());

  Serial.printf(
    "WiFi Signal: %d dBm\n",
    WiFi.RSSI()
  );

  return true;
}

// =====================================
// Setup
// =====================================

void setup() {

  Serial.begin(115200);

  delay(1500);

  Serial.println();

  Serial.println(
    "=========================="
  );

  Serial.println(
    "OV7670 STABLE CAMERA V10"
  );

  Serial.println(
    "LAG DIAGNOSTICS ENABLED"
  );

  Serial.println(
    "=========================="
  );

  WiFi.mode(WIFI_OFF);

  createBMPHeader();

  cameraReady = initCamera();

  if (!cameraReady) {

    Serial.println(
      "Camera initialization failed"
    );

    return;
  }

  // =================================
  // Test Camera Before WiFi
  // =================================

  Serial.println(
    "Testing offline camera..."
  );

  unsigned long testStart = millis();

  camera_fb_t* test =
    esp_camera_fb_get();

  if (!validFrame(test)) {

    if (test) {

      esp_camera_fb_return(test);
    }

    Serial.println(
      "OFFLINE CAPTURE FAILED"
    );

    cameraReady = false;

    return;
  }

  Serial.printf(

    "OFFLINE FRAME: %u bytes"
    " | Capture: %lu ms\n",

    (unsigned)test->len,

    millis() - testStart
  );

  esp_camera_fb_return(test);

  // =================================
  // Connect Network
  // =================================

  if (!connectWiFi()) {

    cameraReady = false;

    return;
  }

  // =================================
  // HTTP Routes
  // =================================

  server.on(
    "/",
    HTTP_GET,
    handleRoot
  );

  server.on(
    "/stream",
    HTTP_GET,
    streamRaw
  );

  server.on(
    "/raw",
    HTTP_GET,
    captureRaw
  );

  server.on(
    "/capture",
    HTTP_GET,
    captureBMP
  );

  server.begin();

  Serial.println("SERVER READY");

  Serial.print("Website: http://");

  Serial.println(WiFi.localIP());

  Serial.print("Stream: http://");

  Serial.print(WiFi.localIP());

  Serial.println("/stream");

  Serial.printf(
    "Free RAM: %u bytes\n",
    (unsigned)ESP.getFreeHeap()
  );

  Serial.printf(
    "Target FPS: %d\n",
    TARGET_FPS
  );

  Serial.printf(
    "LAG Threshold: %d ms\n",
    LAG_THRESHOLD
  );
}

// =====================================
// Main Loop
// =====================================

void loop() {

  if (cameraReady) {

    server.handleClient();
  }

  delay(1);
}