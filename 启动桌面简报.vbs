Option Explicit
Dim sh, fso, wmi, procs, p, cmd, base, exe, marker
Set sh = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
base = fso.GetParentFolderName(WScript.ScriptFullName)
exe = base & "\node_modules\electron\dist\electron.exe"
If Not fso.FileExists(exe) Then
  MsgBox "Electron runtime missing. Run npm install in: " & base, 48, "Desk Brief"
  WScript.Quit 1
End If
On Error Resume Next
sh.Environment("PROCESS").Remove("ELECTRON_RUN_AS_NODE")
On Error GoTo 0
marker = LCase(base)
Set wmi = GetObject("winmgmts:\\.\root\cimv2")
Set procs = wmi.ExecQuery("SELECT ProcessId,CommandLine FROM Win32_Process WHERE Name='electron.exe'")
For Each p In procs
  cmd = LCase("" & p.CommandLine)
  If InStr(cmd, marker) > 0 And InStr(cmd, "--type=") = 0 Then
    sh.Run "taskkill /PID " & p.ProcessId & " /T /F", 0, True
  End If
Next
WScript.Sleep 350
sh.CurrentDirectory = base
sh.Run """" & exe & """ """ & base & """", 1, False
