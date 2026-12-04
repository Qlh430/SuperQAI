param(
  [Parameter(Mandatory=$true)][string]$Archive,
  [Parameter(Mandatory=$true)][string]$Inventory,
  [string]$Prefix = ''
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression.FileSystem
$expected = [System.Collections.Generic.Dictionary[string,object]]::new([StringComparer]::Ordinal)
foreach ($item in (Get-Content -LiteralPath $Inventory -Raw -Encoding UTF8 | ConvertFrom-Json)) {
  $expected.Add($Prefix + $item.path, $item)
}
$zip = [System.IO.Compression.ZipFile]::OpenRead($Archive)
$sha = [System.Security.Cryptography.SHA256]::Create()
try {
  foreach ($entry in $zip.Entries) {
    if (!$expected.ContainsKey($entry.FullName)) { throw "归档有未声明或重复文件 $($entry.FullName)" }
    $item = $expected[$entry.FullName]
    if ($entry.Length -ne $item.size) { throw "归档文件大小不同 $($entry.FullName)" }
    $stream = $entry.Open()
    try { $hash = [BitConverter]::ToString($sha.ComputeHash($stream)).Replace('-','').ToLowerInvariant() }
    finally { $stream.Dispose() }
    if ($hash -cne $item.sha256) { throw "归档文件指纹不同 $($entry.FullName)" }
    [void]$expected.Remove($entry.FullName)
  }
  if ($expected.Count) { throw "归档缺少文件 $([string]::Join(', ', $expected.Keys))" }
}
finally {
  $sha.Dispose()
  $zip.Dispose()
}
