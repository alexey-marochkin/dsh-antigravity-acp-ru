param([Parameter(Mandatory)][string]$Agy)
$ErrorActionPreference = 'Stop'
$pin = 'd9ed57ca40f41b2df6b063c47691c0bad0957f95b1cd8c633be6e463e90f6cd4'
if ((Get-FileHash -LiteralPath $Agy -Algorithm SHA256).Hash -ne $pin) { throw 'Wrong SHA-256' }
$root = Join-Path $env:TEMP ('agy-neg-' + [guid]::NewGuid().ToString('N'))
$stage = (New-Item -ItemType Directory -Path "$root\input" -Force).FullName
Copy-Item -LiteralPath $Agy -Destination "$stage\agy.exe"
foreach ($file in 'Guest.ps1','Analyze.ps1','Sink.cs') { Copy-Item -LiteralPath "$PSScriptRoot\$file" -Destination $stage }
if ((Get-FileHash "$stage\agy.exe").Hash -ne $pin) { throw 'Staging hash mismatch' }
$escaped = [Security.SecurityElement]::Escape($stage)
@"
<Configuration>
  <Networking>Disable</Networking><VGpu>Disable</VGpu><ClipboardRedirection>Disable</ClipboardRedirection>
  <AudioInput>Disable</AudioInput><VideoInput>Disable</VideoInput><PrinterRedirection>Disable</PrinterRedirection>
  <MappedFolders><MappedFolder><HostFolder>$escaped</HostFolder><SandboxFolder>C:\AgyInput</SandboxFolder><ReadOnly>true</ReadOnly></MappedFolder></MappedFolders>
  <LogonCommand><Command>powershell.exe -NoProfile -NoExit -File C:\AgyInput\Guest.ps1</Command></LogonCommand>
</Configuration>
"@ | Set-Content -Encoding UTF8 -LiteralPath "$root\negative.wsb"
Write-Output "$root\negative.wsb"
