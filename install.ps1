# Adds to Qwen Code Desktop, without changing its files: the Strata speed, the button that loads or unloads the model,
# and the compaction in the background (compact\settings.json). The summary rules (compact\instructions.txt) are a hook in
# the user settings of Qwen (.qwen\settings.json).
# Qwen finds the mod through the user variable QWEN_DESKTOP_RUNTIME_DIR, so the mod stays in place after Qwen updates.
# Run again only if Qwen or this folder has moved. Run with -Remove before deleting this folder: Qwen does not start without it.
param([switch]$Remove, [string]$App = 'D:\Programs\Qwen Code')
$ErrorActionPreference = 'Stop'

$variable = 'QWEN_DESKTOP_RUNTIME_DIR'
$runtime = Join-Path $PSScriptRoot 'runtime'
$link = Join-Path $runtime 'node'
$original = Join-Path $App 'runtime\qwen-code'
$lib = Join-Path $original 'lib'

# Changes the PreCompact hook in the user settings of Qwen
function Set-CompactHook([string]$Action) {
    & (Join-Path $original 'node\node.exe') (Join-Path $PSScriptRoot 'compact-hook.mjs') $Action
    if ($LASTEXITCODE) { Write-Warning 'The compaction hook in .qwen\settings.json was not changed.' }
}

if ($Remove) {
    [Environment]::SetEnvironmentVariable($variable, $null, 'User')
    if (Test-Path $link) { [IO.Directory]::Delete($link) }
    Set-CompactHook '--remove'
    Write-Output 'Removed. Close Qwen and start it again.'
    return
}

# Versions of this mod before 2026-12-14 were written into the files of Qwen
$old = @(
    @{ File = Join-Path $lib 'cli-entry.js'; Line = "if (cliArgs[0] === 'serve') await import('./strata-speed.mjs').catch(() => {});" }
    @{ File = Join-Path $lib 'web-shell\index.html'; Line = '<script src="/strata-speed.js" defer></script>' }
)
foreach ($entry in $old.Where({ Test-Path $_.File })) {
    $text = [IO.File]::ReadAllText($entry.File)
    $clean = $text.Replace($entry.Line + "`r`n", '').Replace($entry.Line + "`n", '')
    if ($clean -cne $text) { [IO.File]::WriteAllText($entry.File, $clean, [Text.UTF8Encoding]::new($false)) }
}
Remove-Item (Join-Path $lib 'strata-speed.mjs') -Force -ErrorAction Ignore

$node = Join-Path $original 'node'
if (-not (Test-Path (Join-Path $node 'node.exe')) -or -not (Test-Path (Join-Path $lib 'cli-entry.js'))) { throw "Qwen Code Desktop was not found in $App" }
if (Test-Path $link) { [IO.Directory]::Delete($link) }
New-Item -ItemType Junction -Path $link -Target $node | Out-Null
[Environment]::SetEnvironmentVariable($variable, $runtime, 'User')
Set-CompactHook '--install'
Write-Output 'Installed. Close Qwen and start it again.'
