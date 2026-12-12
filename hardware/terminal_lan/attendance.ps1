[CmdletBinding()]
param(
    [Parameter(Mandatory)][ValidateSet('Setup', 'Start', 'Firewall')][string] $Mode,
    [string] $Address = '192.168.1.100',
    [string] $DataDirectory
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$ssid = 'tedata'
$backend = 'http://127.0.0.1:8090'
$portal = 'http://127.0.0.1:3000'
$root = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '../..'))
$state = Join-Path $env:LOCALAPPDATA 'AttendanceTerminal/tedata'
$settingsFile = Join-Path $state 'settings.json'
$tokenFile = Join-Path $state 'device-token.txt'
$sketchName = 'attendance_terminal_lan'
$utf8 = New-Object Text.UTF8Encoding($false)

function ConvertTo-AttendanceMac([string] $Value) {
    $hex = $Value.Trim() -replace '[:-]', ''
    if ($hex -notmatch '^[0-9A-Fa-f]{12}$' -or $hex -eq '000000000000') { return }
    if ([Convert]::ToByte($hex.Substring(0, 2), 16) -band 1) { return }
    return ($hex.ToUpperInvariant() -replace '([0-9A-F]{2})(?=[0-9A-F])', '$1:')
}

function Get-AttendanceMac($Adapter, [uint32] $InterfaceIndex, [string] $WlanBlock) {
    $physical = [regex]::Match($WlanBlock, '(?im)^[ \t]*Physical address[ \t]*:[ \t]*([^\r\n]+)')
    $mac = ConvertTo-AttendanceMac $physical.Groups[1].Value
    if ($mac) { return $mac }

    $netAdapter = Get-NetAdapter -InterfaceIndex $InterfaceIndex -ErrorAction SilentlyContinue
    $mac = ConvertTo-AttendanceMac $netAdapter.MacAddress
    if ($mac) { return $mac }

    return ConvertTo-AttendanceMac ($Adapter.GetPhysicalAddress().ToString())
}

function Get-AttendanceNetwork {
    $profiles = @(Get-NetConnectionProfile)
    $wlan = & {
        $ErrorActionPreference = 'Continue'
        & netsh.exe wlan show interfaces 2>&1 | Out-String
    }
    $interfaces = [regex]::Matches($wlan, '(?im)^\s*GUID[ \t]*:[ \t]*\{?([0-9a-f-]{36})\}?[^\S\r\n]*\r?$')
    $connections = @(foreach ($adapter in [Net.NetworkInformation.NetworkInterface]::GetAllNetworkInterfaces()) {
        if ($adapter.NetworkInterfaceType -ne 'Wireless80211' -or $adapter.OperationalStatus -ne 'Up') { continue }
        $properties = $adapter.GetIPProperties()
        $ipv4 = $properties.GetIPv4Properties()
        $profile = $profiles | Where-Object InterfaceIndex -eq $ipv4.Index | Select-Object -First 1
        if (!$profile) { continue }

        $connectedSsid = $null
        $block = ''
        for ($i = 0; $i -lt $interfaces.Count; $i++) {
            $item = $interfaces[$i]
            if ([guid]$item.Groups[1].Value -ne [guid]$adapter.Id) { continue }
            $end = if ($i + 1 -lt $interfaces.Count) { $interfaces[$i + 1].Index } else { $wlan.Length }
            $block = $wlan.Substring($item.Index, $end - $item.Index)
            $ssidField = [regex]::Match($block, '(?im)^[ \t]*SSID[ \t]*:[ \t]*([^\r\n]+)')
            if ($ssidField.Success) { $connectedSsid = $ssidField.Groups[1].Value.Trim() }
            break
        }
        if (!$connectedSsid) { $connectedSsid = $profile.Name }
        if ($connectedSsid -cne $ssid) { continue }
        $ip = Get-NetIPAddress -InterfaceIndex $ipv4.Index -AddressFamily IPv4 -AddressState Preferred |
            Where-Object { $_.PrefixOrigin -eq 'Dhcp' -and $_.IPAddress -notlike '169.254.*' } | Select-Object -First 1
        $router = $properties.GatewayAddresses | Where-Object { $_.Address.AddressFamily -eq 'InterNetwork' } | Select-Object -First 1
        if (!$ipv4.IsDhcpEnabled -or !$ip -or !$router) {
            throw "Connect to $ssid using automatic IPv4 (DHCP) and wait for an address and router."
        }
        [pscustomobject]@{
            Adapter = $profile.InterfaceAlias
            Category = $profile.NetworkCategory
            Address = $ip.IPAddress
            Prefix = $ip.PrefixLength
            Router = $router.Address.IPAddressToString
            Mac = Get-AttendanceMac $adapter $ipv4.Index $block
        }
    })
    if ($connections.Count -ne 1) { throw "Connect exactly one laptop Wi-Fi adapter to $ssid." }
    return $connections[0]
}

function Get-IPv4Number([string] $Value) {
    $ip = $null
    if ($Value -notmatch '^\d{1,3}(\.\d{1,3}){3}$' -or
        ![Net.IPAddress]::TryParse($Value, [ref]$ip) -or $ip.ToString() -cne $Value) {
        throw "Enter a full IPv4 address such as 192.168.1.100."
    }
    $bytes = $ip.GetAddressBytes()
    [Array]::Reverse($bytes)
    return [int64][BitConverter]::ToUInt32($bytes, 0)
}

function Confirm-AttendanceAddress($Network, [string] $Target) {
    $targetNumber = Get-IPv4Number $Target
    $currentNumber = Get-IPv4Number $Network.Address
    $hostMask = (1L -shl (32 - $Network.Prefix)) - 1
    $networkNumber = $currentNumber -band (4294967295L - $hostMask)
    if ($Target -eq $Network.Router -or $targetNumber -le $networkNumber -or
        $targetNumber -ge ($networkNumber + $hostMask) -or
        $Target -notmatch '^(10\.|172\.(1[6-9]|2[0-9]|3[01])\.|192\.168\.)') {
        throw "$Target must be a usable private address on $($Network.Address)/$($Network.Prefix), distinct from router $($Network.Router)."
    }
}

function Test-AttendanceReservation($Network, [string] $Target, [string] $ExpectedMac) {
    return ($Network.Address -eq $Target -and (!$Network.Mac -or $Network.Mac -eq $ExpectedMac))
}

function Get-NodePath {
    $node = (Get-Command node.exe -ErrorAction SilentlyContinue).Source
    if (!$node) { throw 'Install Node.js 20 or later, then reopen this launcher.' }
    return $node
}

function Test-LocalHttp([string] $Uri) {
    try { return (Invoke-WebRequest -UseBasicParsing -Uri $Uri -TimeoutSec 3).StatusCode -eq 200 }
    catch { return $false }
}

function Wait-LocalHttp([string] $Uri, [Diagnostics.Process] $Process, [string] $Service) {
    for ($i = 0; $i -lt 24; $i++) {
        if ($Process.HasExited) { break }
        if (Test-LocalHttp $Uri) { return }
        Start-Sleep -Milliseconds 500
    }
    throw "$Service did not start. See the logs in $state."
}

function Start-LocalProcess([string] $Name, [string] $Executable, [string[]] $Arguments, [string] $Directory) {
    $quoted = @($Arguments | ForEach-Object { '"' + $_ + '"' })
    return Start-Process -FilePath $Executable -ArgumentList $quoted -WorkingDirectory $Directory `
        -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $state "$Name.log") `
        -RedirectStandardError (Join-Path $state "$Name-error.log")
}

function Start-AttendanceServices([string] $Node, $Settings) {
    if (!(Test-LocalHttp "$backend/api/ready")) {
        $directory = Join-Path $root 'backend/pocketbase'
        $executable = Join-Path $directory '.runtime/pocketbase.exe'
        if (!(Test-Path -LiteralPath $executable)) {
            throw 'Install PocketBase with backend/pocketbase/setup.ps1 once or start your existing instance on port 8090.'
        }
        $database = $Settings.dataDirectory
        if (!(Test-Path -LiteralPath (Join-Path $database 'data.db'))) {
            throw "No existing PocketBase database at $database. Run setup with -DataDirectory pointing to the existing data folder, or first initialize the project."
        }
        $process = Start-LocalProcess 'pocketbase' $executable @(
            'serve', '--http=127.0.0.1:8090', "--dir=$database", '--hooksDir=pb_hooks',
            '--migrationsDir=pb_migrations', '--dev=false'
        ) $directory
        Wait-LocalHttp "$backend/api/ready" $process 'PocketBase'
    }
    Write-Host "PocketBase is ready on $backend."

    if (!(Test-LocalHttp "$portal/login")) {
        $frontend = Join-Path $root 'frontend'
        $vite = Join-Path $frontend 'node_modules/vite/bin/vite.js'
        if (!(Test-Path -LiteralPath $vite)) { throw 'Run npm ci in the frontend folder once to install the portal.' }
        $previous = $env:ATTENDANCE_DEV_POCKETBASE
        try {
            $env:ATTENDANCE_DEV_POCKETBASE = $backend
            $process = Start-LocalProcess 'portal' $Node @($vite, '--host', '127.0.0.1', '--port', '3000', '--strictPort') $frontend
        } finally {
            $env:ATTENDANCE_DEV_POCKETBASE = $previous
        }
        Wait-LocalHttp "$portal/login" $process 'The portal'
    }
    if (!(Test-LocalHttp "$portal/api/ready")) { throw 'The portal on port 3000 cannot reach PocketBase.' }
    Write-Host "Portal is ready at $portal/login."
}

function Get-PlainSecret([string] $Prompt) {
    $secret = Read-Host $Prompt -AsSecureString
    try { return [Net.NetworkCredential]::new('', $secret).Password }
    finally { $secret.Dispose() }
}

function Test-TerminalToken([string] $Token) {
    if ($Token -notmatch '^[!-~]{32,256}$') { return $false }
    try {
        $response = Invoke-RestMethod -Uri "$backend/api/device/v1/session/current" -TimeoutSec 5 `
            -Headers @{Authorization = "Bearer $Token"}
        return $response.status -eq 'ok'
    } catch { return $false }
}

function New-TerminalToken {
    $room = (Read-Host 'Room code from the portal').Trim()
    $email = Read-Host 'Portal administrator email'
    $password = Get-PlainSecret 'Portal administrator password'
    $body = @{role='admin'; email=$email; password=$password} | ConvertTo-Json -Compress
    try {
        $login = Invoke-WebRequest -Uri "$portal/api/custom/auth/browser/login" -Method Post -Headers @{Origin=$portal} `
            -ContentType 'application/json' -Body $body -TimeoutSec 10 -UseBasicParsing
    } catch { throw 'Portal admin login failed. Verify the login at http://127.0.0.1:3000/login and retry.' }
    finally { $body = $null; $password = $null }

    $cookie = [regex]::Match(($login.Headers['Set-Cookie'] -join '; '), '__Host-attendance=at_[A-Za-z0-9]{64}').Value
    $csrf = ($login.Content | ConvertFrom-Json).csrf
    if (!$cookie -or !$csrf) { throw 'Portal admin login did not return a usable browser session.' }
    $session = New-Object Microsoft.PowerShell.Commands.WebRequestSession
    $session.Cookies.SetCookies([uri]$portal, $cookie)
    $options = @{Headers=@{Origin=$portal; 'X-Attendance-CSRF'=$csrf}; WebSession=$session; TimeoutSec=10}
    try {
        $page = 1
        do {
            $results = (Invoke-RestMethod @options -Uri "$portal/api/custom/admin/records/rooms?page=$page&perPage=100").data
            $record = $results.items | Where-Object { $_.room_code -eq $room } | Select-Object -First 1
            $page++
        } while (!$record -and $page -le $results.totalPages)
        if (!$record) { throw "Room '$room' was not found. Create it in the portal and retry." }
        $body = @{room_id=$record.id; label='ESP32 attendance terminal'} | ConvertTo-Json -Compress
        $device = (Invoke-RestMethod @options -Uri "$portal/api/custom/admin/devices" -Method Post `
            -ContentType 'application/json' -Body $body).data
        if (!(Test-TerminalToken $device.device_token)) {
            $null = Invoke-RestMethod @options -Uri "$portal/api/custom/admin/devices/$($device.device_id)/revoke" -Method Post
            throw 'The newly issued terminal token failed the PocketBase room state check.'
        }
        return $device.device_token
    } finally {
        try { $null = Invoke-RestMethod @options -Uri "$portal/api/custom/auth/browser/logout" -Method Post }
        catch { Write-Warning 'The temporary portal session could not be logged out.' }
    }
}

function Initialize-AttendanceCertificate([string] $Target) {
    $ca = Join-Path $state 'ca.pem'
    $caKey = Join-Path $state 'ca-key.pem'
    $key = Join-Path $state 'server-key.pem'
    $cert = Join-Path $state 'server.pem'
    $openssl = (Get-Command openssl.exe -ErrorAction SilentlyContinue).Source
    if (!$openssl) { $openssl = Join-Path $env:ProgramFiles 'Git/usr/bin/openssl.exe' }
    if (!(Test-Path -LiteralPath $openssl)) { throw 'Install Git for Windows or put OpenSSL on PATH.' }

    if ((Test-Path -LiteralPath $ca) -and (Test-Path -LiteralPath $key) -and (Test-Path -LiteralPath $cert)) {
        & $openssl verify -CAfile $ca -verify_ip $Target $cert
        if ($LASTEXITCODE -eq 0) { return }
    }
    $opensslConfig = Join-Path $state 'openssl.cnf'
    $extension = Join-Path $state 'server.ext'
    $request = Join-Path $state 'server.csr'
    [IO.File]::WriteAllLines($opensslConfig, [string[]]@('[req]', 'distinguished_name = dn', '[dn]'))
    [IO.File]::WriteAllLines($extension, [string[]]@(
        'basicConstraints=critical,CA:FALSE', 'keyUsage=critical,digitalSignature,keyEncipherment',
        'extendedKeyUsage=serverAuth', "subjectAltName=IP:$Target"
    ))
    if (!(Test-Path -LiteralPath $ca) -or !(Test-Path -LiteralPath $caKey)) {
        & $openssl req -config $opensslConfig -x509 -newkey rsa:2048 -nodes -days 3650 -sha256 -subj '/CN=Attendance LAN CA' `
            -addext 'basicConstraints=critical,CA:TRUE,pathlen:0' -addext 'keyUsage=critical,keyCertSign,cRLSign' -keyout $caKey -out $ca
        if ($LASTEXITCODE) { throw 'Could not generate the local signing certificate.' }
    }
    $previousKey = Test-Path -LiteralPath $key
    $keyArguments = if ($previousKey) { @('-key', $key) } else { @('-newkey', 'rsa:2048', '-nodes', '-keyout', $key) }
    & $openssl req -config $opensslConfig -new @keyArguments -subj "/CN=$Target" -out $request
    if ($LASTEXITCODE) { throw 'Could not generate the gateway key.' }
    & $openssl x509 -req -in $request -CA $ca -CAkey $caKey -CAcreateserial -out $cert -days 730 -sha256 -extfile $extension
    if ($LASTEXITCODE) { throw 'Could not sign the gateway certificate.' }
    & $openssl verify -CAfile $ca -verify_ip $Target $cert
    if ($LASTEXITCODE) { throw 'The generated gateway certificate failed verification.' }
}

function Start-AttendanceGateway([string] $Node, [string] $Target) {
    $gateway = Join-Path $PSScriptRoot 'gateway.mjs'
    $probe = Start-LocalProcess 'gateway-probe' $Node @($gateway, 'check', $Target, $state) $PSScriptRoot
    $probe.WaitForExit()
    if ($probe.ExitCode -eq 0) {
        Write-Host "Reusing the existing gateway. $(Get-Content -LiteralPath (Join-Path $state 'gateway-probe.log') -Raw)"
        return
    }
    $probeLog = Join-Path $state 'gateway-probe-error.log'
    $diagnostic = Get-Content -LiteralPath $probeLog -Raw
    $process = Start-LocalProcess 'gateway' $Node @($gateway, 'serve', $Target, $state) $PSScriptRoot
    for ($i = 0; $i -lt 8; $i++) {
        if ($process.HasExited) {
            $detail = Get-Content -LiteralPath (Join-Path $state 'gateway-error.log') -Raw
            throw "The gateway could not bind TCP 8450/8451. If an older gateway uses either port, stop it and retry. $detail Earlier probe result: $diagnostic"
        }
        Start-Sleep -Milliseconds 300
        $probe = Start-LocalProcess 'gateway-probe' $Node @($gateway, 'check', $Target, $state) $PSScriptRoot
        $probe.WaitForExit()
        if ($probe.ExitCode -eq 0) {
            Write-Host (Get-Content (Join-Path $state 'gateway-probe.log') -Raw)
            return
        }
        $diagnostic = Get-Content -LiteralPath $probeLog -Raw
    }
    Stop-Process -InputObject $process -ErrorAction SilentlyContinue
    throw "Gateway startup verification failed. $diagnostic"
}

function ConvertTo-CppString([string] $Value) {
    $escaped = [Text.Encoding]::UTF8.GetBytes($Value) | ForEach-Object { '\x' + $_.ToString('X2') }
    return '"' + ($escaped -join '') + '"'
}

function Write-TerminalSketch([string] $Target, [string] $Token, [string] $WifiPassword) {
    $folder = Join-Path $state $sketchName
    $null = New-Item -ItemType Directory -Force -Path $folder
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot "$sketchName/$sketchName.ino") -Destination $folder -Force
    $ca = [IO.File]::ReadAllText((Join-Path $state 'ca.pem')).Trim()
    $header = @"
#pragma once
namespace TerminalConfig {
constexpr char WifiSsid[] = $(ConvertTo-CppString $ssid);
constexpr char WifiPassword[] = $(ConvertTo-CppString $WifiPassword);
constexpr char ApiOrigin[] = "https://${Target}:8450";
constexpr char ClockOrigin[] = "http://${Target}:8451";
constexpr char DeviceToken[] = $(ConvertTo-CppString $Token);
constexpr char RootCaPem[] = R"PEM($ca
)PEM";
constexpr unsigned char LcdAddress = 0x27;
constexpr bool SerialDiagnostics = true;
} // namespace TerminalConfig
"@
    [IO.File]::WriteAllText((Join-Path $folder 'terminal_config.h'), $header, $utf8)
    return (Join-Path $folder "$sketchName.ino")
}

try {
    $node = Get-NodePath
    $network = Get-AttendanceNetwork
    $settings = if (Test-Path -LiteralPath $settingsFile) {
        Get-Content -LiteralPath $settingsFile -Raw | ConvertFrom-Json
    } else { $null }

    if ($Mode -eq 'Firewall') {
        Confirm-AttendanceAddress $network $Address
        if ($network.Address -ne $Address -or $network.Category -ne 'Private') {
            throw 'The reserved address must be active on the tedata Private Wi-Fi profile.'
        }
        $rule = 'AttendanceTerminal-Tedata-Tcp'
        if (Get-NetFirewallRule -Name $rule -ErrorAction SilentlyContinue) {
            Set-NetFirewallRule -Name $rule -Enabled True -Action Allow -Direction Inbound -Profile Private `
                -Program $node -InterfaceAlias $network.Adapter -LocalAddress $network.Address -RemoteAddress LocalSubnet `
                -Protocol TCP -LocalPort 8450,8451 -EdgeTraversalPolicy Block | Out-Null
        } else {
            New-NetFirewallRule -Name $rule -DisplayName 'Attendance terminal (tedata)' -Enabled True `
                -Action Allow -Direction Inbound -Profile Private -Program $node -InterfaceAlias $network.Adapter `
                -LocalAddress $network.Address -RemoteAddress LocalSubnet -Protocol TCP -LocalPort 8450,8451 `
                -EdgeTraversalPolicy Block | Out-Null
        }
        exit 0
    }

    if ($Mode -eq 'Start') {
        if (!$settings -or !(Test-Path -LiteralPath $tokenFile)) { throw 'Run Setup-Attendance.cmd first.' }
        if (!(Test-AttendanceReservation $network $settings.address $settings.mac)) {
            throw "DHCP gave this Wi-Fi adapter $($network.Address). Expected $($settings.address) for $($settings.mac). Check the router reservation and Windows per-network random MAC setting."
        }
        if ($network.Category -ne 'Private') { throw 'Set the trusted tedata Wi-Fi profile to Private in Windows Settings.' }
        Start-AttendanceServices $node $settings
        Start-AttendanceGateway $node $settings.address
        Write-Host 'If the terminal still reports Clock unreachable, check that it is on tedata and the router allows Wi-Fi devices to talk to each other.'
        exit 0
    }

    if (!$PSBoundParameters.ContainsKey('Address') -and $settings) { $Address = $settings.address }
    Confirm-AttendanceAddress $network $Address
    if ($network.Category -ne 'Private') {
        throw 'For the trusted tedata network, set its Windows Wi-Fi network profile to Private. Then rerun setup.'
    }
    Write-Host "Connected to $ssid on $($network.Adapter)."
    Write-Host 'Turn off Random hardware addresses for tedata before making the reservation. If the MAC changes, rerun setup to see the new one.'
    Write-Host "Router $($network.Router) | laptop $($network.Address)/$($network.Prefix)"
    $reservationMac = $network.Mac
    if (!$reservationMac) {
        Write-Host "Windows did not report the MAC. In the router's connected devices or DHCP leases page, find this laptop at $($network.Address)."
        $reservationMac = ConvertTo-AttendanceMac (Read-Host 'Enter the MAC shown for that laptop')
        if (!$reservationMac) { throw 'Enter a valid laptop MAC address, such as 02:12:34:56:78:9A, and rerun setup.' }
    }
    Write-Host "In the router DHCP settings, reserve $Address for $reservationMac. Check leases and reservations before saving."
    $null = Read-Host 'Press Enter after the reservation has been saved, or press Ctrl+C to cancel'
    if ($network.Address -ne $Address) {
        Write-Host "Renewing DHCP on $($network.Adapter)..."
        $null = & ipconfig.exe /renew $network.Adapter
    }
    $newNetwork = Get-AttendanceNetwork
    if ($newNetwork.Address -ne $Address) {
        Write-Host "Windows still has $($newNetwork.Address). Verify the reservation, disconnect from tedata, and reconnect."
        $null = Read-Host 'Press Enter once Wi-Fi has reconnected, or press Ctrl+C to cancel'
        $newNetwork = Get-AttendanceNetwork
    }
    if (!(Test-AttendanceReservation $newNetwork $Address $reservationMac)) {
        throw "Windows currently has $($newNetwork.Address). Confirm the router saved $Address for $reservationMac and that tedata is using the same Wi-Fi MAC."
    }

    if (!$DataDirectory) {
        $DataDirectory = if ($settings.dataDirectory) { $settings.dataDirectory } else { Join-Path $root 'backend/pocketbase/pb_data' }
    }
    $settings = @{address=$Address; mac=$reservationMac; dataDirectory=[IO.Path]::GetFullPath($DataDirectory)}
    $null = New-Item -ItemType Directory -Path $state -Force
    Start-AttendanceServices $node $settings
    Initialize-AttendanceCertificate $Address
    $token = if (Test-Path -LiteralPath $tokenFile) { [IO.File]::ReadAllText($tokenFile).Trim() } else { '' }
    if (!(Test-TerminalToken $token)) {
        $token = Get-PlainSecret 'Existing terminal device token, or Enter to provision one in the portal'
        if (!$token) { $token = New-TerminalToken }
        if (!(Test-TerminalToken $token)) { throw 'PocketBase rejected that token. Use an active token for the RFID terminal room.' }
        [IO.File]::WriteAllText($tokenFile, $token, $utf8)
    }
    $wifiPassword = Get-PlainSecret "Wi-Fi password for $ssid"
    $wifiBytes = [Text.Encoding]::UTF8.GetByteCount($wifiPassword)
    if ($wifiBytes -lt 8 -or ($wifiBytes -gt 63 -and $wifiPassword -notmatch '^[a-fA-F0-9]{64}$')) {
        throw 'Enter the WPA Wi-Fi password (8 to 63 bytes or a 64-digit hexadecimal key).'
    }
    $sketch = Write-TerminalSketch $Address $token $wifiPassword
    $wifiPassword = $null

    Write-Host 'Approve the Windows prompt to allow the two local gateway ports on tedata.'
    $powershell = Join-Path $env:SystemRoot 'System32/WindowsPowerShell/v1.0/powershell.exe'
    $elevated = Start-Process -FilePath $powershell -Verb RunAs -WindowStyle Hidden -Wait -PassThru -ArgumentList @(
        '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ('"' + $PSCommandPath + '"'), '-Mode', 'Firewall', '-Address', $Address
    )
    if ($elevated.ExitCode -ne 0) { throw 'Windows could not configure the attendance firewall rule.' }
    Start-AttendanceGateway $node $Address
    [IO.File]::WriteAllText($settingsFile, ($settings | ConvertTo-Json), $utf8)
    Write-Host ''
    Write-Host "Open this sketch in Arduino IDE and upload it once: $sketch"
    Write-Host 'For daily use, double-click Start-Attendance.cmd.'
} catch {
    Write-Host $_.Exception.Message -ForegroundColor Red
    exit 1
}
