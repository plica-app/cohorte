# For scripts/test-gate-powershell-fuzz.mjs: the shape PowerShell's own parser gives to each text of a JSON array, one JSON
# line per text ({"e": number of errors, "m": the first one, "t": the shape}). It parses, and runs nothing it is given.
# gate-powershell-shape.py spells the gate's tree the same way.
param([string]$In, [string]$Out)
Set-StrictMode -Off
$sb = [System.Text.StringBuilder]::new()
function Q([string]$s) { '"' + ($s -replace '\\','\\' -replace '"','\"' -replace "`r",'\r' -replace "`n",'\n' -replace "`t",'\t' -replace "`0",'\0') + '"' }
function L($items) { '[' + ((@($items) | ForEach-Object { if ($null -ne $_) { D $_ } }) -join ' ') + ']' }
function Blk($b) {
  if ($null -eq $b) { return 'null' }
  $parts = @()
  if ($b -is [System.Management.Automation.Language.ScriptBlockAst]) {
    if ($b.ParamBlock) { $parts += '(param ' + (($b.ParamBlock.Parameters | ForEach-Object { P $_ }) -join ' ') + ')' }
    foreach ($n in 'DynamicParamBlock','BeginBlock','ProcessBlock','EndBlock','CleanBlock') {
      $nb = $b.$n
      if ($nb) { if ($nb.Unnamed) { $parts += @($nb.Statements | ForEach-Object { D $_ }); $parts += @($nb.Traps | Where-Object { $_ } | ForEach-Object { D $_ }) } else { $parts += '(' + $nb.BlockKind.ToString().ToLower() + ' ' + (@($nb.Statements | ForEach-Object { D $_ }) -join ' ') + ')' } }
    }
  } else { $parts += @($b.Statements | ForEach-Object { D $_ }); $parts += @($b.Traps | Where-Object { $_ } | ForEach-Object { D $_ }) }
  '{' + ($parts -join ' ') + '}'
}
function P($p) { $r = $p.Name.VariablePath.UserPath; if ($p.DefaultValue) { $r += '=' + (D $p.DefaultValue) }; $r }
function Redirs($rs) { if ($rs.Count) { ' >' + ((@($rs) | ForEach-Object { if ($_ -is [System.Management.Automation.Language.MergingRedirectionAst]) { "$([int]$_.FromStream)>&$([int]$_.ToStream)" } else { "$([int]$_.FromStream)>" + $(if ($_.Append) {'>'}) + (D $_.Location) } } | Sort-Object -CaseSensitive) -join ',') } }
function D($n) {
  $t = $n.GetType().Name
  switch ($t) {
    'PipelineAst' { $r = @($n.PipelineElements | ForEach-Object { D $_ }); $x = if ($r.Count -eq 1) { $r[0] } else { '(| ' + ($r -join ' ') + ')' }; if ($n.Background) { "(bg $x)" } else { $x }; break }
    'PipelineChainAst' { $x = '(' + $(if ($n.Operator -eq 'AndAnd') {'&&'} else {'||'}) + ' ' + (D $n.LhsPipelineChain) + ' ' + (D $n.RhsPipeline) + ')'; if ($n.Background) { "(bg $x)" } else { $x }; break }
    'CommandAst' { $op = switch ($n.InvocationOperator) { 'Ampersand' {'&'} 'Dot' {'.'} default {''} }; '(cmd' + $op + ' ' + ((@($n.CommandElements) | ForEach-Object { D $_ }) -join ' ') + (Redirs $n.Redirections) + ')'; break }
    'CommandExpressionAst' { '(expr ' + (D $n.Expression) + (Redirs $n.Redirections) + ')'; break }
    'CommandParameterAst' { 'P' + (Q $n.ParameterName) + $(if ($n.Argument) { ':' + (D $n.Argument) }); break }
    'StringConstantExpressionAst' { 'S' + (Q $n.Value); break }
    'ExpandableStringExpressionAst' { 'X(' + ((@($n.NestedExpressions) | ForEach-Object { D $_ }) -join ' ') + ')' + (Q $n.Value); break }
    'ConstantExpressionAst' { 'N' + (Q ($n.Extent.Text -replace '[\u2013\u2014\u2015]', '-')); break }
    'VariableExpressionAst' { $(if ($n.Splatted) {'@'} else {'$'}) + (Q $n.VariablePath.UserPath); break }
    'SubExpressionAst' { '(sub ' + (Blk $n.SubExpression) + ')'; break }
    'ArrayExpressionAst' { '(arr ' + (Blk $n.SubExpression) + ')'; break }
    'ArrayLiteralAst' { '(, ' + ((@($n.Elements) | ForEach-Object { D $_ }) -join ' ') + ')'; break }
    'ParenExpressionAst' { '(paren ' + (D $n.Pipeline) + ')'; break }
    'ScriptBlockExpressionAst' { '(sb ' + (Blk $n.ScriptBlock) + ')'; break }
    'HashtableAst' { '(hash' + ((@($n.KeyValuePairs) | ForEach-Object { ' ' + (D $_.Item1) + '=' + (D $_.Item2) }) -join '') + ')'; break }
    'MemberExpressionAst' { '(' + $(if ($n.Static) {'::'} else {'.'}) + ' ' + (D $n.Expression) + ' ' + (D $n.Member) + ')'; break }
    'InvokeMemberExpressionAst' { '(call' + $(if ($n.Static) {'::'} else {'.'}) + ' ' + (D $n.Expression) + ' ' + (D $n.Member) + ((@($n.Arguments) | ForEach-Object { if ($null -ne $_) { ' ' + (D $_) } }) -join '') + ')'; break }
    'IndexExpressionAst' { '(idx ' + (D $n.Target) + ' ' + (D $n.Index) + ')'; break }
    'BinaryExpressionAst' { '(bin ' + $n.Operator.ToString().ToLower() + ' ' + (D $n.Left) + ' ' + (D $n.Right) + ')'; break }
    'UnaryExpressionAst' { '(un ' + $n.TokenKind.ToString().ToLower() + ' ' + (D $n.Child) + ')'; break }
    'ConvertExpressionAst' { '(cast ' + (Q $n.Type.TypeName.FullName) + ' ' + (D $n.Child) + ')'; break }
    'AttributedExpressionAst' { '(attr ' + (D $n.Child) + ')'; break }
    'TypeExpressionAst' { '(type ' + (Q $n.TypeName.FullName) + ')'; break }
    'TernaryExpressionAst' { '(? ' + (D $n.Condition) + ' ' + (D $n.IfTrue) + ' ' + (D $n.IfFalse) + ')'; break }
    'UsingExpressionAst' { '(using ' + (D $n.SubExpression) + ')'; break }
    'AssignmentStatementAst' { '(= ' + $n.Operator.ToString().ToLower() + ' ' + (D $n.Left) + ' ' + (D $n.Right) + ')'; break }
    'IfStatementAst' { '(if' + ((@($n.Clauses) | ForEach-Object { ' ' + (D $_.Item1) + ' ' + (Blk $_.Item2) }) -join '') + $(if ($n.ElseClause) { ' else ' + (Blk $n.ElseClause) }) + ')'; break }
    'WhileStatementAst' { '(while ' + (D $n.Condition) + ' ' + (Blk $n.Body) + ')'; break }
    'DoWhileStatementAst' { '(dowhile ' + (Blk $n.Body) + ' ' + (D $n.Condition) + ')'; break }
    'DoUntilStatementAst' { '(dountil ' + (Blk $n.Body) + ' ' + (D $n.Condition) + ')'; break }
    'ForStatementAst' { '(for ' + ((@($n.Initializer, $n.Condition, $n.Iterator) | ForEach-Object { if ($_) { D $_ } else { '-' } }) -join ' ') + ' ' + (Blk $n.Body) + ')'; break }
    'ForEachStatementAst' { '(foreach ' + (D $n.Variable) + ' ' + (D $n.Condition) + ' ' + (Blk $n.Body) + ')'; break }
    'SwitchStatementAst' { '(switch ' + (D $n.Condition) + ((@($n.Clauses) | ForEach-Object { ' ' + (D $_.Item1) + ' ' + (Blk $_.Item2) }) -join '') + $(if ($n.Default) { ' default ' + (Blk $n.Default) }) + ')'; break }
    'TryStatementAst' { '(try ' + (Blk $n.Body) + ((@($n.CatchClauses) | ForEach-Object { if ($_) { ' catch ' + (Blk $_.Body) } }) -join '') + $(if ($n.Finally) { ' finally ' + (Blk $n.Finally) }) + ')'; break }
    'TrapStatementAst' { '(trap ' + (Blk $n.Body) + ')'; break }
    'FunctionDefinitionAst' { '(function ' + (Q $n.Name) + ' ' + $(if ($n.Parameters) { '(params ' + ((@($n.Parameters) | ForEach-Object { P $_ }) -join ' ') + ') ' }) + (Blk $n.Body) + ')'; break }
    'ReturnStatementAst' { '(return' + $(if ($n.Pipeline) { ' ' + (D $n.Pipeline) }) + ')'; break }
    'ExitStatementAst' { '(exit' + $(if ($n.Pipeline) { ' ' + (D $n.Pipeline) }) + ')'; break }
    'ThrowStatementAst' { '(throw' + $(if ($n.Pipeline) { ' ' + (D $n.Pipeline) }) + ')'; break }
    'BreakStatementAst' { '(break)'; break }
    'ContinueStatementAst' { '(continue)'; break }
    'BlockStatementAst' { '(blockstmt ' + (Blk $n.Body) + ')'; break }
    default { "(?$t)" }
  }
}
$w = [System.IO.StreamWriter]::new($Out)
foreach ($text in (Get-Content -Raw -LiteralPath $In | ConvertFrom-Json)) {
  $tok = $null; $err = $null
  $ast = [System.Management.Automation.Language.Parser]::ParseInput([string]$text, [ref]$tok, [ref]$err)
  $shape = if ($err.Count) { '' } else { Blk $ast }
  $w.WriteLine((@{ e = $err.Count; m = $(if ($err.Count) { $err[0].ErrorId } else { '' }); t = $shape } | ConvertTo-Json -Compress))
}
$w.Close()
