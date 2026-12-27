# For scripts/test-gate-powershell-run.mjs: runs each text of a JSON array and says what it handed to `prog`, one JSON line
# per text: the arguments of each call. `prog` is a stand-in that notes its arguments as a program would get them, and the texts
# are the generator's: they hold no other command than cmdlets that compute.
param([string]$In, [string]$Out)
Set-StrictMode -Off
$ErrorActionPreference = 'SilentlyContinue'
$global:calls = $null
function global:prog {
  $words = New-Object System.Collections.ArrayList
  foreach ($x in $args) {
    if ($null -eq $x) { continue }
    if ($x -is [Collections.IEnumerable] -and $x -isnot [string]) { foreach ($y in $x) { if ($null -ne $y) { [void]$words.Add([string]$y) } } }
    else { [void]$words.Add([string]$x) }
  }
  [void]$global:calls.Add($words)
}
function text([string]$t) {
  $b = New-Object Text.StringBuilder
  foreach ($c in $t.ToCharArray()) { if ([int]$c -lt 32 -or [int]$c -gt 126 -or $c -eq '"' -or $c -eq '\') { [void]$b.Append('\u' + ([int]$c).ToString('x4')) } else { [void]$b.Append($c) } }
  '"' + $b + '"'
}
$ps_list = [IO.File]::ReadAllText($In) | ConvertFrom-Json
$ps_out = New-Object IO.StreamWriter($Out)
foreach ($ps_text in $ps_list) {
  $global:calls = New-Object System.Collections.ArrayList
  Remove-Variable a, b, c, d, f, h, i, k, l, m, n, o, p, r, s, t2, v, x
  # (in the scope of this script, as a call's text runs in the shell's own)
  try { $null = . ([scriptblock]::Create($ps_text)) 2>$null 3>$null } catch { }
  $ps_out.WriteLine('[' + (@(foreach ($ps_c in $global:calls) { '[' + (@(foreach ($ps_x in $ps_c) { text $ps_x }) -join ',') + ']' }) -join ',') + ']')
}
$ps_out.Close()
