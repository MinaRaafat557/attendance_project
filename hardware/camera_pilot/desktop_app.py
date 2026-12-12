import ctypes
import os
from camera_source import camera_settings
from contextlib import ExitStack
from ctypes import wintypes
from collections import deque
from queue import Empty, SimpleQueue
import re
from threading import Event, Thread
import tkinter as tk
from tkinter import messagebox, ttk
import webbrowser

from PIL import Image, ImageTk

from camera import SAMPLES, EnrollmentCapture, RecognitionCapture, active_session, enrollment_student, open_camera, read_frame
from session_api import CameraSession


TITLE = "Attendance Camera"
BACKEND = "http://127.0.0.1:8090"
ADMIN = "http://127.0.0.1:3000/admin/users"
PAPER = "#F5F4ED"
WHITE = "#FFFFFF"
DARK = "#132921"
GREEN = "#215C44"
MUTED = "#53645B"
LINE = "#D8E0D6"
VIDEO = "#16251E"


class CameraApp:
    def __init__(self, root):
        self.root = root
        root.title(TITLE)
        root.geometry("1080x670")
        root.minsize(875, 630)
        root.configure(bg=PAPER)
        root.protocol("WM_DELETE_WINDOW", self.close)

        self.messages = SimpleQueue()
        self.frames = deque(maxlen=1)
        self.stop_requested = Event()
        self.sample_requested = Event()
        self.task = None
        self.closing = False
        self.approval = None
        self.tab = "registration"
        self.photo = None
        self.preview_size = (900, 740)

        self.code = tk.StringVar()
        self.device_token = tk.StringVar()
        self.pin = tk.StringVar()
        self.status = tk.StringVar(value="Waiting for an administrator’s code.")
        self.student_name = tk.StringVar()
        self.student_details = tk.StringVar()
        self.sample_count = tk.StringVar(value=f"0 of {SAMPLES} samples")
        self.progress = tk.IntVar()
        self.camera_status = tk.StringVar(value="Camera off")
        self.counters = tk.StringVar()
        self.setup_styles()
        self.build()
        self.code.trace_add("write", self.reset_changed_code)
        self.root.after(40, self.poll)

    def setup_styles(self):
        style = ttk.Style(self.root)
        style.theme_use("clam")
        style.configure("Camera.TButton", font=("Segoe UI", 10, "bold"), foreground=WHITE,
                        background=GREEN, bordercolor=GREEN, focuscolor="#9CD3AD", padding=(12, 8))
        style.map("Camera.TButton", background=[("disabled", "#DCE5DD"), ("active", "#194935")],
                  foreground=[("disabled", "#4B6353")])
        style.configure("Quiet.TButton", font=("Segoe UI", 10), foreground=DARK, background=WHITE,
                        bordercolor=LINE, focuscolor=GREEN, padding=(10, 7))
        style.map("Quiet.TButton", background=[("active", "#E4EEE5"), ("disabled", "#EDF0EB")])
        style.configure("Camera.Horizontal.TProgressbar", background=GREEN, troughcolor="#E4ECE3",
                        bordercolor="#E4ECE3", lightcolor=GREEN, darkcolor=GREEN)
        style.configure("Camera.TEntry", padding=7, fieldbackground=WHITE, foreground=DARK, bordercolor=LINE)

    def text(self, parent, label="", *, variable=None, size=10, bold=False, color=DARK, bg=PAPER, wrap=0):
        return tk.Label(parent, text=label, textvariable=variable, font=("Segoe UI", size, "bold" if bold else "normal"),
                        anchor="w", justify="left", fg=color, bg=bg, wraplength=wrap)

    def build(self):
        header = tk.Frame(self.root, bg=DARK, padx=24, pady=15)
        header.pack(fill="x")
        tk.Label(header, text=TITLE, font=("Georgia", 25), fg=WHITE, bg=DARK).pack(side="left")
        self.text(header, variable=self.camera_status, size=11, bold=True, color="#C6E3CA", bg=DARK).pack(side="right")

        body = tk.Frame(self.root, bg=PAPER, padx=20, pady=20)
        body.pack(fill="both", expand=True)
        body.columnconfigure(1, weight=1)
        body.rowconfigure(0, weight=1)

        sidebar = tk.Frame(body, bg=PAPER, width=314)
        sidebar.grid(row=0, column=0, sticky="nsew", padx=(0, 18))
        sidebar.grid_propagate(False)
        sidebar.columnconfigure(0, weight=1)
        sidebar.rowconfigure(1, weight=1)

        tabs = tk.Frame(sidebar, bg=PAPER)
        tabs.grid(row=0, column=0, sticky="ew", pady=(0, 13))
        tabs.columnconfigure((0, 1), weight=1)
        self.tab_buttons = {}
        for index, (key, title) in enumerate((("registration", "Register face"), ("attendance", "Attendance"))):
            button = ttk.Button(tabs, text=title, style="Quiet.TButton", command=lambda mode=key: self.switch(mode))
            button.grid(row=0, column=index, sticky="ew", padx=(0, 4) if index == 0 else (4, 0))
            self.tab_buttons[key] = button

        forms = tk.Frame(sidebar, bg=PAPER)
        forms.grid(row=1, column=0, sticky="nsew")
        forms.columnconfigure(0, weight=1)
        forms.rowconfigure(0, weight=1)
        self.forms = {key: tk.Frame(forms, bg=WHITE, padx=14, pady=13, highlightthickness=1, highlightbackground=LINE)
                      for key in self.tab_buttons}
        for form in self.forms.values():
            form.grid(row=0, column=0, sticky="nsew")

        self.build_registration(self.forms["registration"])
        self.build_attendance(self.forms["attendance"])
        self.stop = ttk.Button(sidebar, text="Stop camera", style="Quiet.TButton", command=self.request_stop)
        self.stop.grid(row=2, column=0, sticky="ew", pady=(9, 6))
        self.notice = self.text(sidebar, variable=self.status, color=MUTED, wrap=300)
        self.notice.grid(row=3, column=0, sticky="ew", ipady=4)

        view = tk.Frame(body, bg=DARK, highlightthickness=1, highlightbackground=LINE)
        view.grid(row=0, column=1, sticky="nsew")
        feed_header = tk.Frame(view, bg=DARK, padx=12, pady=8)
        feed_header.pack(fill="x")
        self.text(feed_header, "Camera preview · ESP32 V10", bold=True, color=WHITE, bg=DARK).pack(side="left")
        self.text(feed_header, variable=self.counters, color="#C6E3CA", bg=DARK).pack(side="right")
        self.canvas = tk.Canvas(view, bg=VIDEO, highlightthickness=0)
        self.canvas.pack(fill="both", expand=True)
        self.canvas.bind("<Configure>", self.center_preview)
        self.image = self.canvas.create_image(0, 0)
        self.placeholder = self.canvas.create_text(0, 0, text="Camera is off", fill="#C3D6C8", font=("Georgia", 21))
        self.switch("registration")

    def build_registration(self, form):
        self.text(form, "Face registration", size=16, bold=True, bg=WHITE).pack(fill="x")
        self.text(form, "Use a code from Admin → Users → Register face.", color=MUTED, bg=WHITE, wrap=280).pack(fill="x", pady=(3, 7))
        ttk.Button(form, text="Open Admin Users", style="Quiet.TButton",
                   command=lambda: webbrowser.open(ADMIN)).pack(fill="x", pady=(0, 10))
        self.text(form, "Administrator’s code", bold=True, bg=WHITE).pack(fill="x")
        self.code_entry = ttk.Entry(form, textvariable=self.code, style="Camera.TEntry", show="•")
        self.code_entry.pack(fill="x", pady=(3, 7))
        self.code_entry.bind("<Return>", lambda _event: self.verify_code())
        controls = tk.Frame(form, bg=WHITE)
        controls.pack(fill="x")
        self.paste = ttk.Button(controls, text="Paste code", style="Quiet.TButton", command=self.paste_code)
        self.paste.pack(side="left", fill="x", expand=True, padx=(0, 4))
        self.verify = ttk.Button(controls, text="Verify code", style="Camera.TButton", command=self.verify_code)
        self.verify.pack(side="left", fill="x", expand=True, padx=(4, 0))

        self.identity = tk.Frame(form, bg="#ECF3EB", padx=10, pady=6)
        self.text(self.identity, variable=self.student_name, bold=True, bg="#ECF3EB", wrap=255).pack(fill="x")
        self.text(self.identity, variable=self.student_details, color=MUTED, bg="#ECF3EB", wrap=255).pack(fill="x")
        self.open_registration = ttk.Button(form, text="Open camera", style="Quiet.TButton", command=self.start_enrollment)
        self.open_registration.pack(fill="x", pady=(10, 5))
        self.capture_button = ttk.Button(form, text="Capture sample", style="Camera.TButton", command=self.request_sample)
        self.capture_button.pack(fill="x")
        self.text(form, variable=self.sample_count, color=MUTED, bg=WHITE).pack(fill="x", pady=(5, 2))
        ttk.Progressbar(form, variable=self.progress, maximum=SAMPLES, style="Camera.Horizontal.TProgressbar").pack(fill="x")

    def build_attendance(self, form):
        self.text(form, "Attendance", size=16, bold=True, bg=WHITE).pack(fill="x")
        self.text(form, "Preview recognition or connect to a room session.", color=MUTED, bg=WHITE, wrap=280).pack(fill="x", pady=(4, 10))
        self.preview_button = ttk.Button(form, text="Preview recognition", style="Quiet.TButton",
                                         command=lambda: self.start("preview", self.run_recognition, "preview", "", ""))
        self.preview_button.pack(fill="x", pady=(0, 12))
        self.text(form, "Room’s camera token", bold=True, bg=WHITE).pack(fill="x")
        ttk.Entry(form, textvariable=self.device_token, style="Camera.TEntry", show="•").pack(fill="x", pady=(3, 10))
        self.text(form, "Instructor PIN (to open a class)", bold=True, bg=WHITE).pack(fill="x")
        ttk.Entry(form, textvariable=self.pin, style="Camera.TEntry", show="•").pack(fill="x", pady=(3, 10))
        self.class_button = ttk.Button(form, text="Start or join class", style="Camera.TButton", command=lambda: self.start_attendance("class"))
        self.class_button.pack(fill="x", pady=(0, 6))
        self.wait_button = ttk.Button(form, text="Wait for class", style="Quiet.TButton", command=lambda: self.start_attendance("wait"))
        self.wait_button.pack(fill="x")

    def switch(self, tab):
        if self.task is not None:
            return
        self.tab = tab
        self.forms[tab].tkraise()
        for key, button in self.tab_buttons.items():
            button.configure(style="Camera.TButton" if tab == key else "Quiet.TButton")
        if tab == "attendance":
            self.set_status("Use preview to check recognition without recording attendance.")
        elif self.approval is None:
            self.set_status("Waiting for an administrator’s code.")
        else:
            self.set_status("Check the student’s details, then open the camera.")
        self.update_controls()

    def set_status(self, status, *, error=False):
        self.status.set(status)
        self.notice.configure(fg="#963D2A" if error else MUTED)

    def set_count(self, count):
        self.progress.set(count)
        self.sample_count.set(f"{count} of {SAMPLES} samples")

    def update_controls(self):
        idle = self.task is None
        for button in [*self.tab_buttons.values(), self.paste, self.verify, self.preview_button, self.class_button, self.wait_button]:
            button.configure(state="normal" if idle else "disabled")
        self.code_entry.configure(state="normal" if idle else "disabled")
        self.open_registration.configure(state="normal" if idle and self.approval else "disabled")
        self.capture_button.configure(state="disabled")
        self.stop.configure(state="normal" if self.task in ("enrollment", "preview", "attendance") else "disabled")

    def paste_code(self):
        try:
            code = self.root.clipboard_get().strip()
        except tk.TclError:
            code = ""
        if not re.fullmatch(r"face_[A-Za-z0-9]{48}", code):
            self.set_status("Copy the enrollment code from the admin portal first.", error=True)
            return
        self.code.set(code)
        self.verify_code()

    def reset_changed_code(self, *_args):
        if self.approval is not None and self.code.get().strip() != self.approval[1]:
            self.approval = None
            self.identity.pack_forget()
            self.student_name.set("")
            self.student_details.set("")
            self.set_count(0)
            self.update_controls()

    def verify_code(self):
        if self.task is not None:
            return
        code = self.code.get().strip()
        if not re.fullmatch(r"face_[A-Za-z0-9]{48}", code):
            self.set_status("Enter the full code from the administrator.", error=True)
            return
        self.approval = None
        self.identity.pack_forget()
        self.student_name.set("")
        self.student_details.set("")
        self.set_count(0)
        self.set_status("Checking the code with PocketBase…")
        self.start("verification", self.run_verification, code)

    def run_verification(self, code):
        api = CameraSession(BACKEND, require_device=False)
        self.messages.put(("verified", (api, code, enrollment_student(api, code))))

    def start_enrollment(self):
        if self.approval is not None:
            self.set_count(0)
            self.set_status("Opening the camera for registration…")
            self.start("enrollment", self.run_enrollment, *self.approval)

    def run_enrollment(self, api, code, student):
        enrollment = EnrollmentCapture(api, code, student)
        cv = enrollment.vision.cv
        if self.stop_requested.is_set():
            return
        with open_camera(cv, 0) as capture:
            first_frame = read_frame(cv, capture)
            self.messages.put(("camera", "Enrollment camera live"))
            self.messages.put(("status", "Keep one face in frame. Turn slightly between samples."))
            while not self.stop_requested.is_set():
                frame = enrollment.preview(first_frame, self.preview_size)
                if self.sample_requested.is_set():
                    self.sample_requested.clear()
                    enrollment.capture_sample()
                count = len(enrollment.samples)
                self.frames.append((frame, count, enrollment.face is not None, None))
                if count == SAMPLES:
                    break
                first_frame = read_frame(cv, capture)
        if not self.stop_requested.is_set() and len(enrollment.samples) == SAMPLES:
            self.messages.put(("saving", "Saving the approved face enrollment…"))
            enrollment.complete()
            self.messages.put(("registered", student["name"]))

    def start_attendance(self, action):
        token, pin = self.device_token.get().strip(), self.pin.get().strip()
        if not token:
            self.set_status("Enter the token assigned to this room’s camera.", error=True)
            return
        self.pin.set("")
        self.set_status("Connecting to the room…")
        self.start("attendance", self.run_recognition, action, token, pin)

    def run_recognition(self, action, token, pin):
        api = state = None
        with ExitStack() as stack:
            capture = None

            def check_camera():
                nonlocal capture
                import cv2
                capture = stack.enter_context(open_camera(cv2, 0))
                read_frame(cv2, capture)
                if self.stop_requested.is_set():
                    raise RuntimeError("Camera start canceled.")

            if action != "preview":
                api = CameraSession(BACKEND, device_token=token)
                state = active_session(api, start_pin=(lambda: pin) if pin and action == "class" else None,
                                       check_camera=check_camera,
                                       wait_once=(lambda: self.stop_requested.wait(1)) if action == "wait" else None,
                                       report=lambda value: self.messages.put(("status", value)))
                if state is None:
                    return
            recognition = RecognitionCapture(api, state)
            cv = recognition.vision.cv
            if self.stop_requested.is_set():
                return
            if capture is None:
                capture = stack.enter_context(open_camera(cv, 0))
            first_frame = read_frame(cv, capture)
            self.messages.put(("camera", "Preview live" if api is None else "Recording attendance"))
            self.messages.put(("status", "Align your face with the camera." if api is None else "Recognized students are checked in to this class."))
            while not self.stop_requested.is_set():
                frame = recognition.preview(first_frame, self.preview_size)
                self.frames.append((frame, None, False, (recognition.face_count, len(recognition.seen))))
                if not recognition.record_matches(lambda value: self.messages.put(("status", value))):
                    self.messages.put(("status", "The class ended. The camera has stopped."))
                    break
                first_frame = read_frame(cv, capture)

    def start(self, task, work, *args):
        if self.task is not None:
            return
        self.task = task
        self.stop_requested.clear()
        self.sample_requested.clear()
        self.update_controls()
        Thread(target=self.run_task, args=(work, args), daemon=True).start()

    def run_task(self, work, args):
        try:
            work(*args)
        except Exception as error:
            self.messages.put(("error", str(error)))
        finally:
            self.messages.put(("done", None))

    def request_sample(self):
        if self.task == "enrollment" and not self.stop_requested.is_set():
            self.capture_button.configure(state="disabled")
            self.sample_requested.set()

    def request_stop(self):
        self.stop_requested.set()
        self.stop.configure(state="disabled")
        self.capture_button.configure(state="disabled")
        self.set_status("Stopping the camera…")

    def center_preview(self, _event=None):
        width, height = self.canvas.winfo_width(), self.canvas.winfo_height()
        if width >= 160 and height >= 160:
            self.preview_size = (width, height)
        x, y = width // 2, height // 2
        self.canvas.coords(self.image, x, y)
        self.canvas.coords(self.placeholder, x, y)

    def poll(self):
        while True:
            try:
                kind, value = self.messages.get_nowait()
            except Empty:
                break
            self.handle(kind, value)
        if self.frames and self.task is not None:
            frame, samples, ready, metrics = self.frames.pop()
            self.show_frame(frame)
            if samples is not None:
                self.set_count(samples)
                ready = ready and samples < SAMPLES and not (self.sample_requested.is_set() or self.stop_requested.is_set())
                self.capture_button.configure(state="normal" if ready else "disabled")
            if metrics:
                self.counters.set(f"Faces {metrics[0]}   ·   Recognized {metrics[1]}")
        if self.closing and self.task is None:
            self.root.destroy()
            return
        self.root.after(40, self.poll)

    def show_frame(self, frame):
        image = Image.fromarray(frame[:, :, ::-1])
        image.thumbnail((max(1, self.canvas.winfo_width()), max(1, self.canvas.winfo_height())), Image.Resampling.BICUBIC)
        self.photo = ImageTk.PhotoImage(image)
        self.canvas.itemconfigure(self.image, image=self.photo)
        self.canvas.itemconfigure(self.placeholder, state="hidden")

    def handle(self, kind, value):
        if kind == "verified":
            self.approval = value
            student = value[2]
            self.student_name.set(student["name"])
            self.student_details.set(" · ".join(part for part in (f"Level {student['level']}", student.get("major")) if part))
            self.identity.pack(before=self.open_registration, fill="x", pady=(10, 0))
            self.set_status("Check the student’s details, then open the camera.")
        elif kind == "registered":
            self.approval = None
            self.set_count(SAMPLES)
            self.code.set("")
            self.set_status(f"Face registered for {value}.")
        elif kind == "camera":
            self.camera_status.set(value)
        elif kind == "status":
            self.set_status(value)
        elif kind == "saving":
            self.stop.configure(state="disabled")
            self.set_status(value)
        elif kind == "error":
            if self.task == "enrollment":
                self.approval = None
                self.identity.pack_forget()
            self.set_status(value, error=True)
        elif kind == "done":
            self.task = None
            if self.stop_requested.is_set():
                self.set_status("Camera stopped.")
            self.frames.clear()
            self.photo = None
            self.canvas.itemconfigure(self.image, image="")
            self.canvas.itemconfigure(self.placeholder, state="normal")
            self.camera_status.set("Camera off")
            self.counters.set("")
            self.update_controls()

    def close(self):
        self.closing = True
        self.request_stop()


def main():
    camera_settings()  # Validate shared configuration before opening the app.
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel.CreateMutexW.argtypes = [ctypes.c_void_p, wintypes.BOOL, wintypes.LPCWSTR]
    kernel.CreateMutexW.restype = wintypes.HANDLE
    kernel.CloseHandle.argtypes = [wintypes.HANDLE]
    mutex = kernel.CreateMutexW(None, False, "Local\\CollegeAttendanceCamera")
    already_open = ctypes.get_last_error() == 183
    if not mutex:
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        if already_open:
            user32 = ctypes.WinDLL("user32")
            user32.FindWindowW.argtypes = [wintypes.LPCWSTR, wintypes.LPCWSTR]
            user32.FindWindowW.restype = wintypes.HWND
            user32.ShowWindow.argtypes = [wintypes.HWND, ctypes.c_int]
            user32.SetForegroundWindow.argtypes = [wintypes.HWND]
            window = user32.FindWindowW(None, TITLE)
            if window:
                user32.ShowWindow(window, 9)
                user32.SetForegroundWindow(window)
            return
        root = tk.Tk()
        CameraApp(root)
        root.mainloop()
    finally:
        kernel.CloseHandle(mutex)


if __name__ == "__main__":
    try:
        main()
    except (OSError, RuntimeError, tk.TclError) as error:
        messagebox.showerror(TITLE, str(error))
