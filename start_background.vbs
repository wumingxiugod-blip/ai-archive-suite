Set objShell = CreateObject("WScript.Shell")
Set objFSO = CreateObject("Scripting.FileSystemObject")
strDir = objFSO.GetParentFolderName(WScript.ScriptFullName)

strLogDir = objFSO.BuildPath(strDir, "logs")
If Not objFSO.FolderExists(strLogDir) Then
  objFSO.CreateFolder(strLogDir)
End If

objShell.CurrentDirectory = strDir
objShell.Run "cmd.exe /c npm start >> """ & objFSO.BuildPath(strLogDir, "daemon.log") & """ 2>&1", 0, False
