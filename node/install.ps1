# Waffles: install it on this Windows computer.
#   irm https://waffles.to/install.ps1 | iex
#   & ([scriptblock]::Create((irm https://waffles.to/install.ps1))) -DryRun
#
# Puts `waffles` in %USERPROFILE%\.yapping\bin (and on your PATH), signs you in,
# then starts it, now and at every login (a "Waffles" entry in Task Manager >
# Startup apps; no administrator needed). Then adds Waffles to Claude Code if
# Claude Code is here. Running this again updates it in place.
#
# WhatsApp on Windows is activity only: who wrote, when and in which chat, read
# from WhatsApp for Windows' own files; not the words, which WhatsApp encrypts
# there. Waffles never links a device and never sends to WhatsApp.
#
#   -DryRun      say what it would do, change nothing      (YAP_DRY_RUN=1)
#   -NoService   don't start it now or at login             (YAP_NO_SERVICE=1)
#   -NoLogin     don't sign in now                          (YAP_NO_LOGIN=1)
#   -NoClaude    don't add Waffles to Claude Code           (YAP_NO_CLAUDE=1)
#   -NoOpen      don't open your chats at the end           (YAP_NO_OPEN=1)
#   -Uninstall   stop it and remove the program; keeps your keys and messages
#
# With `irm … | iex` there are no switches: set the environment variables
# instead ($env:YAP_DRY_RUN = 1). YAP_SERVER (default https://waffles.to),
# YAP_HOME (default %USERPROFILE%\.yapping).
#
# Works in Windows PowerShell 5.1 (built in) and PowerShell 7.
param(
  [switch]$DryRun,
  [switch]$NoService,
  [switch]$NoLogin,
  [switch]$NoClaude,
  [switch]$NoOpen,
  [switch]$Uninstall
)

function Install-Yapping {
  param([bool]$Dry, [bool]$NoService, [bool]$NoLogin, [bool]$NoClaude, [bool]$NoOpen, [bool]$Uninstall)
  # Not 'Stop': Windows PowerShell 5.1 turns anything a program writes to stderr
  # into a terminating error then. The steps that must succeed say so themselves.
  $ErrorActionPreference = 'Continue'
  $ProgressPreference = 'SilentlyContinue' # Invoke-WebRequest is many times slower with its progress bar

  $Base = if ($env:YAP_SERVER) { $env:YAP_SERVER.TrimEnd('/') } else { 'https://waffles.to' }
  # Before waffles.to answers everywhere, fall back to the old address (the same server).
  if (-not $env:YAP_SERVER) {
    try { Invoke-WebRequest -UseBasicParsing -TimeoutSec 8 "$Base/healthz" | Out-Null }
    catch { $Base = 'https://yap.luqmaan.dev' } # codemod:keep (downloads only: the node falls back by itself and moves to waffles.to once it answers; YAP_SERVER would pin this install)
  }
  $Dir = if ($env:YAP_HOME) { $env:YAP_HOME.TrimEnd('\', '/') } else { Join-Path $env:USERPROFILE '.yapping' }
  $Bin = Join-Path $Dir 'bin'
  $Yap = Join-Path $Bin 'yap.exe'
  # The command is waffles: a shim beside yap.exe, which keeps its name (the
  # login entry and older Claude Code setups point at it), so yap still works.
  $Waffles = Join-Path $Bin 'waffles.cmd'
  $ClaudeLine = "claude mcp add -s user waffles `"$Yap`" mcp"

  function Say([string]$s = '') { Write-Host $s }
  # Run a step, or in a dry run just say it.
  function Step([string]$what, [scriptblock]$do) {
    if ($Dry) { Say "  would $what" } else { & $do }
  }
  # yap itself. YAP_HOME and YAP_SERVER, when set, are already in its environment.
  function Yap { & $Yap @args }
  # Claude Code's own program (claude.exe or npm's claude.cmd), not a PowerShell shim.
  function Find-Claude {
    $c = Get-Command claude -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($c) { $c.Source } else { $null }
  }
  # The user's PATH (not the machine's), with or without our folder.
  function Set-UserPath([bool]$add) {
    $now = [Environment]::GetEnvironmentVariable('Path', 'User')
    $parts = @(if ($now) { $now -split ';' | Where-Object { $_ -and ($_.TrimEnd('\') -ne $Bin) } })
    if ($add) { $parts += $Bin }
    $next = $parts -join ';'
    if ($next -ne $now) {
      $what = if ($add) { "add $Bin to your PATH" } else { "take $Bin off your PATH" }
      Step $what { [Environment]::SetEnvironmentVariable('Path', $next, 'User') }
    }
    if ($add -and (($env:Path -split ';') -notcontains $Bin)) { $env:Path = "$env:Path;$Bin" }
  }

  if ([Environment]::OSVersion.Platform -ne 'Win32NT') { Say 'This installer is for Windows. On a Mac or Linux: curl -fsSL https://waffles.to/install.sh | sh'; return }
  $Arch = $env:PROCESSOR_ARCHITECTURE
  if ($env:PROCESSOR_ARCHITEW6432) { $Arch = $env:PROCESSOR_ARCHITEW6432 }
  if ($Arch -notin @('AMD64', 'ARM64')) { Say "Sorry, Waffles needs 64-bit Windows (this is $Arch)."; return }
  $Build = [Environment]::OSVersion.Version.Build
  if ($Build -lt 17763) { Say "Sorry, Waffles needs Windows 10 (version 1809) or later."; return }
  if ($Arch -eq 'ARM64' -and $Build -lt 22000) { Say 'On Windows on Arm, Waffles needs Windows 11 (it runs the x64 build).'; return }

  # ── Uninstall ───────────────────────────────────────────────────────────
  if ($Uninstall) {
    Say 'Removing Waffles from this computer...'
    if (Test-Path $Yap) { Step "run: waffles service uninstall" { Yap service uninstall | Out-Null } }
    $claude = Find-Claude
    if ($claude) {
      foreach ($name in @('waffles', 'yapping')) { # codemod:keep (added as yapping before the rename)
        $entry = (& $claude mcp get $name 2>$null) -join "`n"
        if ($entry -and ($entry.Contains($Yap) -or $entry.Contains($Waffles))) {
          Step 'remove Waffles from Claude Code' { & $claude mcp remove -s user $name 2>$null | Out-Null }
          Say 'Removed Waffles from Claude Code.'
        }
      }
    }
    foreach ($f in @('yap.exe', 'waffles.cmd', 'yapd.exe', 'WafflesApp.exe', 'WafflesApp.exe.config', 'Waffles-setup.exe', 'yapping.exe', 'yapping.exe.config', 'Microsoft.Web.WebView2.Core.dll', 'Microsoft.Web.WebView2.WinForms.dll', 'Microsoft.Web.WebView2.Wpf.dll', 'runtimes')) { $p = Join-Path $Bin $f; if (Test-Path $p) { Step "delete $p" { Remove-Item $p -Recurse -Force -ErrorAction SilentlyContinue } } }
    Get-ChildItem $Bin -Filter '*.old' -ErrorAction SilentlyContinue | ForEach-Object { $o = $_.FullName; Step "delete $o" { Remove-Item $o -Force -ErrorAction SilentlyContinue } }
    Set-UserPath $false
    Say ''
    Say "Removed the program. Your keys and messages are still in $Dir."
    Say "To delete those too (this can't be undone):  Remove-Item -Recurse -Force `"$Dir`""
    Say "To unlink this device from your account: $Base/account"
    return
  }

  $Was = Test-Path $Yap
  if ($Was) { Say 'Updating Waffles...' } else { Say 'Installing Waffles...' }

  # 1. Download, and check it before touching anything.
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
  $Tmp = Join-Path ([IO.Path]::GetTempPath()) ("waffles-install-" + [Guid]::NewGuid().ToString('N').Substring(0, 8))
  $New = Join-Path $Tmp 'yap.exe'
  if ($Dry) {
    Say "  would fetch: $Base/dl/waffles-windows.json (the version, and the download's SHA-256)"
    Say "  would fetch: $Base/dl/yap-windows-x64.exe and check its SHA-256"
  } else {
    New-Item -ItemType Directory -Force $Tmp | Out-Null
    try {
      # waffles-windows.json; a server from before the rename has only yapping-windows.json.
      $info = try { Invoke-RestMethod -UseBasicParsing "$Base/dl/waffles-windows.json" -ErrorAction Stop } catch { Invoke-RestMethod -UseBasicParsing "$Base/dl/yapping-windows.json" -ErrorAction Stop } # codemod:keep
      $file = $info.x64.file
      if (-not $file -or $file -match '[\\/]') { $file = 'yap-windows-x64.exe' }
      Say "  downloading Waffles $($info.version)"
      Invoke-WebRequest -UseBasicParsing "$Base/dl/$file" -OutFile $New -ErrorAction Stop
      # The tray app (WafflesApp.exe and the WebView2 parts it needs), when it is published.
      if ($info.app -and $info.app.file -and $info.app.file -notmatch '[\\/]') {
        Invoke-WebRequest -UseBasicParsing "$Base/dl/$($info.app.file)" -OutFile (Join-Path $Tmp 'app.zip') -ErrorAction Stop
      }
    } catch { Say "Couldn't download from $Base. Check your connection and try again."; Remove-Item -Recurse -Force $Tmp; return }
    $got = (Get-FileHash -Algorithm SHA256 $New).Hash.ToLower()
    $appZip = Join-Path $Tmp 'app.zip'
    $appOk = (-not (Test-Path $appZip)) -or ($info.app.sha256 -and (Get-FileHash -Algorithm SHA256 $appZip).Hash.ToLower() -eq $info.app.sha256.ToLower())
    if (-not $info.x64.sha256 -or $got -ne $info.x64.sha256.ToLower() -or -not $appOk) {
      Say "The download doesn't match its checksum, so nothing was installed. Try again in a minute."
      Remove-Item -Recurse -Force $Tmp
      return
    }
    if (Test-Path $appZip) { Expand-Archive -Path $appZip -DestinationPath (Join-Path $Tmp 'app') -Force }
  }

  try {
    # 2. Stop the copy that is running (it would hold yap.exe). Keys, sign-in
    #    and messages live in $Dir and are not touched.
    if ($Was) {
      Step 'stop Waffles while it is updated' { & $New service stop | Out-Null }
    }

    # 3. Put it in place. A yap.exe still running (Claude Code's `waffles mcp`) can be
    #    moved aside but not overwritten; the old copy goes next time.
    Step "put yap.exe in $Bin" {
      New-Item -ItemType Directory -Force $Bin -ErrorAction Stop | Out-Null
      Get-ChildItem $Bin -Filter '*.old' -ErrorAction SilentlyContinue | Remove-Item -Force -ErrorAction SilentlyContinue
      if (Test-Path $Yap) {
        $old = "$Yap.old"
        if (Test-Path $old) { $old = "$Yap.$([DateTime]::Now.Ticks).old" }
        Move-Item -Force $Yap $old -ErrorAction Stop
      }
      Move-Item -Force $New $Yap -ErrorAction Stop
      Set-Content -Path $Waffles -Value "@`"%~dp0yap.exe`" %*" -Encoding ascii -ErrorAction Stop
      # The tray app beside it: with it there, the app is what starts at login and runs the node.
      $appDir = Join-Path $Tmp 'app'
      if (Test-Path $appDir) { Copy-Item -Path (Join-Path $appDir '*') -Destination $Bin -Recurse -Force -ErrorAction Stop }
      # Before the rename the tray app was yapping.exe; WafflesApp.exe replaces it.
      if (Test-Path (Join-Path $Bin 'WafflesApp.exe')) { foreach ($o in @('yapping.exe', 'yapping.exe.config')) { $p = Join-Path $Bin $o; if (Test-Path $p) { Remove-Item -Force $p -ErrorAction SilentlyContinue; if (Test-Path $p) { Move-Item -Force $p "$p.$([DateTime]::Now.Ticks).old" -ErrorAction SilentlyContinue } } } } # codemod:keep
    }
    $App = Join-Path $Bin 'WafflesApp.exe'
    Set-UserPath $true

    # 4. Sign in first, so the first read of your chats has somewhere to go.
    $config = Join-Path $Dir 'config.json'
    $signedIn = (Test-Path $config) -and ((Get-Content -Raw $config) -match '"deviceToken"')
    if ($signedIn) {
      Say '  already signed in on this computer'
    } elseif (-not $NoLogin) {
      Say ''
      Say 'Now sign in. A browser window opens: sign in, then press "Link this computer".'
      if ($Dry) { Say '  would run: waffles login' } else {
        Yap login
        if ($LASTEXITCODE -ne 0) {
          Say ''
          Say "Sign-in didn't finish, so Waffles isn't running yet. When you're ready:"
          Say '  waffles login; waffles service install'
          return
        }
      }
    }

    # 5. Start it, now and at every login.
    if (-not $NoService) {
      if ($Dry) { Say '  would run: waffles service install   (starts Waffles now and at every login)' } else {
        Yap service install | Out-Null
        for ($i = 0; $i -lt 40; $i++) {
          $line = (Yap status 2>$null) | Where-Object { $_ -like 'Node:*' }
          if ($line -and $line -notmatch 'not running' -and $line -notmatch 'not connected') { break }
          Start-Sleep -Milliseconds 500
        }
      }
    }

    # 6. Claude Code, if it is here: add Waffles's tools, by absolute path.
    $added = ''
    $claude = if ($NoClaude) { $null } else { Find-Claude }
    if ($claude) {
      if ($Dry) { Say "  would run (unless Claude Code already has Waffles): $ClaudeLine" }
      else {
        & $claude mcp get waffles *> $null
        if ($LASTEXITCODE -ne 0) { & $claude mcp get yapping *> $null } # codemod:keep (installed before the rename)
        if ($LASTEXITCODE -eq 0) { $added = 'had' }
        else {
          & $claude mcp add -s user waffles $Yap mcp *> $null
          if ($LASTEXITCODE -eq 0) { $added = 'now' }
        }
      }
    }

    Say ''
    if ($Dry) { Say 'Dry run: nothing was changed.' }
    elseif ($Was) { Say 'Waffles is updated.' }
    else { Say 'Waffles is installed.' }
    if (-not $Dry) { Yap status 2>$null | ForEach-Object { Say "  $_" } }
    Say ''
    if (Test-Path $App) {
      Say '  Waffles   in the system tray. It runs Waffles and starts when you log in'
      Say '            (Task Manager > Startup apps: Waffles). Open it to see all your chats.'
    } else {
      Say '  It runs in the background and starts when you log in (Task Manager > Startup apps: Waffles).'
      Say '  waffles open shows your chats in the browser.'
    }
    Say '  waffles   the command (yap works too), on your PATH in new terminal windows.'
    Say ''
    Say "WhatsApp: activity only. From WhatsApp for Windows on this computer, Waffles shows who"
    Say "wrote, when and in which chat, but not the words: WhatsApp encrypts them here. It never"
    Say "links a device and never sends."
    Say ''
    switch ($added) {
      'now' {
        Say 'Claude Code: added, for every project, with'
        Say "  $ClaudeLine"
        Say 'Start a new Claude Code session and ask "what''s new in my chats?". (Undo: claude mcp remove -s user waffles)'
      }
      'had' { Say 'Claude Code already has Waffles (see: claude mcp get waffles). Nothing changed there.' }
      default {
        Say 'To use it from Claude Code, run this once:'
        Say "  $ClaudeLine"
        Say "Claude Desktop or claude.ai instead: $Base/add"
      }
    }
    # Last: the tray app, so Waffles is there to see (service install starts it too;
    # this covers the times it didn't, and updates). Only one copy ever runs.
    if (-not $NoService -and -not $NoOpen -and -not $Dry) {
      if (Test-Path $App) {
        if (-not (Get-Process -Name 'WafflesApp' -ErrorAction SilentlyContinue)) { Start-Process $App }
      } elseif (-not $Was) { Yap open | Out-Null }
    }
  } finally {
    if (Test-Path $Tmp) { Remove-Item -Recurse -Force $Tmp -ErrorAction SilentlyContinue }
  }
}

$on = { param($v) $v -and $v -ne '0' }
Install-Yapping -Dry ($DryRun -or (& $on $env:YAP_DRY_RUN)) `
  -NoService ($NoService -or (& $on $env:YAP_NO_SERVICE)) `
  -NoLogin ($NoLogin -or (& $on $env:YAP_NO_LOGIN)) `
  -NoClaude ($NoClaude -or (& $on $env:YAP_NO_CLAUDE)) `
  -NoOpen ($NoOpen -or (& $on $env:YAP_NO_OPEN)) `
  -Uninstall ([bool]$Uninstall)
