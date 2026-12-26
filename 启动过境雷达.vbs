Option Explicit
' OrbitPass silent launcher (double-click to start the desktop widget)
Dim fso, sh, base
Set fso = CreateObject("Scripting.FileSystemObject")
base = fso.GetParentFolderName(WScript.ScriptFullName)
Set sh = CreateObject("WScript.Shell")
' Run the batch launcher with a hidden console; it clears inherited Electron
' environment flags and starts the widget GUI.
sh.Run "cmd.exe /c """ & base & "\Start-OrbitPass.bat""", 0, False
