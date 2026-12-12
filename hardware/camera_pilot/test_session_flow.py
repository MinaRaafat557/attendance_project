import unittest
from unittest.mock import Mock, patch

from camera import RecognitionCapture, active_session
from session_api import CameraApiError


OPEN = {"active": True, "session_id": "test-session", "marked_student_ids": []}
CLOSED = {"active": False}


class CameraSessionFlowTests(unittest.TestCase):
    def setUp(self):
        models = patch("camera.get_model")
        models.start()
        self.addCleanup(models.stop)

    def test_camera_is_checked_before_opening_and_pin_keeps_leading_zero(self):
        api = Mock()
        api.roster.side_effect = [CLOSED, OPEN]
        api.request.return_value = OPEN
        check_camera = Mock()
        events = Mock()
        events.attach_mock(check_camera, "check_camera")
        events.attach_mock(api.request, "request")
        self.assertEqual(active_session(api, start_pin=lambda: "0123", check_camera=check_camera, report=Mock()), OPEN)
        self.assertEqual([call[0] for call in events.mock_calls], ["check_camera", "request"])
        api.request.assert_called_once_with("session/start", {"pin": "0123"})

    def test_camera_failure_leaves_the_session_closed(self):
        api = Mock()
        api.roster.return_value = CLOSED
        with self.assertRaisesRegex(RuntimeError, "Camera offline"):
            active_session(api, start_pin=lambda: "0123", check_camera=Mock(side_effect=RuntimeError("Camera offline")))
        api.request.assert_not_called()

    def test_concurrent_start_joins_the_room_that_is_now_open(self):
        api = Mock()
        api.roster.side_effect = [CLOSED, OPEN]
        api.request.side_effect = CameraApiError("Already active", code="SESSION_ACTIVE")
        self.assertEqual(active_session(api, start_pin=lambda: "0123", check_camera=Mock(), report=Mock()), OPEN)
        api.request.assert_called_once()

    def test_wait_starts_only_after_the_room_opens(self):
        api = Mock()
        api.roster.side_effect = [CameraApiError("Offline", retryable=True), CLOSED, OPEN]
        self.assertEqual(active_session(api, wait_once=lambda: False, report=Mock()), OPEN)
        api.request.assert_not_called()

    def test_attendance_pauses_until_session_is_verified_after_an_outage(self):
        recognition = RecognitionCapture.__new__(RecognitionCapture)
        recognition.api = Mock()
        recognition.api.roster.side_effect = [CameraApiError("Offline", retryable=True), OPEN, CLOSED]
        recognition.session_id = OPEN["session_id"]
        recognition.last_roster_check = 0
        recognition.awaiting_room = False
        recognition.submitted = set()
        recognition.profiles = {}
        recognition.confirmed = set()
        with patch("camera.time.monotonic", return_value=3):
            self.assertTrue(recognition.record_matches(Mock()))
        with patch("camera.time.monotonic", return_value=4):
            self.assertTrue(recognition.record_matches(Mock()))
        self.assertTrue(recognition.awaiting_room)
        self.assertEqual(recognition.api.roster.call_count, 1)
        with patch("camera.time.monotonic", return_value=6):
            self.assertTrue(recognition.record_matches(Mock()))
        self.assertFalse(recognition.awaiting_room)
        with patch("camera.time.monotonic", return_value=9):
            self.assertFalse(recognition.record_matches(Mock()))
        recognition.api.request.assert_not_called()


if __name__ == "__main__":
    unittest.main()
