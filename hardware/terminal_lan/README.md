# Attendance terminal on the tedata Wi-Fi

Use this setup for the RFID attendance ESP32 that shows `Setting clock / Local LAN clock`. Put `Setup-Attendance.cmd`, `Start-Attendance.cmd`, and the `hardware` folder from the package in the root of your attendance project.

## Set up once

1. Connect the Windows laptop and the attendance ESP32 to the same `tedata` Wi-Fi. The ESP32 uses 2.4 GHz. On this trusted network, set the Windows Wi-Fi profile to **Private**. Turn off **Random hardware addresses** for `tedata` and reconnect before starting setup.
2. Use the existing local attendance portal and PocketBase database. The launchers can start an installed PocketBase from `backend/pocketbase/.runtime` and the portal after `npm ci` in `frontend`. Install Node.js 20.19+ and Git for Windows or OpenSSL first if needed. If the project has never run, follow [the backend setup](../../backend/README.md), then create a portal admin and a room. Copy the running project's code and configuration as needed and keep your existing database.
3. Double-click `Setup-Attendance.cmd`. It shows your router address and the laptop's current IP. Open the router's **DHCP Reservation**, **Static DHCP**, or **Address Reservation** page and reserve `192.168.1.100` for the Wi-Fi MAC shown by setup. If Windows cannot report the MAC, find the laptop by its current IP in the router's client or DHCP lease list and enter the MAC from that row. Check that the reserved address is free, save it, and press Enter to verify the lease. Reconnect to `tedata` if setup says Windows still has its old lease. [Windows DHCP renewal](https://learn.microsoft.com/en-us/windows-server/administration/windows-commands/ipconfig)
4. Enter an active RFID terminal token for the room, or press Enter to provision one using a room code and portal admin login. Type the Wi-Fi password when prompted, including any literal punctuation. Approve the Windows firewall prompt. The rule permits only TCP 8450 and 8451 to the gateway on this laptop's reserved IP, from the local subnet through the selected Private Wi-Fi interface.
5. In Arduino IDE, open the sketch path printed by setup. Use **ESP32 Dev Module**, Espressif ESP32 core **3.3.8**, ArduinoJson **7.4.3**, MFRC522 **1.4.12**, and LiquidCrystal_I2C **2.0.0** (Martin Kubovčík and Frank de Brabander). Select the RFID board's USB port and upload. The sketch keeps the wiring in the supplied firmware. The CA and Wi-Fi settings are already in the generated sketch header.

If the router requires a different available address or PocketBase uses a separate data folder, open PowerShell in the project root and pass the relevant option.

```powershell
.\Setup-Attendance.cmd -Address 192.168.1.110
.\Setup-Attendance.cmd -DataDirectory 'C:\Attendance\pb_data'
```

The generated sketch and credentials are under `%LOCALAPPDATA%\AttendanceTerminal\tedata`. Keep that folder on the laptop. For a database that is already running on port 8090 with a custom data directory, pass `-DataDirectory` during setup so startup can find it after a reboot.

## Daily use

1. Connect the laptop to `tedata` and double-click `Start-Attendance.cmd`.
2. Confirm it reports PocketBase, the portal, the signed clock, and authenticated HTTPS room state as ready. The portal is at [http://127.0.0.1:3000/login](http://127.0.0.1:3000/login).
3. Restart the ESP32 after the first upload. The serial monitor should report `LAN clock verified`. The LCD should show `System ready` when idle and connected, or the active class. Verify a professor PIN for a published class in that room, tap a test card from the roster, and confirm the student appears once in the portal.

| What Mina sees | What to check |
|---|---|
| Laptop gets a different address | Check the router reservation against the Wi-Fi MAC printed by setup. Reconnect to `tedata` so Windows requests a new lease. |
| `Clock unreachable` after a successful start | Check that both devices are on `tedata`, that the board shows its own IP when pressing B, and that guest mode or AP/client isolation is off for this trusted network. From a second device on that Wi-Fi, opening `http://192.168.1.100:8451/clock/00000000000000000000000000000000` should return JSON. Substitute the reserved IP if changed. |
| `Clock rejected` | Reupload the generated sketch from this laptop. The sketch and gateway need the same room device token. |
| HTTPS or certificate error | Check the laptop date and time. After changing the reservation or replacing the local CA, rerun setup and upload the new sketch. |
| A gateway port is already in use | A gateway is reused if it passes the signed clock, TLS, and authenticated room-state checks with this configuration. If it fails, stop the older gateway and start again. Logs are in the local setup folder. |

PocketBase and the browser portal listen on loopback. The terminal uses the reserved LAN IP on TCP 8450 for HTTPS and on TCP 8451 for a nonce-bound, signed clock response. The ESP32 receives its own address automatically. The clock comes from Windows, so attendance can run without internet after the one-time setup.
