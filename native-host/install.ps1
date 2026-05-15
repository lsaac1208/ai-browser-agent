$ErrorActionPreference = 'Stop'

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$hostName = 'ai_browser_agent'

Write-Host '===================================' -ForegroundColor Cyan
Write-Host ' AI Browser Agent Native Host Setup' -ForegroundColor Cyan
Write-Host '===================================' -ForegroundColor Cyan
Write-Host ''

$nodeCommand = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCommand) {
  throw 'Node.js 18+ is required. Please install it from https://nodejs.org/'
}

$nodePath = $nodeCommand.Source
$nodeVersion = (& $nodePath -v).Trim()
$nodeMajor = [int]($nodeVersion.TrimStart('v').Split('.')[0])
if ($nodeMajor -lt 18) {
  throw "Node.js version is too old: $nodeVersion. Please install Node.js 18+."
}

Write-Host "Node.js version: $nodeVersion"
Write-Host ''
Write-Host 'Installing dependencies...'

Push-Location $scriptDir
try {
  & npm install --production
  if ($LASTEXITCODE -ne 0) {
    & npm install
    if ($LASTEXITCODE -ne 0) {
      throw 'Failed to install native host dependencies.'
    }
  }
} finally {
  Pop-Location
}

Write-Host ''
$extensionId = Read-Host 'Enter your Chrome extension ID'
if ([string]::IsNullOrWhiteSpace($extensionId)) {
  throw 'Extension ID cannot be empty.'
}

$runBatPath = Join-Path $scriptDir 'run.bat'
$runBatContent = @(
  '@echo off',
  'setlocal',
  'cd /d "%~dp0"',
  ('"{0}" "%~dp0index.js"' -f $nodePath)
) -join "`r`n"
[System.IO.File]::WriteAllText($runBatPath, $runBatContent + "`r`n", [System.Text.UTF8Encoding]::new($false))

$manifestPath = Join-Path $scriptDir 'manifest.json'
$manifestObject = [ordered]@{
  name = $hostName
  description = 'AI Browser Agent Native Host - Terminal Operations'
  path = $runBatPath
  type = 'stdio'
  allowed_origins = @("chrome-extension://$extensionId/")
}
$manifestJson = $manifestObject | ConvertTo-Json -Depth 4
[System.IO.File]::WriteAllText($manifestPath, $manifestJson + "`r`n", [System.Text.UTF8Encoding]::new($false))

& reg add "HKCU\Software\Google\Chrome\NativeMessagingHosts\$hostName" /ve /t REG_SZ /d $manifestPath /f | Out-Null
& reg add "HKCU\Software\Microsoft\Edge\NativeMessagingHosts\$hostName" /ve /t REG_SZ /d $manifestPath /f | Out-Null

Write-Host ''
Write-Host '===================================' -ForegroundColor Green
Write-Host ' Setup complete' -ForegroundColor Green
Write-Host '===================================' -ForegroundColor Green
Write-Host ''
Write-Host 'Next steps:'
Write-Host '  1. Restart Chrome completely'
Write-Host '  2. Open the AI Browser Agent extension'
Write-Host '  3. Try: 执行本地命令 dir'
Write-Host ''
Write-Host "Manifest path: $manifestPath"
Write-Host "Runner path:   $runBatPath"
