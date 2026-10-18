; 晚间新闻 Inno Setup 安装脚本
; 前置：npm run build && npx electron-builder --win --x64 --dir   （产出 release\win-unpacked）
; 编译："C:\...\Inno Setup 6\ISCC.exe" build\installer.iss
; 版本需与 package.json 保持一致，升级时同步修改 MyAppVersion

#define MyAppName "晚间新闻"
#define MyAppVersion "0.1.0"
#define MyAppExeName "晚间新闻.exe"
#define MyAppPublisher "local"

[Setup]
; 固定 AppId：保证升级安装识别为同一应用（勿改）
AppId={{5F3A9C2D-8E4B-4A77-B1C6-2E9D5F7A8B31}
AppName={#MyAppName}
AppVersion={#MyAppVersion}
AppPublisher={#MyAppPublisher}
; 当前用户安装（无需管理员），装到 %LOCALAPPDATA%\Programs\晚间新闻
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
DefaultDirName={autopf}\{#MyAppName}
DefaultGroupName={#MyAppName}
DisableProgramGroupPage=yes
DisableWelcomePage=no
OutputDir=..\release
OutputBaseFilename={#MyAppName}-Setup-{#MyAppVersion}-inno
Compression=lzma2/normal
SolidCompression=yes
WizardStyle=modern
UninstallDisplayIcon={app}\{#MyAppExeName}
; electron-builder --dir 会顺带生成 icon.ico（存在则用作安装器图标）
#define SetupIcon "..\release\.icon-ico\icon.ico"
#if FileExists(SetupIcon)
SetupIconFile={#SetupIcon}
#endif

[Languages]
; 中文语言包（非官方内置，已下载到本目录；缺失时回退英文）
#if FileExists("Chinese.isl")
Name: "chinese"; MessagesFile: "Chinese.isl"
#else
Name: "english"; MessagesFile: "compiler:Default.isl"
#endif

[Tasks]
Name: "desktopicon"; Description: "创建桌面快捷方式"; GroupDescription: "附加任务:"

[Files]
Source: "..\release\win-unpacked\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{group}\{#MyAppName}"; Filename: "{app}\{#MyAppExeName}"
Name: "{group}\卸载 {#MyAppName}"; Filename: "{uninstallexe}"
Name: "{autodesktop}\{#MyAppName}"; Filename: "{app}\{#MyAppExeName}"; Tasks: desktopicon

[Run]
Filename: "{app}\{#MyAppExeName}"; Description: "立即运行 {#MyAppName}"; Flags: nowait postinstall skipifsilent
