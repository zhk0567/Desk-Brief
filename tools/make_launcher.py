"""Generate assets/icon.ico and the VBS launcher (ASCII-only so it runs under any ANSI codepage)."""
from pathlib import Path

from PIL import Image

ROOT = Path(__file__).resolve().parent.parent

# Keep in sync with lib/launcher.js VBS_SOURCE (CRLF, ASCII).
VBS = (
    'Option Explicit\r\n'
    'Dim sh, fso, wmi, procs, p, cmd, base, exe, marker\r\n'
    'Set sh = CreateObject("WScript.Shell")\r\n'
    'Set fso = CreateObject("Scripting.FileSystemObject")\r\n'
    'base = fso.GetParentFolderName(WScript.ScriptFullName)\r\n'
    'exe = base & "\\node_modules\\electron\\dist\\electron.exe"\r\n'
    'If Not fso.FileExists(exe) Then\r\n'
    '  MsgBox "Electron runtime missing. Run npm install in: " & base, 48, "Desk Brief"\r\n'
    '  WScript.Quit 1\r\n'
    'End If\r\n'
    'On Error Resume Next\r\n'
    'sh.Environment("PROCESS").Remove("ELECTRON_RUN_AS_NODE")\r\n'
    'On Error GoTo 0\r\n'
    'marker = LCase(base)\r\n'
    'Set wmi = GetObject("winmgmts:\\\\.\\root\\cimv2")\r\n'
    "Set procs = wmi.ExecQuery(\"SELECT ProcessId,CommandLine FROM Win32_Process WHERE Name='electron.exe'\")\r\n"
    'For Each p In procs\r\n'
    '  cmd = LCase("" & p.CommandLine)\r\n'
    '  If InStr(cmd, marker) > 0 And InStr(cmd, "--type=") = 0 Then\r\n'
    '    sh.Run "taskkill /PID " & p.ProcessId & " /T /F", 0, True\r\n'
    '  End If\r\n'
    'Next\r\n'
    'WScript.Sleep 350\r\n'
    'sh.CurrentDirectory = base\r\n'
    'sh.Run """" & exe & """ """ & base & """", 1, False\r\n'
)


def main() -> None:
    icon = Image.open(ROOT / 'assets' / 'icon.png').convert('RGBA')
    icon.save(ROOT / 'assets' / 'icon.ico', sizes=[(256, 256), (128, 128), (64, 64), (48, 48), (32, 32), (16, 16)])
    (ROOT / '启动桌面简报.vbs').write_bytes(VBS.encode('ascii'))
    print('icon.ico', (ROOT / 'assets' / 'icon.ico').stat().st_size, 'bytes')
    print('launcher', (ROOT / '启动桌面简报.vbs').stat().st_size, 'bytes')


if __name__ == '__main__':
    main()
