Set fso = CreateObject("Scripting.FileSystemObject")
Set WshShell = CreateObject("WScript.Shell")
baseDir = fso.GetParentFolderName(WScript.ScriptFullName)
pythonw = baseDir & "\.venv\Scripts\pythonw.exe"

If Not fso.FileExists(pythonw) Then
    MsgBox "請先執行一次 start_daemon.bat 完成首次環境安裝。", vbExclamation, "AI Archive Suite"
    WScript.Quit 1
End If

WshShell.CurrentDirectory = baseDir
WshShell.Run """" & pythonw & """ -m backend.run", 0, False
