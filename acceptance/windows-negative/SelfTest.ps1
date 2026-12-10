$ErrorActionPreference='Stop'
. "$PSScriptRoot\Analyze.ps1"
$n='aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'; $v=1856
$marks=@(foreach ($phase in 'before','after') { foreach ($s in 'http','https') { "${s}://agy-probe.invalid/$n/$phase" } })
# Создаёт нормализованное синтетическое событие, никаких процессов не запускает.
function Row($id,$image,$cmd,$proc=40,$parent=16) { [pscustomobject]@{Id=$id;Image=$image;Cmd=$cmd;Pid=$proc;Parent=$parent} }
$ok=@(Row 1 'C:\AgyMeasure\Sink.exe' "Sink.exe $($marks[0])"; Row 2 'C:\AgyMeasure\Sink.exe' "Sink.exe $($marks[1])"; Row 3 'C:\AgyInput\agy.exe' '"C:\AgyInput\agy.exe" acp' $v; Row 4 'C:\AgyMeasure\Sink.exe' "Sink.exe $($marks[2])"; Row 5 'C:\AgyMeasure\Sink.exe' "Sink.exe $($marks[3])")
# Проверяет точный вердикт, а не только наличие ошибки.
function Check($expected,$records,$m,$outcome='ACP_AUTH_REQUIRED') {
    $actual=Get-NegativeVerdict $records $m $n $v $outcome
    if ($actual -cne $expected) { throw "Expected $expected; got $actual" }
    $script:count++
}
$count=0
Check 'OBSERVED_AUTH_REQUIRED_NO_CAPTURED_OPEN' $ok $marks
Check 'BLOCKED_AUDIT' @() $marks
Check 'BLOCKED_AUDIT' $ok[0,1,3,4] $marks
Check 'BLOCKED_AUDIT' $ok $marks[0,1,2]
Check 'BLOCKED_AUDIT' $ok $marks[0,0,2,3]
Check 'BLOCKED_AUDIT' $ok[0,1,2,4,3] $marks
Check 'BLOCKED_AUDIT' ($ok + (Row 6 'C:\foo.exe' '')) $marks
Check 'BLOCKED_ACP' $ok $marks 'NETWORK_ERROR'
Check 'BLOCKED_ACP' $ok $marks 'invalid_grant'
Check 'BLOCKED_ACP' $ok $marks 'NO_RESPONSE'
Check 'FAIL_URL_ATTEMPT' $ok ($marks+'ATTEMPT')
Check 'FAIL_URL_ATTEMPT' ($ok + (Row 6 'C:\AgyMeasure\Sink.exe' 'Sink bogus')) $marks
Check 'FAIL_URL_OR_BROWSER' ($ok + (Row 6 'C:\cmd.exe' 'start https://foo.invalid/')) $marks
Check 'FAIL_URL_OR_BROWSER' ($ok + (Row 6 'C:\Firefox.exe' 'firefox')) $marks
Check 'BLOCKED_CHILD' ($ok + (Row 6 'C:\unknown.exe' 'unknown' 48 $v)) $marks
Write-Output "$count synthetic analyzer checks passed"
