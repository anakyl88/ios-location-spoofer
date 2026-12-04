# Installs minimal Apple USB driver packages (AppleMobileDeviceSupport64.msi)
# from the official Apple iTunes64Setup.exe if usbmuxd is not already running.

$ErrorActionPreference = "Stop"

function Test-UsbmuxdReady {
    $svc = Get-Service -Name "Apple Mobile Device Service" -ErrorAction SilentlyContinue
    if ($svc -and $svc.Status -eq "Running") {
        return $true
    }
    try {
        $client = New-Object System.Net.Sockets.TcpClient
        $ar = $client.BeginConnect("127.0.0.1", 27015, $null, $null)
        $ok = $ar.AsyncWaitHandle.WaitOne(800, $false)
        $connected = $ok -and $client.Connected
        $client.Close()
        return $connected
    } catch {
        return $false
    }
}

if (Test-UsbmuxdReady) {
    Write-Output "Apple Mobile Device Service (usbmuxd) da san sang."
    exit 0
}

$svcExisting = Get-Service -Name "Apple Mobile Device Service" -ErrorAction SilentlyContinue
if ($svcExisting) {
    Write-Output "Dang khoi dong Apple Mobile Device Service..."
    Start-Service -Name "Apple Mobile Device Service"
    if (Test-UsbmuxdReady) {
        Write-Output "Da khoi dong thanh cong."
        exit 0
    }
}

$workDir = Join-Path $env:TEMP ("AppleDriverSetup_" + [Guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Path $workDir -Force | Out-Null

try {
    $installerExe = Join-Path $workDir "iTunes64Setup.exe"
    $extractDir = Join-Path $workDir "extracted"
    New-Item -ItemType Directory -Path $extractDir -Force | Out-Null

    Write-Output "Dang tai bo cai Apple driver chinh thuc..."
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
    Invoke-WebRequest -Uri "https://www.apple.com/itunes/download/win64" -OutFile $installerExe -UseBasicParsing

    $sevenZip = Get-Command "7z.exe" -ErrorAction SilentlyContinue
    if (-not $sevenZip -and (Test-Path "C:\Program Files\7-Zip\7z.exe")) {
        $sevenZip = @{ Source = "C:\Program Files\7-Zip\7z.exe" }
    }

    if ($sevenZip) {
        Write-Output "Dang tach rieng AppleMobileDeviceSupport64.msi..."
        & $sevenZip.Source x $installerExe "-o$extractDir" "AppleMobileDeviceSupport64.msi" "AppleApplicationSupport64.msi" -y | Out-Null
    } else {
        Write-Output "Dang giai nen goi cai dat Apple..."
        Start-Process -FilePath $installerExe -ArgumentList "/extract `"$extractDir`"" -Wait -NoNewWindow
    }

    $appSupportMsi = Join-Path $extractDir "AppleApplicationSupport64.msi"
    $mobileDeviceMsi = Join-Path $extractDir "AppleMobileDeviceSupport64.msi"

    if (-not (Test-Path $mobileDeviceMsi)) {
        throw "Khong tim thay AppleMobileDeviceSupport64.msi sau khi giai nen."
    }

    if (Test-Path $appSupportMsi) {
        Write-Output "Dang cai AppleApplicationSupport64.msi..."
        $p1 = Start-Process -FilePath "msiexec.exe" -ArgumentList "/i `"$appSupportMsi`" /qn /norestart" -Wait -PassThru
        if ($p1.ExitCode -ne 0 -and $p1.ExitCode -ne 3010) {
            Write-Warning "AppleApplicationSupport64.msi exit code: $($p1.ExitCode)"
        }
    }

    Write-Output "Dang cai AppleMobileDeviceSupport64.msi..."
    $p2 = Start-Process -FilePath "msiexec.exe" -ArgumentList "/i `"$mobileDeviceMsi`" /qn /norestart" -Wait -PassThru
    if ($p2.ExitCode -ne 0 -and $p2.ExitCode -ne 3010) {
        throw "Cai AppleMobileDeviceSupport64.msi that bai (exit code $($p2.ExitCode))."
    }

    $svcAfter = Get-Service -Name "Apple Mobile Device Service" -ErrorAction SilentlyContinue
    if ($svcAfter -and $svcAfter.Status -ne "Running") {
        Start-Service -Name "Apple Mobile Device Service"
    }

    Write-Output "Da cai xong Apple USB Driver (usbmuxd)."
} finally {
    Remove-Item -Path $workDir -Recurse -Force -ErrorAction SilentlyContinue
}

