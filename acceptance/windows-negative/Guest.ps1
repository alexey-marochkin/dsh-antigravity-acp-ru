$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2
if ($PSScriptRoot -ine 'C:\AgyInput' -or $env:USERNAME -ine 'WDAGUtilityAccount' -or (Get-Service CExecSvc).Status -ne 'Running') { throw 'BLOCKED: disposable Windows Sandbox only' }
if (@(Get-NetAdapter | Where-Object Status -eq Up).Count) { throw 'BLOCKED: network adapter is up' }
if ((Get-FileHash C:\AgyInput\agy.exe).Hash -ne 'd9ed57ca40f41b2df6b063c47691c0bad0957f95b1cd8c633be6e463e90f6cd4') { throw 'BLOCKED: pin' }
. "$PSScriptRoot\Analyze.ps1"
$lab = 'C:\AgyMeasure'
if (Test-Path $lab) { throw 'BLOCKED: fresh sandbox required' }
[void](New-Item -ItemType Directory "$lab\events" -Force)
& "$env:windir\Microsoft.NET\Framework64\v4.0.30319\csc.exe" /nologo /target:winexe /out:C:\AgyMeasure\Sink.exe C:\AgyInput\Sink.cs
if ($LASTEXITCODE) { throw 'BLOCKED: cannot build sink' }
$classes = 'HKCU:\Software\Classes\AgyNegative.Url'
(New-Item $classes -Force).SetValue('','Agy Negative URL Sink')
(Get-Item $classes).SetValue('URL Protocol','')
(New-Item "$classes\shell\open\command" -Force).SetValue('','"C:\AgyMeasure\Sink.exe" "%1"')
$cap = 'Software\AgyNegative\Capabilities'
$key = New-Item "HKCU:\$cap\UrlAssociations" -Force
foreach ($s in 'http','https') { $key.SetValue($s,'AgyNegative.Url') }
(Get-Item "HKCU:\$cap").SetValue('ApplicationName','Agy Negative URL Sink')
(Get-Item "HKCU:\$cap").SetValue('ApplicationDescription','Offline HTTP(S) measurement')
$registered = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Software\RegisteredApplications'); $registered.SetValue('Agy Negative URL Sink',$cap); $registered.Close()
Write-Host 'Set HTTP and HTTPS to Agy Negative URL Sink in guest Settings > Apps > Default apps. Do not select any browser.'
if ((Read-Host 'With independent authorization for this offline guest only, enter OFFLINE') -cne 'OFFLINE') { throw 'BLOCKED: not confirmed' }
foreach ($s in 'http','https') {
    if ((Get-ItemProperty "HKCU:\Software\Microsoft\Windows\Shell\Associations\UrlAssociations\$s\UserChoice").ProgId -ne 'AgyNegative.Url') { throw 'BLOCKED: unexpected protocol handler' }
}
& auditpol.exe /set '/subcategory:{0CCE922B-69AE-11D9-BED3-505054503030}' /success:enable
if ($LASTEXITCODE) { throw 'BLOCKED: cannot enable process audit' }
$key = [Microsoft.Win32.Registry]::LocalMachine.CreateSubKey('Software\Microsoft\Windows\CurrentVersion\Policies\System\Audit')
$key.SetValue('ProcessCreationIncludeCmdLine_Enabled',1,[Microsoft.Win32.RegistryValueKind]::DWord)

# Калибровка проходит через настоящий ShellExecute, а не напрямую через sink.
function Invoke-Probes($nonce,$phase) {
    foreach ($s in 'http','https') {
        $url = "${s}://agy-probe.invalid/$nonce/$phase"
        $pi = New-Object Diagnostics.ProcessStartInfo $url; $pi.UseShellExecute = $true
        [void][Diagnostics.Process]::Start($pi)
        $until = [datetime]::UtcNow.AddSeconds(5)
        do {
            $hits = @(Get-ChildItem "$lab\events" -File | Where-Object { (Get-Content -Raw $_.FullName) -ceq $url })
            if ($hits.Count -eq 1) { break }; Start-Sleep -Milliseconds 100
        } while ([datetime]::UtcNow -lt $until)
        if ($hits.Count -ne 1) { throw 'BLOCKED: protocol probe not delivered' }
    }
}

# Принимается только коррелированная ошибка -32000 на session/new после инициализации ACP v1.
function Invoke-Exchange($p,$cwd) {
    foreach ($i in 1,2) {
        $params = @{ protocolVersion=1; clientCapabilities=@{} }; $method = 'initialize'
        if ($i -eq 2) { $params = @{cwd=$cwd; mcpServers=@()}; $method='session/new' }
        $p.StandardInput.WriteLine((@{jsonrpc='2.0';id=$i;method=$method;params=$params} | ConvertTo-Json -Compress -Depth 5))
        $end = [datetime]::UtcNow.AddSeconds(20)
        do {
            $task = $p.StandardOutput.ReadLineAsync()
            $ms = [int]($end - [datetime]::UtcNow).TotalMilliseconds
            if ($ms -le 0 -or !$task.Wait($ms) -or $null -eq $task.Result) { return 'NO_RESPONSE' }
            $msg = $task.Result | ConvertFrom-Json
            if ($msg.jsonrpc -cne '2.0' -or $msg.PSObject.Properties['method'] -or $msg.id -is [string] -or $msg.id -ne $i) { return 'UNEXPECTED_FRAME' }
            if ($i -eq 1 -and $msg.result.protocolVersion -eq 1) { break }
            if ($i -eq 2 -and !$msg.PSObject.Properties['result'] -and $msg.error.code -isnot [string] -and $msg.error.code -eq -32000) { return 'ACP_AUTH_REQUIRED' }
            return 'OTHER_RESPONSE'
        } while ($true)
    }
}

# Читает сквозной диапазон Security: потеря, очистка или смена аудита не дают результата.
function Read-Audit($start) {
    $last = (Get-WinEvent -LogName Security -MaxEvents 1).RecordId
    $rows = @(Get-WinEvent -LogName Security -FilterXPath "*[System[EventRecordID > $start and EventRecordID <= $last]]" -Oldest)
    if ($rows.Count -ne $last-$start) { throw 'BLOCKED: incomplete audit interval' }
    foreach ($e in $rows) {
        if ($e.Id -in 1100,1101,1102,1104,1108,4612,4719) { throw 'BLOCKED: audit integrity' }
        if ($e.Id -ne 4688) { continue }
        if ($e.ProviderName -ne 'Microsoft-Windows-Security-Auditing') { throw 'BLOCKED: unexpected provider' }
        $x = [xml]$e.ToXml(); $d = @{}; foreach ($node in $x.Event.EventData.Data) { $d[$node.Name] = $node.'#text' }
        [pscustomobject]@{Id=$e.RecordId;Image=$d.NewProcessName;Cmd=$d.CommandLine;Pid=[Convert]::ToInt32($d.NewProcessId,16);Parent=[Convert]::ToInt32($d.ProcessId,16)}
    }
}

$case = Read-Host 'Choose one case for this fresh sandbox: missing | malformed | expired-no-refresh | invalid-no-refresh'
if ($case -cnotin 'missing','malformed','expired-no-refresh','invalid-no-refresh') { throw 'BLOCKED: unknown case' }
& {
    $nonce=[guid]::NewGuid().ToString('N'); $dir="$lab\$case"; $gem="$dir\.gemini"; $cli="$gem\antigravity-cli"
    foreach ($sub in $cli,"$dir\tmp","$dir\AppData\Roaming","$dir\AppData\Local") { [void](New-Item -ItemType Directory $sub -Force) }
    if ($case -eq 'malformed') { [IO.File]::WriteAllText("$cli\antigravity-oauth-token",'{invalid') }
    elseif ($case -ne 'missing') {
        $expiry = if ($case -eq 'expired-no-refresh') { '2000-01-01T00:00:00Z' } else { '2099-01-01T00:00:00Z' }
        $token = @{token=@{access_token='synthetic-not-a-credential';expiry=$expiry;expiry_date=([datetimeoffset]::Parse($expiry)).ToUnixTimeMilliseconds()}}
        [IO.File]::WriteAllText("$cli\antigravity-oauth-token",($token | ConvertTo-Json -Compress))
    }
    $pi=New-Object Diagnostics.ProcessStartInfo 'C:\AgyInput\agy.exe','acp'; $pi.UseShellExecute=$false; $pi.WorkingDirectory="$dir\tmp"
    $pi.RedirectStandardInput=$true; $pi.RedirectStandardOutput=$true; $pi.RedirectStandardError=$true
    $pi.EnvironmentVariables.Clear()
    $vars=@{SystemRoot=$env:SystemRoot;SystemDrive='C:';windir=$env:windir;PATH="$env:SystemRoot\System32;$env:SystemRoot";ComSpec="$env:SystemRoot\System32\cmd.exe";USERPROFILE=$dir;HOME=$dir;HOMEDRIVE='C:';HOMEPATH=$dir.Substring(2);APPDATA="$dir\AppData\Roaming";LOCALAPPDATA="$dir\AppData\Local";TEMP="$dir\tmp";TMP="$dir\tmp";GEMINI_CLI_HOME=$gem;ANTIGRAVITY_GEMINI_DIR=$gem;ANTIGRAVITY_APP_DATA_DIR=$cli;AGY_CLI_FORCE_FILE_TOKEN_STORAGE='true';AGY_UNIFIED_LOGIN='false'}
    foreach ($k in $vars.Keys) { $pi.EnvironmentVariables[$k]=$vars[$k] }
    $start=(Get-WinEvent -LogName Security -MaxEvents 1).RecordId
    Invoke-Probes $nonce before
    $pre=@(Read-Audit $start | Where-Object { $_.Image -ieq "$lab\Sink.exe" -and $_.Cmd -like "*$nonce/before*" })
    if ($pre.Count -ne 2) { throw 'BLOCKED: missing pre-launch audit witness' }
    $p=[Diagnostics.Process]::Start($pi); $vendorId=$p.Id; $outcome='INCOMPLETE'
    try { $p.BeginErrorReadLine(); $outcome=Invoke-Exchange $p "$dir\tmp" }
    catch { $outcome='INCOMPLETE' }
    finally { if (!$p.HasExited) { $p.StandardInput.Close(); if (!$p.WaitForExit(3000)) { $outcome='FORCED_TERMINATION'; $p.Kill(); $p.WaitForExit() } }; $p.Dispose() }
    Start-Sleep -Seconds 3
    Invoke-Probes $nonce after
    Start-Sleep -Seconds 2
    $records=@(Read-Audit $start)
    $marks=@(Get-ChildItem "$lab\events" -File | ForEach-Object { Get-Content -Raw $_.FullName })
    $result=Get-NegativeVerdict $records $marks $nonce $vendorId $outcome
    Write-Host "$case : $result"
    if ($result -ne 'OBSERVED_AUTH_REQUIRED_NO_CAPTURED_OPEN') { throw 'NOT ACCEPTED: close guest; no admission' }
}
Write-Host 'Offline observations only; invalid_grant NOT TESTED. Close the Sandbox.'
