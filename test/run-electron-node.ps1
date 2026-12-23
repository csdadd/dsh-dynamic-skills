# Run a Node script with the installed DSH Electron runtime (ASAR-aware Node).
# Usage from a DSH shell, in the plugin directory:
#   .\test\run-electron-node.ps1 -Script "$PWD\test\host-integration.mjs"
# Requires DSH_NODE_EXECUTABLE (set in every DSH shell call).
param(
  [Parameter(Mandatory = $true)][string]$Script,
  [string[]]$ScriptArgs = @()
)
$ErrorActionPreference = 'Stop'
if (-not $env:DSH_NODE_EXECUTABLE) {
  throw 'DSH_NODE_EXECUTABLE is not set. Run this from a DSH shell.'
}
$env:ELECTRON_RUN_AS_NODE = '1'
$outFile = [System.IO.Path]::GetTempFileName()
$errFile = [System.IO.Path]::GetTempFileName()
try {
  $argList = @("`"$Script`"") + $ScriptArgs
  $proc = Start-Process -FilePath $env:DSH_NODE_EXECUTABLE -ArgumentList $argList -RedirectStandardOutput $outFile -RedirectStandardError $errFile -NoNewWindow -Wait -PassThru
  Get-Content -Raw -Encoding UTF8 $outFile
  $err = Get-Content -Raw -Encoding UTF8 $errFile
  if ($err) { [Console]::Error.Write($err) }
  exit $proc.ExitCode
} finally {
  Remove-Item -Force $outFile, $errFile -ErrorAction SilentlyContinue
}
