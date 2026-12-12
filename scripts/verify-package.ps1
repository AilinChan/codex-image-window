$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$release = & node (Join-Path $PSScriptRoot 'check-release.mjs') | ConvertFrom-Json
if ($LASTEXITCODE -ne 0) { throw 'Release inspection failed' }
$archiveName = "codex-image-window-$($release.version).zip"
$archivePath = Join-Path $root "dist/$archiveName"
$archiveHash = (Get-FileHash -LiteralPath $archivePath -Algorithm SHA256).Hash.ToLowerInvariant()
$checksum = (Get-Content -LiteralPath "$archivePath.sha256" -Raw).Trim()
if ($checksum -ne "$archiveHash  $archiveName") { throw 'ZIP checksum mismatch' }

# .NET's ZIP reader is independent of the Node writer. Read every entry and
# compare its SHA-256 to the original, including dotfiles used by Codex.
$zip = [System.IO.Compression.ZipFile]::OpenRead($archivePath)
try {
    $expected = @($release.files | ForEach-Object { "codex-image-window/$_" })
    $actual = @($zip.Entries.FullName)
    if ($actual.Count -ne $expected.Count -or @(Compare-Object $expected $actual).Count) {
        throw 'ZIP entries differ from the runtime allowlist'
    }
    foreach ($entry in $zip.Entries) {
        $source = Join-Path $root $entry.FullName.Substring('codex-image-window/'.Length)
        $stream = $entry.Open()
        $hasher = [System.Security.Cryptography.SHA256]::Create()
        try {
            $entryHash = [Convert]::ToHexString($hasher.ComputeHash($stream)).ToLowerInvariant()
        } finally {
            $hasher.Dispose()
            $stream.Dispose()
        }
        $sourceHash = (Get-FileHash -LiteralPath $source -Algorithm SHA256).Hash.ToLowerInvariant()
        if ($entryHash -ne $sourceHash) { throw "ZIP content differs: $($entry.FullName)" }
    }
} finally {
    $zip.Dispose()
}
[pscustomobject]@{ files = $expected.Count; bytes = (Get-Item -LiteralPath $archivePath).Length; sha256 = $archiveHash; verified = $true } | ConvertTo-Json
