; Daftar 2 — Windows installer (Workstream J).
;
; Wraps the already-verified portable folder produced by scripts/package-win.mjs.
; Nothing is rebuilt here: this script only copies AppFiles/ (a copy of
; release/Daftar 2-win32-x64) and adds shortcuts + an uninstaller.
;
; Per-user install (no admin prompt, no UAC): %LOCALAPPDATA%\Programs\Daftar 2,
; which is also where a portable-first user would put it by hand.
;
; Built with: node scripts/package-installer.mjs
;   makensis -DAPPVER=<version> -DSRCDIR=<abs path to Daftar 2-win32-x64> \
;            -DOUTFILE=<abs path to Daftar2-Setup-x64.exe> installer-win.nsi

Unicode true
!include "MUI2.nsh"
!include "FileFunc.nsh"

!ifndef APPVER
  !define APPVER "1.0.0"
!endif
!ifndef SRCDIR
  !error "SRCDIR is required (folder produced by package-win.mjs)"
!endif
!ifndef OUTFILE
  !define OUTFILE "Daftar2-Setup-x64.exe"
!endif

!define APPNAME "Daftar 2"
!define APPNAMEAR "دفتر 2"
!define PUBLISHER "Daftar"
!define APPEXE "Daftar 2.exe"
!define UNINSTKEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\Daftar2"

Name "${APPNAME}"
BrandingText "${APPNAME} — ${APPVER}"
OutFile "${OUTFILE}"
InstallDir "$LOCALAPPDATA\Programs\Daftar 2"
InstallDirRegKey HKCU "Software\Daftar\Daftar2" "InstallDir"
RequestExecutionLevel user
SetCompressor /SOLID lzma
SetCompressorDictSize 64

VIProductVersion "${APPVER}.0"
VIAddVersionKey "ProductName" "${APPNAME}"
VIAddVersionKey "FileDescription" "Daftar 2 — accounting, inventory and VAT for one company"
VIAddVersionKey "FileVersion" "${APPVER}"
VIAddVersionKey "ProductVersion" "${APPVER}"
VIAddVersionKey "CompanyName" "${PUBLISHER}"
VIAddVersionKey "LegalCopyright" "© Daftar"

!define MUI_ABORTWARNING
!define MUI_ICON "${NSISDIR}\Contrib\Graphics\Icons\modern-install.ico"
!define MUI_UNICON "${NSISDIR}\Contrib\Graphics\Icons\modern-uninstall.ico"
!define MUI_FINISHPAGE_RUN "$INSTDIR\${APPEXE}"
!define MUI_FINISHPAGE_RUN_TEXT "Open Daftar 2 now / افتح دفتر 2 الآن"
!define MUI_FINISHPAGE_SHOWREADME ""
!define MUI_FINISHPAGE_SHOWREADME_NOTCHECKED

!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH

!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES

; English first (neutral default), Arabic second — both shipped in NSIS.
!insertmacro MUI_LANGUAGE "English"
!insertmacro MUI_LANGUAGE "Arabic"

Section "Daftar 2" SecMain
  SetOutPath "$INSTDIR"
  ; The portable folder verbatim: exe, resources (app.asar + the embedded API),
  ; Electron runtime DLLs. Keep them together — the program needs all of them.
  File /r "${SRCDIR}\*.*"

  WriteRegStr HKCU "Software\Daftar\Daftar2" "InstallDir" "$INSTDIR"
  WriteRegStr HKCU "Software\Daftar\Daftar2" "Version" "${APPVER}"
  WriteRegStr HKCU "${UNINSTKEY}" "DisplayName" "${APPNAME}"
  WriteRegStr HKCU "${UNINSTKEY}" "DisplayVersion" "${APPVER}"
  WriteRegStr HKCU "${UNINSTKEY}" "Publisher" "${PUBLISHER}"
  WriteRegStr HKCU "${UNINSTKEY}" "DisplayIcon" "$INSTDIR\${APPEXE}"
  WriteRegStr HKCU "${UNINSTKEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${UNINSTKEY}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegDWORD HKCU "${UNINSTKEY}" "NoModify" 1
  WriteRegDWORD HKCU "${UNINSTKEY}" "NoRepair" 1

  WriteUninstaller "$INSTDIR\Uninstall.exe"
  ${GetSize} "$INSTDIR" "/S=0K" $0 $1 $2
  IntFmt $0 "0x%08X" $0
  WriteRegDWORD HKCU "${UNINSTKEY}" "EstimatedSize" "$0"

  CreateDirectory "$SMPROGRAMS\Daftar 2"
  CreateShortcut "$SMPROGRAMS\Daftar 2\Daftar 2.lnk" "$INSTDIR\${APPEXE}"
  CreateShortcut "$SMPROGRAMS\Daftar 2\Uninstall.lnk" "$INSTDIR\Uninstall.exe"
  CreateShortcut "$DESKTOP\Daftar 2.lnk" "$INSTDIR\${APPEXE}"
SectionEnd

Section "Uninstall"
  Delete "$DESKTOP\Daftar 2.lnk"
  Delete "$SMPROGRAMS\Daftar 2\Daftar 2.lnk"
  Delete "$SMPROGRAMS\Daftar 2\Uninstall.lnk"
  RMDir "$SMPROGRAMS\Daftar 2"

  ; Program files only. The company database lives in the app's own userData
  ; folder and is deliberately left alone so an uninstall never deletes books.
  RMDir /r "$INSTDIR\resources\app-auth"
  RMDir /r "$INSTDIR\resources"
  RMDir /r "$INSTDIR\locales"
  Delete "$INSTDIR\*.dll"
  Delete "$INSTDIR\*.pak"
  Delete "$INSTDIR\*.bin"
  Delete "$INSTDIR\*.dat"
  Delete "$INSTDIR\*.json"
  Delete "$INSTDIR\*.html"
  Delete "$INSTDIR\LICENSE"
  Delete "$INSTDIR\version"
  Delete "$INSTDIR\${APPEXE}"
  Delete "$INSTDIR\Uninstall.exe"
  RMDir "$INSTDIR"

  DeleteRegKey HKCU "${UNINSTKEY}"
  DeleteRegKey HKCU "Software\Daftar\Daftar2"
SectionEnd
