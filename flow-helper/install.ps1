# Run in a normal PowerShell window with SUBCREW_LINK set to your own Agent link.
& {
  $ErrorActionPreference = 'Stop'
  $link = $env:SUBCREW_LINK
  Remove-Item Env:SUBCREW_LINK -ErrorAction SilentlyContinue
  if ($link -notmatch '^https://[^/@\s?#]+(?:/[^?#\s]*)?/connect/([A-Za-z0-9_-]+)$') {
    throw 'Set SUBCREW_LINK to the full HTTPS Agent link, then run this installer again.'
  }
  $headers = @{ Authorization = 'Bearer ' + $Matches[1] }
  $base = ($link -replace '/connect/[^/]+$', '') + '/api/v1/images/workers/helper'
  $chrome = @($env:ProgramFiles, ${env:ProgramFiles(x86)}, $env:LOCALAPPDATA) |
    Where-Object { $_ -and (Test-Path (Join-Path $_ 'Google\Chrome\Application\chrome.exe')) }
  if (!$chrome) { throw 'Install Google Chrome first, then run this installer again.' }
  function Find-HelperNode {
    $cmd = Get-Command node.exe -ErrorAction SilentlyContinue
    if ($cmd) {
      $major = ((& $cmd.Source --version) -replace '^v','').Split('.')[0]
      if ([int]$major -ge 20) { return $cmd.Source }
    }
  }
  $node = Find-HelperNode
  if (!$node) {
    Write-Host 'Installing Node.js LTS for this user.'
    winget install OpenJS.NodeJS.LTS --scope user
    $env:Path = [Environment]::GetEnvironmentVariable('Path','Machine') + ';' + [Environment]::GetEnvironmentVariable('Path','User')
    $node = Find-HelperNode
    if (!$node) { throw 'Install Node.js 20 or newer, open a new PowerShell window and try again.' }
  }
  $root = Join-Path $env:LOCALAPPDATA 'SubcrewFlowHelper'
  $app = Join-Path $root 'app'
  $config = Join-Path $root 'config.json'
  $id = [guid]::NewGuid().ToString('N')
  if (Test-Path $config) {
    try { $old = Get-Content -Raw -Encoding UTF8 $config | ConvertFrom-Json
      if ($old.worker_id -match '^[A-Za-z0-9_-]{8,64}$') { $id = $old.worker_id }
    } catch { Write-Host 'Repairing the helper configuration.' }
  }
  $lock = Join-Path $root 'helper.lock'
  if ((Test-Path $lock) -and (Get-Process -Id ([int](Get-Content $lock)) -ErrorAction SilentlyContinue)) {
    throw 'Close the running Subcrew Flow helper window before installing again.'
  }
  foreach ($folder in @($app, (Join-Path $root 'chrome-profile'), (Join-Path $root 'logs'))) {
    New-Item -ItemType Directory -Force -Path $folder | Out-Null
  }
  $stage = Join-Path $app ('.download-' + [guid]::NewGuid().ToString('N'))
  $utf8 = New-Object Text.UTF8Encoding($false)
  try {
    try { $manifest = Invoke-RestMethod "$base/manifest" -Headers $headers -MaximumRedirection 0 }
    catch { throw 'Could not download the helper. Check your Agent link and connection.' }
    $version = $manifest.version
    if ($manifest.name -ne 'subcrew-flow-helper' -or $version -notmatch '^\d+\.\d+\.\d+$') { throw 'Invalid helper version.' }
    foreach ($entry in $manifest.files) {
      $relative = $entry.path
      if ($relative -notmatch '^[a-z0-9_-][a-z0-9._-]*(/[a-z0-9_-][a-z0-9._-]*)*$' -or $relative -match '(^|/)node_modules(/|$)|\.(?:/|$)') { throw 'Invalid file name.' }
      $target = Join-Path $stage $relative
      New-Item -ItemType Directory -Force -Path (Split-Path $target) | Out-Null
      if (Test-Path $target) { throw 'Duplicate file.' }
      Invoke-WebRequest "$base/files/$relative" -Headers $headers -MaximumRedirection 0 -OutFile $target -UseBasicParsing
      if ((Get-Item $target).Length -ne $entry.bytes -or (Get-FileHash $target -Algorithm SHA256).Hash -ne $entry.sha256) {
        throw 'Download verification failed. The previous installation is unchanged.'
      }
    }
    if (!(Test-Path (Join-Path $stage 'helper.mjs')) -or !(Test-Path (Join-Path $stage 'worker.mjs'))) { throw 'Incomplete download.' }
    Push-Location $stage
    try {
      npm.cmd install --omit=dev --ignore-scripts --no-audit --no-fund
      if ($LASTEXITCODE) { throw 'Could not install the helper dependencies.' }
    } finally { Pop-Location }
    $dest = Join-Path $app $version
    if (Test-Path $dest) { Remove-Item -LiteralPath $dest -Recurse -Force }
    Move-Item -LiteralPath $stage -Destination $dest
    [IO.File]::WriteAllText($config, (@{link=$link; worker_id=$id; name=$env:COMPUTERNAME} | ConvertTo-Json), $utf8)
    [IO.File]::WriteAllText((Join-Path $root 'current.txt'), $version, $utf8)
    $start = Join-Path $root 'start.cjs'
    [IO.File]::WriteAllText($start, 'const v=require("node:fs").readFileSync(__dirname+"/current.txt","utf8").trim(); if(/^\d+\.\d+\.\d+$/.test(v)) import("./app/"+v+"/helper.mjs");', $utf8)
    $shell = New-Object -ComObject WScript.Shell
    foreach ($where in @('Desktop','Startup')) {
      $shortcut = $shell.CreateShortcut((Join-Path ($shell.SpecialFolders.Item($where)) 'Subcrew Flow helper.lnk'))
      $shortcut.TargetPath = $node
      $shortcut.WorkingDirectory = $root
      $shortcut.Arguments = '"' + $start + '"'
      $shortcut.Save()
    }
    Start-Process -FilePath $node -WorkingDirectory $root -ArgumentList ('"' + $start + '"')
    Write-Host 'Subcrew Flow helper installed. Keep the helper window open to receive pictures.'
  } finally { if (Test-Path $stage) { Remove-Item -LiteralPath $stage -Recurse -Force } }
}
