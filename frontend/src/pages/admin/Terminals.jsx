import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { adminRecords, getTerminalStatus, listTerminalInstructors, setTerminalPin } from '../../lib/apiClient';
import Button from '../../components/ui/Button';
import Card, { CardBody, CardHeader } from '../../components/ui/Card';

const fieldClass = 'w-full rounded-md border border-[var(--color-border)] bg-[var(--color-surface-1)] p-2';
const scheduleStates = {
  NEEDS_REVIEW: 'Review migrated timetable entry',
  READY: 'Ready to open',
  ACTIVE: 'Open now',
  OUTSIDE_WINDOW: 'Outside opening window',
  UNPUBLISHED: 'Timetable needs publishing',
  ROOM_BUSY: 'Another session is open',
  OTHER_CLASS_SELECTED: 'Another class has priority',
  OCCURRENCE_USED: 'Session already used',
  NO_INSTRUCTOR: 'No active assigned instructor account',
  NO_PIN: 'Assigned instructor needs a terminal PIN',
};

async function loadRooms() {
  const rooms = [];
  for (let page = 1; ; page++) {
    const result = await adminRecords('rooms', { params: { page, perPage: 500, sort: 'room_code' } });
    rooms.push(...result.items);
    if (page >= result.totalPages) return rooms;
  }
}

export default function AdminTerminals() {
  const [rooms, setRooms] = useState([]);
  const [staff, setStaff] = useState([]);
  const [roomId, setRoomId] = useState('');
  const [accountId, setAccountId] = useState('');
  const [pin, setPin] = useState('');
  const [saving, setSaving] = useState(false);
  const [pinMessage, setPinMessage] = useState('');
  const [loadError, setLoadError] = useState('');
  const [roomError, setRoomError] = useState('');
  const [status, setStatus] = useState(null);
  const [refresh, setRefresh] = useState(0);
  const account = staff.find((person) => person.id === accountId);

  useEffect(() => {
    let active = true;
    Promise.all([loadRooms(), listTerminalInstructors()]).then(([roomList, instructors]) => {
      if (!active) return;
      setRooms(roomList);
      setStaff(instructors.sort((a, b) => a.name.localeCompare(b.name)));
    }).catch((error) => { if (active) setLoadError(error.message); });
    return () => { active = false; };
  }, []);

  useEffect(() => {
    if (!roomId) return;
    let active = true;
    getTerminalStatus(roomId).then((result) => {
      if (active) setStatus(result);
    }).catch((error) => { if (active) setRoomError(error.message); });
    return () => { active = false; };
  }, [roomId, refresh]);

  function refreshRoom() {
    setStatus(null);
    setRoomError('');
    setRefresh((value) => value + 1);
  }

  async function savePin(event) {
    event.preventDefault();
    setSaving(true);
    setPinMessage('');
    try {
      await setTerminalPin(accountId, pin);
      setStaff((people) => people.map((person) =>
        person.id === accountId ? { ...person, pin_configured: true } : person));
      setPin('');
      setPinMessage('Terminal PIN saved.');
      refreshRoom();
    } catch (error) {
      setPinMessage(error.message);
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="space-y-5">
      <h1 className="text-2xl font-semibold">Attendance terminals</h1>
      {loadError && <p role="alert">{loadError}</p>}
      <Card>
        <CardHeader><h2 className="font-semibold">Instructor PIN</h2></CardHeader>
        <CardBody>
          <form onSubmit={savePin} className="max-w-xl space-y-3">
            <label className="block space-y-1">
              <span>Instructor</span>
              <select className={fieldClass} value={accountId} disabled={saving} onChange={(event) => {
                setAccountId(event.target.value);
                setPin('');
                setPinMessage('');
              }} required>
                <option value="">Select a professor or teaching assistant</option>
                {staff.map((person) => <option key={person.id} value={person.id}>
                  {person.name} ({person.role === 'ta' ? 'TA' : 'Professor'} · {person.email})
                </option>)}
              </select>
            </label>
            {account && <p>{account.pin_configured ? 'PIN configured' : 'No PIN configured'}</p>}
            <label className="block space-y-1">
              <span>New PIN (4–8 digits)</span>
              <input className={fieldClass} type="password" autoComplete="new-password" value={pin}
                onChange={(event) => setPin(event.target.value)} inputMode="numeric"
                pattern="[0-9]{4,8}" maxLength={8} required disabled={!account || saving} />
            </label>
            <Button type="submit" disabled={!account} loading={saving}>
              {account?.pin_configured ? 'Reset PIN' : 'Set PIN'}
            </Button>
            {pinMessage && <p role="status">{pinMessage}</p>}
          </form>
        </CardBody>
      </Card>
      <Card>
        <CardHeader><h2 className="font-semibold">Room status</h2></CardHeader>
        <CardBody className="space-y-4">
          <div className="flex flex-wrap items-end gap-3">
            <label className="block min-w-48 space-y-1">
              <span>Room</span>
              <select className={fieldClass} value={roomId} onChange={(event) => {
                setRoomId(event.target.value);
                setStatus(null);
                setRoomError('');
              }}>
                <option value="">Select a room</option>
                {rooms.map((room) => <option key={room.id} value={room.id}>{room.room_code}</option>)}
              </select>
            </label>
            <Button variant="secondary" disabled={!roomId} onClick={refreshRoom}>Refresh</Button>
            <a className="underline" href="/terminal-setup.html">Device provisioning</a>
          </div>
          {roomError && <p role="alert">{roomError}</p>}
          {roomId && !status && !roomError && <p role="status">Loading room status…</p>}
          {status && <>
            <p>{status.current.active
              ? `${status.current.course_name} is open · ${status.current.present} of ${status.current.total} marked`
              : status.legacy ? 'A legacy session is blocking new sessions in this room.' : 'No active session'}</p>
            <h3 className="font-semibold">Registered devices</h3>
            {status.devices.length ? <ul className="space-y-2">
              {status.devices.map((device) => <li key={device.id}>
                {device.label} · {device.face_enabled ? 'Camera enabled' : 'RFID'} · {device.recently_seen
                  ? 'Seen in the last 3 minutes' : device.last_seen ? 'No recent contact' : 'Never connected'}
              </li>)}
            </ul> : <p>No registered devices for this room.</p>}
            <h3 className="font-semibold">Today and tomorrow · Cairo time</h3>
            {status.schedule.length ? <ul className="space-y-2">
              {status.schedule.map((item) => <li key={`${item.id}-${item.date}`}>
                {item.date} · {item.start}–{item.end} · {item.name || item.code} · {scheduleStates[item.state]}
                {item.missing_assignment && item.state !== 'NO_INSTRUCTOR' && ' · No active assigned instructor account'}
              </li>)}
            </ul> : <p>No classes are listed for this room in the current timetable. {' '}
              <Link className="underline" to="/admin/schedule">Review and publish the timetable</Link>.</p>}
            {status.drafts.length > 0 && <>
              <h3 className="font-semibold">Your unpublished timetable entries</h3>
              <ul className="space-y-2">
                {status.drafts.map((item) => <li key={item.id}>
                  {item.date} · {item.start}–{item.end} · {item.name}
                </li>)}
              </ul>
              <Link className="underline" to="/admin/schedule">Review drafts in Schedule</Link>
            </>}
          </>}
        </CardBody>
      </Card>
    </div>
  );
}
