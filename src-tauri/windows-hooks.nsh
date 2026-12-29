!include LogicLib.nsh

; Wait for handles to close before CheckIfAppIsRunning can shut down the app.
Var ArletUpdateWait
Var ArletUpdateResult
Var ArletUpdateSession
Var ArletUpdateCmdLine

!macro NSIS_HOOK_PREINSTALL
  ReadRegStr $0 HKLM "SOFTWARE\Microsoft\Windows NT\CurrentVersion" "CurrentBuildNumber"
  ${If} $0 == ""
    MessageBox MB_ICONSTOP|MB_OK "Arlet requires Windows 10 version 22H2 (build 19045) or newer."
    Abort
  ${EndIf}
  IntCmp $0 19045 arlet_windows_supported arlet_windows_unsupported arlet_windows_supported
  arlet_windows_unsupported:
    MessageBox MB_ICONSTOP|MB_OK "Arlet requires Windows 10 version 22H2 (build 19045) or newer."
    Abort
  arlet_windows_supported:
  ${If} $UpdateMode = 1
    StrCpy $ArletUpdateWait 0
    arlet_update_wait_loop:
      !insertmacro RestartManager_StartSession $ArletUpdateSession
      ${If} $ArletUpdateSession == ""
        Goto arlet_update_wait_done
      ${EndIf}
      !insertmacro RestartManager_RegisterFile $ArletUpdateSession "$INSTDIR\${MAINBINARYNAME}.exe"
      StrCpy $ArletUpdateResult $0
      ${If} $ArletUpdateResult = 0
        System::Call 'RSTRTMGR::RmGetList(p $ArletUpdateSession, *i .r1, *i .r2, p 0, *i .r3) i .r0'
        StrCpy $ArletUpdateResult $0
      ${EndIf}
      !insertmacro RestartManager_EndSession $ArletUpdateSession
      ${If} $ArletUpdateResult <> 234
        Goto arlet_update_wait_done
      ${EndIf}
      IntOp $ArletUpdateWait $ArletUpdateWait + 1
      ${If} $ArletUpdateWait >= 40
        Goto arlet_update_wait_done
      ${EndIf}
      Sleep 250
      Goto arlet_update_wait_loop
    arlet_update_wait_done:
  ${EndIf}
!macroend

; An update runs the old uninstaller with /UPDATE ($UpdateMode = 1); the
; startup entry stays then, since the updated app keeps the same path.
!macro NSIS_HOOK_PREUNINSTALL
  ${If} $UpdateMode <> 1
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "Arlet"
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run" "Arlet"
  ${EndIf}
!macroend

; Old versions passed their sign-in launch flag on to the updated app.
!macro NSIS_HOOK_POSTINSTALL
  ${If} $UpdateMode = 1
    ${WordReplace} "$CMDLINE" " --autostart" "" "+" $ArletUpdateCmdLine
    StrCpy $CMDLINE $ArletUpdateCmdLine
  ${EndIf}
!macroend
