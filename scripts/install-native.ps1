# Copy private vendor DLLs into this plugin's native/ directory and verify SHA-256.
# Binaries live in the private repository; use this script to replace or repair them from a local private copy.
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$SourceDir,
    [string]$PluginDir = (Split-Path -Parent $PSScriptRoot)
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$manifestPath = Join-Path $PluginDir 'native-manifest.json'
if (-not (Test-Path -LiteralPath $manifestPath -PathType Leaf)) {
    throw "native-manifest.json not found in $PluginDir"
}
$manifest = Get-Content -LiteralPath $manifestPath -Raw | ConvertFrom-Json
$destDir = Join-Path $PluginDir 'native'
New-Item -ItemType Directory -Force -Path $destDir | Out-Null

foreach ($prop in $manifest.files.PSObject.Properties) {
    $name = $prop.Name
    $expected = ([string]$prop.Value).ToUpperInvariant()
    $src = Join-Path $SourceDir $name
    if (-not (Test-Path -LiteralPath $src -PathType Leaf)) {
        throw "Missing private asset: $src"
    }
    $actual = (Get-FileHash -LiteralPath $src -Algorithm SHA256).Hash.ToUpperInvariant()
    if ($actual -ne $expected) {
        throw "SHA-256 mismatch for $name (expected $expected, got $actual)"
    }
    $dest = Join-Path $destDir $name
    Copy-Item -LiteralPath $src -Destination $dest -Force
    $copied = (Get-FileHash -LiteralPath $dest -Algorithm SHA256).Hash.ToUpperInvariant()
    if ($copied -ne $expected) {
        throw "Copied file verification failed for $name"
    }
    Write-Output ("OK  {0}  {1}" -f $name, $expected)
}
Write-Output 'NATIVE_ASSETS_VERIFIED'
