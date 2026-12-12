import argparse
import os
from urllib.request import Request, build_opener, ProxyHandler
from camera_source import camera_settings
from session_api import NoRedirect
from urllib.error import URLError
from urllib.parse import urlsplit, urlunsplit
from http.client import HTTPException
from threading import Condition, Event, Thread
import re
import sys
import time
from contextlib import ExitStack, contextmanager
from getpass import getpass

from models import MODELS, SFACE, YUNET, get_model
from recognition_labels import RecognitionLabels, display_details
from session_api import CameraApiError, CameraSession
from templates import load_templates, save_templates


WINDOW = "Smart Attendance - Camera Preview"
PREVIEW_WIDTH = 900
PREVIEW_HEIGHT = 740
PREVIEW_HEADER = 42
PREVIEW_MARGIN = 8
PREVIEW_DENOISE = os.environ.get("ATTENDANCE_PREVIEW_DENOISE", "0") == "1"
PREVIEW_FLIP_HORIZONTAL = True  # Display only; recognition uses the original frame.
SAMPLES = 5
CONFIRM_FRAMES = 5
MIN_FACE_SIZE = 0  # Native pixels, not enlarged preview.
CAMERA_TRANSPORT = "bmp"  # Clean default: buffered BMP snapshots. Optional: stream.
MIN_SIMILARITY = 0.50
MIN_MARGIN = 0.08


class Vision:
    def __init__(self, recognize=True):
        import cv2
        import numpy as np

        self.cv = cv2
        self.np = np
        self.detector = cv2.FaceDetectorYN.create(get_model(YUNET), "", (320, 320), 0.85)
        self.recognizer = cv2.FaceRecognizerSF.create(get_model(SFACE), "") if recognize else None

    def faces(self, frame):
        height, width = frame.shape[:2]
        # Upsample only detector input; all coordinates map back to native pixels.
        factor = 2 if max(width, height) <= 160 else 1
        source = self.cv.resize(frame, (width * factor, height * factor),
                                interpolation=self.cv.INTER_CUBIC) if factor > 1 else frame
        self.detector.setInputSize((width * factor, height * factor))
        _, faces = self.detector.detect(source)
        if faces is None:
            return []
        faces = faces.copy()
        faces[:, :14] /= factor  # box and five landmarks; leave confidence untouched
        return faces

    def embedding(self, frame, face):
        aligned = self.recognizer.alignCrop(frame, face)
        feature = self.recognizer.feature(aligned).flatten()
        norm = self.np.linalg.norm(feature)
        if not self.np.isfinite(norm) or not norm:
            raise RuntimeError("The model returned an invalid face template.")
        return feature / norm


class Matcher:
    def __init__(self, np, templates):
        self.students = list(templates)
        self.samples = [np.asarray(templates[student], dtype=np.float32) for student in self.students]

    def identify(self, feature):
        scores = sorted(((float((samples @ feature).max()), student)
                         for student, samples in zip(self.students, self.samples)), reverse=True)
        if not scores or scores[0][0] < MIN_SIMILARITY:
            return None
        if len(scores) > 1 and scores[0][0] - scores[1][0] < MIN_MARGIN:
            return None
        return scores[0][1]


def same_face_location(previous, current):
    old_x, old_y, old_width, old_height = previous
    x, y, width, height = current
    return (abs((x + width / 2) - (old_x + old_width / 2)) < min(width, old_width) / 2
            and abs((y + height / 2) - (old_y + old_height / 2)) < min(height, old_height) / 2)


def confirm_matches(previous, candidates):
    current = {}
    duplicates = set()
    for student, box in candidates:
        if student in current:
            duplicates.add(student)
        old_box, old_frames = previous.get(student, (box, 0))
        frames = old_frames + 1 if same_face_location(old_box, box) else 1
        current[student] = (box, frames)
    for student in duplicates:
        del current[student]
    return current


class ESP32Camera:
    """Read V10's single-frame 24-bit BMP endpoint on the local network."""
    def __init__(self, cv, url, rotation=270, attempts=3):
        import numpy as np
        self.cv = cv
        self.np = np
        self.url = url
        self.rotation = rotation
        self.attempts = attempts
        self.opener = build_opener(ProxyHandler({}), NoRedirect())

    def read(self):
        last_error = None
        for attempt in range(self.attempts):
            try:
                request = Request(self.url, headers={"Cache-Control": "no-cache"})
                with self.opener.open(request, timeout=5) as response:
                    # V10: 54-byte BMP header + 160*120*3 bytes.
                    data = response.read(57655)
                if len(data) != 57654 or data[:2] != b"BM":
                    raise ValueError("Expected a 160x120 BMP from ESP32 V10 /capture")
                frame = self.cv.imdecode(self.np.frombuffer(data, dtype=self.np.uint8), self.cv.IMREAD_COLOR)
                if frame is None or frame.shape != (120, 160, 3):
                    raise ValueError("Invalid BMP frame dimensions")
                if self.rotation == 90:
                    frame = self.cv.rotate(frame, self.cv.ROTATE_90_CLOCKWISE)
                elif self.rotation == 180:
                    frame = self.cv.rotate(frame, self.cv.ROTATE_180)
                elif self.rotation == 270:
                    frame = self.cv.rotate(frame, self.cv.ROTATE_90_COUNTERCLOCKWISE)
                return True, frame
            except (OSError, URLError, ValueError, HTTPException, self.cv.error) as exc:
                last_error = exc
                if attempt + 1 < self.attempts:
                    time.sleep(0.2)
        raise RuntimeError(f"ESP32 camera unavailable at {self.url}: {last_error}. Stop the browser stream and check the camera IP.")

    def release(self):
        self.opener.close()



class ESP32BufferedCamera:
    """Fetch the original BMP format in one worker; publish only the latest frame.

    Network acquisition overlaps face detection. No simultaneous HTTP requests,
    no RAW frame boundary assumptions, no reuse of a frame for confirmation.
    """
    def __init__(self, cv, url, rotation=270):
        self.url = url
        self.stop = Event()
        self.condition = Condition()
        self.latest = None
        self.sequence = self.consumed = 0
        self.last_error = "Waiting for first BMP"
        self.worker = Thread(target=self._receive, args=(cv, url, rotation), daemon=True)
        self.worker.start()

    def _receive(self, cv, url, rotation):
        capture = ESP32Camera(cv, url, rotation, attempts=1)
        try:
            while not self.stop.is_set():
                try:
                    ok, frame = capture.read()
                    if not ok or frame is None:
                        raise RuntimeError("No BMP frame")
                    with self.condition:
                        if self.stop.is_set():
                            break
                        self.latest = (time.monotonic(), frame)
                        self.sequence += 1
                        self.condition.notify_all()
                    # Let the single-client ESP32 HTTP server finish its request.
                    self.stop.wait(0.015)
                except (RuntimeError, OSError, ValueError, HTTPException, cv.error) as exc:
                    with self.condition:
                        self.latest = None
                        self.last_error = str(exc)
                        self.condition.notify_all()
                    self.stop.wait(0.25)
        finally:
            capture.release()

    def read(self):
        deadline = time.monotonic() + 10
        with self.condition:
            while not self.stop.is_set():
                if self.latest is not None and self.sequence != self.consumed:
                    received, frame = self.latest
                    self.consumed = self.sequence
                    if time.monotonic() - received <= 0.75:
                        return True, frame
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise RuntimeError(f"ESP32 BMP unavailable at {self.url}: {self.last_error}. Close all other camera viewers.")
                self.condition.wait(remaining)
        return False, None

    def release(self):
        self.stop.set()
        with self.condition:
            self.condition.notify_all()
        self.worker.join(timeout=6)


def decode_v10_raw(cv, np, data, rotation):
    """Match V10's full-range YUYV-to-BGR BMP conversion exactly."""
    if len(data) != 38400:
        raise ValueError("Expected a complete 38400-byte V10 RAW frame")
    pairs = np.frombuffer(data, dtype=np.uint8).reshape(120, 80, 4).astype(np.int32)
    y = pairs[:, :, (0, 2)]
    u = pairs[:, :, 1:2] - 128
    v = pairs[:, :, 3:4] - 128
    b = y + ((454 * u) >> 8)
    g = y - ((88 * u + 183 * v) >> 8)
    r = y + ((359 * v) >> 8)
    frame = np.stack((b, g, r), axis=-1).clip(0, 255).astype(np.uint8).reshape(120, 160, 3)
    rotations = {90: cv.ROTATE_90_CLOCKWISE, 180: cv.ROTATE_180,
                 270: cv.ROTATE_90_COUNTERCLOCKWISE}
    return cv.rotate(frame, rotations[rotation]) if rotation else frame


class ESP32StreamCamera:
    """One TCP stream, drained by a worker; only the newest unread frame is used."""
    FRAME_BYTES = 38400

    def __init__(self, cv, url, rotation=270):
        import numpy as np
        self.cv, self.np, self.rotation = cv, np, rotation
        parts = urlsplit(url)
        self.url = urlunsplit((parts.scheme, parts.netloc, "/stream", "", ""))
        self.stop = Event()
        self.condition = Condition()
        self.latest = None
        self.sequence = self.consumed = 0
        self.last_error = "Waiting for first frame"
        self.worker = Thread(target=self._receive, daemon=True)
        self.worker.start()

    def _receive(self):
        opener = build_opener(ProxyHandler({}), NoRedirect())
        try:
            while not self.stop.is_set():
                try:
                    request = Request(self.url, headers={"Cache-Control": "no-cache"})
                    with opener.open(request, timeout=3) as response:
                        if response.headers.get_content_type() != "application/octet-stream":
                            raise ValueError("Expected V10 RAW /stream, not JPEG or HTML")
                        data = bytearray()
                        while not self.stop.is_set():
                            block = response.read1(self.FRAME_BYTES - len(data))
                            if not block:
                                raise OSError("RAW stream closed")
                            data.extend(block)
                            if len(data) == self.FRAME_BYTES:
                                # Publish raw bytes, not a growing queue of decoded images.
                                with self.condition:
                                    self.latest = (time.monotonic(), bytes(data))
                                    self.sequence += 1
                                    self.condition.notify_all()
                                data.clear()
                except (OSError, URLError, ValueError, HTTPException) as exc:
                    with self.condition:
                        self.latest = None
                        self.last_error = str(exc)
                        self.condition.notify_all()
                    self.stop.wait(0.25)
        finally:
            opener.close()

    def read(self):
        deadline = time.monotonic() + 10
        with self.condition:
            while not self.stop.is_set():
                if self.latest is not None and self.sequence != self.consumed:
                    received, data = self.latest
                    self.consumed = self.sequence
                    if time.monotonic() - received <= 0.75:
                        break
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise RuntimeError(f"ESP32 stream unavailable at {self.url}: {self.last_error}. Close other camera viewers.")
                self.condition.wait(remaining)
            else:
                return False, None
        return True, decode_v10_raw(self.cv, self.np, data, self.rotation)

    def release(self):
        self.stop.set()
        with self.condition:
            self.condition.notify_all()
        self.worker.join(timeout=4)


@contextmanager
def open_camera(cv, index=0):
    # ESP32 only: never silently switch to the laptop camera.
    url, rotation = camera_settings()
    transport = os.environ.get("ATTENDANCE_CAMERA_TRANSPORT", CAMERA_TRANSPORT).lower()
    if transport not in ("stream", "bmp"):
        raise RuntimeError("ATTENDANCE_CAMERA_TRANSPORT must be stream or bmp.")
    capture = (ESP32StreamCamera if transport == "stream" else ESP32BufferedCamera)(cv, url, rotation)
    try:
        yield capture
    finally:
        capture.release()


def read_frame(cv, capture):
    available, frame = capture.read()
    if not available or frame is None:
        raise RuntimeError("The camera stopped sending frames.")
    height, width = frame.shape[:2]
    if width > 1280:
        frame = cv.resize(frame, (1280, round(height * 1280 / width)), interpolation=cv.INTER_AREA)
    return frame


def display_frame(cv, frame, size=None):
    """Fit the full frame into the viewport without cropping or changing recognition input."""
    import numpy as np

    height, width = frame.shape[:2]
    canvas_width, canvas_height = size or (PREVIEW_WIDTH, PREVIEW_HEIGHT)
    available_width = canvas_width - 2 * PREVIEW_MARGIN
    available_height = canvas_height - PREVIEW_HEADER - PREVIEW_MARGIN
    scale = min(available_width / width, available_height / height)
    new_width = max(1, round(width * scale))
    new_height = max(1, round(height * scale))

    # Suppress small color speckles without changing the recognition input.
    source = frame
    if PREVIEW_DENOISE and max(width, height) <= 320:
        y, cr, cb = cv.split(cv.cvtColor(frame, cv.COLOR_BGR2YCrCb))
        source = cv.cvtColor(cv.merge((y, cv.medianBlur(cr, 3), cv.medianBlur(cb, 3))),
                             cv.COLOR_YCrCb2BGR)

    resized = cv.resize(source, (new_width, new_height),
                        interpolation=cv.INTER_CUBIC if scale > 1 else cv.INTER_AREA)
    if PREVIEW_FLIP_HORIZONTAL:
        resized = cv.flip(resized, 1)
    left = (canvas_width - new_width) // 2
    top = PREVIEW_HEADER + (available_height - new_height) // 2
    preview = np.full((canvas_height, canvas_width, 3), (24, 24, 24), dtype=np.uint8)
    preview[top:top + new_height, left:left + new_width] = resized
    cv.rectangle(preview, (left - 1, top - 1),
                 (left + new_width, top + new_height), (75, 75, 75), 1)
    cv.line(preview, (PREVIEW_MARGIN, PREVIEW_HEADER - 5),
            (canvas_width - PREVIEW_MARGIN, PREVIEW_HEADER - 5), (65, 65, 65), 1)
    sx = new_width / width
    if PREVIEW_FLIP_HORIZONTAL:
        return preview, -sx, new_height / height, left + new_width, top
    return preview, sx, new_height / height, left, top


def display_face(face, sx, sy, left, top):
    box = face.copy()
    # Negative scale represents a horizontal display flip, not a flipped model input.
    box[0] = (box[0] + box[2] if sx < 0 else box[0]) * sx + left
    box[1] = box[1] * sy + top
    box[2] *= abs(sx)
    box[3] *= sy
    return box


def setup_preview_window(cv):
    # Allow resizing and maximize. The rendered canvas follows the actual viewport.
    cv.namedWindow(WINDOW, cv.WINDOW_NORMAL | cv.WINDOW_FREERATIO)
    cv.resizeWindow(WINDOW, PREVIEW_WIDTH, PREVIEW_HEIGHT)
    cv.waitKey(1)


def preview_window_size(cv):
    """Read the current drawable viewport, not the original requested size."""
    try:
        _, _, width, height = cv.getWindowImageRect(WINDOW)
        if width >= 100 and height >= 100:
            return width, height
    except (cv.error, AttributeError):
        pass
    return PREVIEW_WIDTH, PREVIEW_HEIGHT


def caption(cv, frame, label, x, y):
    font = cv.FONT_HERSHEY_SIMPLEX
    scale = 0.8
    text_width = cv.getTextSize(label, font, scale, 1)[0][0]
    available = max(1, frame.shape[1] - x - 8)
    if text_width > available:
        scale *= available / text_width
    cv.putText(frame, label, (x, y), font, scale, (10, 10, 10), 4, cv.LINE_AA)
    cv.putText(frame, label, (x, y), font, scale, (245, 245, 245), 1, cv.LINE_AA)


def annotate(cv, frame, face, label, matched=False):
    x, y, width, height = map(int, face[:4])
    color = (100, 220, 120) if matched else (35, 190, 250)
    cv.rectangle(frame, (x, y), (x + width, y + height), color, 2)
    if label:
        caption(cv, frame, label, max(x, 0), max(y - 8, PREVIEW_HEADER + 20))


def window_key(cv, frame):
    cv.imshow(WINDOW, frame)
    key = cv.waitKey(1) & 0xff
    if key in (27, ord("q"), ord("Q")) or cv.getWindowProperty(WINDOW, cv.WND_PROP_VISIBLE) < 1:
        return ord("q")
    return key


def enrollment_student(api, code):
    return api.request("face-enrollment", {"code": code, "action": "inspect"})["data"]["student"]


class EnrollmentCapture:
    def __init__(self, api, code, student):
        self.api = api
        self.code = code
        self.student = student
        self.vision = Vision()
        self.samples = []
        self.frame = None
        self.face = None

    def preview(self, frame, size=None):
        faces = self.vision.faces(frame)
        self.frame = frame
        self.face = faces[0] if len(faces) == 1 and min(faces[0][2:4]) >= MIN_FACE_SIZE else None
        preview, sx, sy, left, top = display_frame(self.vision.cv, frame, size)
        for face in faces:
            label = ("Ready" if self.face is not None else
                     f"Move closer ({int(min(face[2:4]))}/{MIN_FACE_SIZE}px)" if len(faces) == 1 and min(face[2:4]) < MIN_FACE_SIZE else "Align one face")
            annotate(self.vision.cv, preview, display_face(face, sx, sy, left, top), label, self.face is not None)
        return preview

    def capture_sample(self):
        if self.face is not None and len(self.samples) < SAMPLES:
            self.samples.append(self.vision.embedding(self.frame, self.face).tolist())

    def complete(self):
        if len(self.samples) != SAMPLES:
            raise RuntimeError(f"Capture {SAMPLES} samples before registering the face.")
        students = load_templates()
        students[self.student["id"]] = {"samples": self.samples, "display": display_details(self.student)}
        save_templates(students, before_publish=lambda: self.api.request("face-enrollment", {
            "code": self.code, "action": "complete",
        }))


class RecognitionCapture:
    def __init__(self, api=None, state=None):
        enrollments = load_templates()
        templates = {student: row["samples"] for student, row in enrollments.items()}
        self.profiles = {student: row["display"] for student, row in enrollments.items()}
        self.api = api
        self.session_id = state["session_id"] if state is not None else None
        self.submitted = set(state["marked_student_ids"]) if state is not None else set()
        if state is not None:
            eligible = set(state["face_student_ids"])
            templates = {student: samples for student, samples in templates.items() if student in eligible}
            updated = False
            for student in state.get("face_students", []):
                student_id = student["id"]
                details = display_details(student)
                if student_id in templates and details != self.profiles[student_id]:
                    self.profiles[student_id] = details
                    enrollments[student_id]["display"] = details
                    updated = True
            if updated:
                save_templates(enrollments)
        self.vision = Vision(recognize=bool(templates))
        self.matcher = Matcher(self.vision.np, templates)
        self.labels = RecognitionLabels(self.vision.np)
        self.previous = {}
        self.confirmed = set()
        self.seen = set()
        self.face_count = 0
        self.last_roster_check = time.monotonic()
        self.last_processed = None
        self.awaiting_room = False

    def preview(self, frame, size=None):
        now = time.monotonic()
        if self.last_processed is not None and now - self.last_processed > 1.5:
            self.previous.clear()
        self.last_processed = now
        faces = self.vision.faces(frame)
        self.face_count = len(faces)
        identities = [self.matcher.identify(self.vision.embedding(frame, face))
                      if self.matcher.students and min(face[2:4]) >= MIN_FACE_SIZE else None for face in faces]
        candidates = [(student, tuple(face[:4])) for face, student in zip(faces, identities) if student]
        self.previous = confirm_matches(self.previous, candidates)
        self.confirmed = {student for student, (_, frames) in self.previous.items() if frames >= CONFIRM_FRAMES}
        self.seen.update(self.confirmed)
        preview, sx, sy, left, top = display_frame(self.vision.cv, frame, size)
        for face, student in zip(faces, identities):
            box = display_face(face, sx, sy, left, top)
            if student in self.confirmed:
                annotate(self.vision.cv, preview, box, "", matched=True)
                self.labels.draw(preview, box, self.profiles.get(student, {}))
            else:
                annotate(self.vision.cv, preview, box, f"Move closer ({int(min(face[2:4]))}/{MIN_FACE_SIZE}px)" if min(face[2:4]) < MIN_FACE_SIZE else "Checking" if student in self.previous else "Unknown")
        return preview

    def record_matches(self, report):
        if self.api is None:
            return True
        try:
            return self.sync_attendance(report)
        except CameraApiError as error:
            if error.code == "SESSION_CLOSED":
                return False
            if not error.retryable:
                raise
            if not self.awaiting_room:
                report("PocketBase unavailable. Waiting to confirm the room session.")
            self.awaiting_room = True
            self.last_roster_check = time.monotonic()
            return True

    def sync_attendance(self, report):
        if time.monotonic() - self.last_roster_check >= 3:
            state = self.api.roster()
            if state.get("session_id") != self.session_id:
                return False
            self.submitted.update(state["marked_student_ids"])
            self.profiles.update((student["id"], display_details(student)) for student in state.get("face_students", []))
            self.last_roster_check = time.monotonic()
            if self.awaiting_room:
                self.awaiting_room = False
                report("Room session confirmed. Recording attendance again.")
        if self.awaiting_room:
            return True
        pending = sorted(self.confirmed - self.submitted)[:50]
        if pending:
            result = self.api.request("face-attendance", {"session_id": self.session_id, "student_ids": pending})
            for row in result["results"]:
                self.submitted.add(row["student_id"])
                action = "Recorded" if row["recorded"] else "Already marked"
                name = self.profiles.get(row["student_id"], {}).get("name") or "student"
                report(f"{action} {name} ({row['status']}).")
        return True


def enroll(index, origin):
    code = getpass("Administrator's face enrollment code: ").strip()
    api = CameraSession(origin, require_device=False)
    student = enrollment_student(api, code)
    enrollment = EnrollmentCapture(api, code, student)
    cv = enrollment.vision.cv
    print(f"Enrolling {student['name']}, Level {student['level']}.", flush=True)
    print("Press Space for five slightly different angles. Only the volunteer should be visible. Q cancels.")
    try:
        with open_camera(cv, index) as capture:
            setup_preview_window(cv)
            while len(enrollment.samples) < SAMPLES:
                preview = enrollment.preview(read_frame(cv, capture), preview_window_size(cv))
                caption(cv, preview, f"Enrollment {len(enrollment.samples)}/{SAMPLES} | Space to capture | Q to cancel", 10, 25)
                key = window_key(cv, preview)
                if key == ord("q"):
                    return
                if key == ord(" "):
                    enrollment.capture_sample()
                    cv.waitKey(175)
    finally:
        cv.destroyAllWindows()
    enrollment.complete()
    print(f"Face registered for {student['name']}.", flush=True)


def scan(index, api=None, state=None, *, checked_camera=None):
    recognition = RecognitionCapture(api, state)
    cv = recognition.vision.cv
    mode = "STAGING RECORDING" if api is not None else "PREVIEW"
    if api is not None and not recognition.matcher.students:
        print("No linked enrollments are on this class roster. Visible faces will appear as Unknown.", flush=True)

    try:
        with ExitStack() as stack:
            capture = checked_camera if checked_camera is not None else stack.enter_context(open_camera(cv, index))
            setup_preview_window(cv)
            while True:
                frame = recognition.preview(read_frame(cv, capture), preview_window_size(cv))
                caption(cv, frame, f"{mode} | Faces {recognition.face_count} | Seen {len(recognition.seen)} | Q to quit", 10, 25)
                if window_key(cv, frame) == ord("q"):
                    break
                if not recognition.record_matches(lambda message: print(message, flush=True)):
                    print("The room session ended or changed. Camera stopped.", flush=True)
                    break
    finally:
        cv.destroyAllWindows()


def student_identifier(value):
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,32}", value):
        raise argparse.ArgumentTypeError("Enter the student's PocketBase record ID.")
    return value


def recording_options(parser):
    parser.add_argument("--camera", type=int, default=0)
    parser.add_argument("--origin", default="http://127.0.0.1:8090")


def active_session(api, *, start_pin=None, check_camera=None, wait_once=None, report=print):
    get_model(YUNET)
    get_model(SFACE)
    try:
        state = api.roster()
    except CameraApiError as error:
        if wait_once is None or not error.retryable:
            raise
        state = {}
    if start_pin is not None and not state.get("active"):
        pin = start_pin()
        if not re.fullmatch(r"[0-9]{4,8}", pin):
            raise RuntimeError("The instructor PIN must contain four to eight digits.")
        check_camera()
        try:
            opened = api.request("session/start", {"pin": pin})
        except CameraApiError as error:
            if error.code != "SESSION_ACTIVE" and not error.retryable:
                raise
            state = api.roster()
            if state.get("active"):
                report("Joined the active room session.")
                return state
            raise
        state = api.roster()
        if state.get("session_id") != opened["session_id"]:
            raise RuntimeError("The staging session ended or changed before capture could start.")
        report("Opened the room session.")
    elif wait_once is not None and not state.get("active"):
        report("Waiting for the room session to open.")
        while not state.get("active"):
            if wait_once():
                return None
            try:
                state = api.roster()
            except CameraApiError as error:
                if not error.retryable:
                    raise
    if not state.get("active"):
        raise RuntimeError("No active session in this camera's room. Start the staging class first.")
    return state


def record(args):
    api = CameraSession(args.origin)
    start_pin = (lambda: getpass("Instructor PIN: ")) if args.command == "start-session" else None
    wait_once = (lambda: time.sleep(1)) if getattr(args, "wait", False) else None
    with ExitStack() as stack:
        capture = None

        def check_camera():
            nonlocal capture
            import cv2
            capture = stack.enter_context(open_camera(cv2, args.camera))
            read_frame(cv2, capture)

        state = active_session(api, start_pin=start_pin, check_camera=check_camera, wait_once=wait_once)
        print("Opening the camera for attendance. Press Q in the preview to stop.", flush=True)
        scan(args.camera, api, state, checked_camera=capture)


def main():
    parser = argparse.ArgumentParser(description="Laptop camera attendance pilot for Windows.")
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("setup", help="Download and verify the two OpenCV models")
    enroll_parser = commands.add_parser("enroll", help="Capture face samples using an administrator's enrollment code")
    recording_options(enroll_parser)
    remove_parser = commands.add_parser("remove", help="Remove a student's local enrollment")
    remove_parser.add_argument("student_id", type=student_identifier)
    scan_parser = commands.add_parser("scan", help="Preview multiple faces or record a local staging session")
    recording_options(scan_parser)
    scan_parser.add_argument("--record", action="store_true")
    scan_parser.add_argument("--wait", action="store_true", help="Wait for the room to open before starting the camera")
    start_parser = commands.add_parser("start-session", help="Open the scheduled local staging session and start the camera")
    recording_options(start_parser)
    args = parser.parse_args()
    if args.command == "scan" and args.wait and not args.record:
        scan_parser.error("--wait requires --record")

    if args.command == "setup":
        for name in MODELS:
            get_model(name, download=True)
        Vision()
        print("OpenCV models are ready.")
    elif args.command == "enroll":
        enroll(args.camera, args.origin)
    elif args.command == "remove":
        students = load_templates()
        if students.pop(args.student_id, None) is not None:
            save_templates(students)
            print(f"Removed {args.student_id}.")
        else:
            print(f"No local enrollment for {args.student_id}.")
    elif args.command == "start-session" or args.record:
        record(args)
    else:
        scan(args.camera)


if __name__ == "__main__":
    try:
        main()
    except (RuntimeError, ImportError, OSError, ValueError) as error:
        sys.exit(f"Camera pilot: {error}")
    except KeyboardInterrupt:
        sys.exit(130)
