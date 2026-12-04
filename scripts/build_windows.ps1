$ErrorActionPreference = "Stop"

$Root = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
Set-Location $Root

Write-Output "[1/4] Installing desktop packaging dependencies..."
& "$Root\.venv\Scripts\pip.exe" install -r "$Root\requirements-desktop.txt"
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

Write-Output "[2/4] Building PyInstaller bundle..."
& "$Root\.venv\Scripts\pyinstaller.exe" --noconfirm --clean "$Root\installer\iOSLocationSpoofer.spec"
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

$ExePath = Join-Path $Root "dist\iOSLocationSpoofer\iOSLocationSpoofer.exe"
if (-not (Test-Path $ExePath)) {
    throw "Missing built executable: $ExePath"
}

Write-Output "[3/4] Running frozen executable self-test..."
$SelfTestOut = Join-Path $env:TEMP ("ios_spoofer_selftest_" + [Guid]::NewGuid().ToString("N") + ".txt")
$psi = New-Object System.Diagnostics.ProcessStartInfo
$psi.FileName = $ExePath
$psi.Arguments = "--self-test --self-test-out `"$SelfTestOut`""
$psi.UseShellExecute = $false
$psi.CreateNoWindow = $true
$proc = [System.Diagnostics.Process]::Start($psi)
if (-not $proc.WaitForExit(30000)) {
    $proc.Kill()
    throw "Frozen --self-test timed out after 30s"
}
$SelfTestText = if (Test-Path $SelfTestOut) { (Get-Content $SelfTestOut -Raw).Trim() } else { "<no output>" }
Remove-Item $SelfTestOut -Force -ErrorAction SilentlyContinue
if ($proc.ExitCode -ne 0 -or $SelfTestText -ne "SELF_TEST_OK") {
    throw "Frozen --self-test failed (exit=$($proc.ExitCode)): $SelfTestText"
}
Write-Output "Frozen self-test: $SelfTestText"

Write-Output "[4/4] Checking Inno Setup 6..."
$Iscc = @(
    "C:\Program Files (x86)\Inno Setup 6\ISCC.exe",
    "C:\Program Files\Inno Setup 6\ISCC.exe"
) | Where-Object { Test-Path $_ } | Select-Object -First 1

if ($Iscc) {
    & $Iscc "$Root\installer\installer.iss"
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    Write-Output "Built installer: $Root\dist\iOSLocationSpoofer-Setup.exe"
} else {
    Write-Output "Inno Setup 6 (ISCC.exe) chua cai tren may; da bo qua buoc tao Setup.exe (installer\installer.iss da san sang)."
}

