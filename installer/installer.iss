#define MyAppName "iOS Location Spoofer"
#define MyAppVersion "2.0.0"
#define MyAppPublisher "anakyl88"
#define MyAppURL "https://github.com/anakyl88/ios-location-spoofer"
#define MyAppExeName "iOSLocationSpoofer.exe"

[Setup]
AppId={{8E8D4C92-2F1E-4D12-B1AA-66C902C849A1}
AppName={#MyAppName}
AppVersion={#MyAppVersion}
AppPublisher={#MyAppPublisher}
AppPublisherURL={#MyAppURL}
DefaultDirName={autopf}\{#MyAppName}
DefaultGroupName={#MyAppName}
OutputDir=..\dist
OutputBaseFilename=iOSLocationSpoofer-Setup
Compression=lzma2
SolidCompression=yes
WizardStyle=modern
PrivilegesRequired=admin
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"
Name: "installdriver"; Description: "Cai dat Apple USB Driver (neu may chua co usbmuxd)"; GroupDescription: "Driver & Thiet bi"

[Files]
Source: "..\dist\iOSLocationSpoofer\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "..\scripts\install_apple_driver.ps1"; DestDir: "{app}\scripts"; Flags: ignoreversion

[Icons]
Name: "{group}\{#MyAppName}"; Filename: "{app}\{#MyAppExeName}"
Name: "{autodesktop}\{#MyAppName}"; Filename: "{app}\{#MyAppExeName}"; Tasks: desktopicon

[Run]
Filename: "powershell.exe"; Parameters: "-NoProfile -ExecutionPolicy Bypass -File ""{app}\scripts\install_apple_driver.ps1"""; Tasks: installdriver; StatusMsg: "Dang kiem tra & cai dat Apple USB Driver (usbmuxd)..."
Filename: "{app}\{#MyAppExeName}"; Description: "{cm:LaunchProgram,{#StringChange(MyAppName, '&', '&&')}}"; Flags: nowait postinstall skipifsilent

