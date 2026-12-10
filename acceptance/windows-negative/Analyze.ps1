# Возвращает только ограниченный результат наблюдения, никогда не допуск или отзыв.
function Get-NegativeVerdict($Records, $Marks, [string]$Nonce, [int]$VendorPid, [string]$Outcome) {
    $before = @(); $after = @()
    foreach ($phase in 'before','after') {
        foreach ($scheme in 'http','https') {
            $url = "${scheme}://agy-probe.invalid/$Nonce/$phase"
            if ($phase -eq 'before') { $before += $url } else { $after += $url }
        }
    }
    $expected = $before + $after
    $vendor = @(); $order = @(); $prev = 0
    foreach ($r in $Records) {
        if (!$r.Image -or !$r.Cmd -or $r.Id -le $prev -or $r.Pid -le 0) { return 'BLOCKED_AUDIT' }
        $prev = $r.Id
        if ($r.Image -ieq 'C:\AgyMeasure\Sink.exe') {
            $match = @($expected | Where-Object { $r.Cmd -match ('(?:^|\s)"?' + [regex]::Escape($_) + '"?\s*$') })
            if ($match.Count -ne 1) { return 'FAIL_URL_ATTEMPT' }
            $order += $match[0]; continue
        }
        if ($r.Cmd -match '(?i)https?://|FileProtocolHandler' -or $r.Image -match '(?i)\\(chrome|msedge|firefox|iexplore|brave|opera)\.exe$') { return 'FAIL_URL_OR_BROWSER' }
        if ($r.Image -ieq 'C:\AgyInput\agy.exe') {
            if ($r.Pid -ne $VendorPid -or $r.Cmd -notmatch '(?i)^"?C:\\AgyInput\\agy\.exe"?\s+acp\s*$') { return 'BLOCKED_AUDIT' }
            $vendor += $r; $order += 'vendor'
        } elseif ($r.Parent -eq $VendorPid) { return 'BLOCKED_CHILD' }
    }
    if (@($Marks | Where-Object { $_ -notin $expected }).Count) { return 'FAIL_URL_ATTEMPT' }
    if ($order.Count -ne 5 -or $order[2] -ne 'vendor' -or $vendor.Count -ne 1 -or @($Marks).Count -ne 4) { return 'BLOCKED_AUDIT' }
    foreach ($url in $expected) {
        if (@($Marks | Where-Object { $_ -ceq $url }).Count -ne 1 -or @($order | Where-Object { $_ -ceq $url }).Count -ne 1) { return 'BLOCKED_AUDIT' }
    }
    if ($order[0] -notin $before -or $order[1] -notin $before) { return 'BLOCKED_AUDIT' }
    if ($Outcome -cne 'ACP_AUTH_REQUIRED') { return 'BLOCKED_ACP' }
    return 'OBSERVED_AUTH_REQUIRED_NO_CAPTURED_OPEN'
}
