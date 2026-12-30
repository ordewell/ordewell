; An update Ordewell started itself (src/main/updater.ts) shows the installer's
; progress, asks nothing and opens the app again. electron-builder includes this
; file by its name, and its assisted installer inserts these macros.

; Installed for the same people as before, without the page that asks for whom.
!macro customInstallMode
  ${if} ${isUpdated}
    ${if} $installMode == "all"
      StrCpy $isForceMachineInstall "1"
    ${else}
      StrCpy $isForceCurrentInstall "1"
    ${endif}
  ${endif}
!macroend

; Started here instead of by a click on the last page. A silent install starts it on its own.
!macro customInstall
  ${if} ${isUpdated}
  ${andIf} ${isForceRun}
  ${andIfNot} ${Silent}
    HideWindow
    ${StdUtils.ExecShellAsUser} $0 "$launchLink" "open" "--updated"
    !insertmacro quitSuccess
  ${endif}
!macroend
