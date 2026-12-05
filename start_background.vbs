Set objShell = CreateObject("WScript.Shell")
Set objFSO = CreateObject("Scripting.FileSystemObject")
strDir = objFSO.GetParentFolderName(WScript.ScriptFullName)

objShell.CurrentDirectory = strDir
objShell.Run "cmd.exe /c npm start >> """ & objFSO.BuildPath(strDir, "daemon.log") & """ 2>&1", 0, False
