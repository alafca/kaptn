; Installer hooks (Tauri NSIS): the install folder, where kaptn.exe is, goes on the user's PATH so
; `kaptn` works in any new terminal; the uninstaller takes it off. Only that one entry is touched,
; and the PATH stays as written (its %VARIABLES% unexpanded, REG_EXPAND_SZ).

!macro KAPTN_PATH OP
  System::Call 'Kernel32::SetEnvironmentVariable(t "KAPTN_DIR", t "$INSTDIR")i'
  System::Call 'Kernel32::SetEnvironmentVariable(t "KAPTN_PATH_OP", t "${OP}")i'
  nsExec::Exec `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "$$k = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Environment'); $$p = [string]$$k.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames); $$d = $$env:KAPTN_DIR.TrimEnd('\'); $$parts = @($$p -split ';' | Where-Object { $$_ -and $$_.TrimEnd('\') -ne $$d }); if ($$env:KAPTN_PATH_OP -eq 'add') { $$parts += $$d }; $$new = $$parts -join ';'; if ($$new -ne $$p) { $$k.SetValue('Path', $$new, [Microsoft.Win32.RegistryValueKind]::ExpandString) }"`
  Pop $0
  ; Open programs (Explorer, new terminals) read the new PATH.
  SendMessage 0xFFFF 0x1A 0 "STR:Environment" /TIMEOUT=5000
!macroend

!macro NSIS_HOOK_POSTINSTALL
  !insertmacro KAPTN_PATH add
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  !insertmacro KAPTN_PATH remove
!macroend
