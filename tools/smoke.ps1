<#
.SYNOPSIS
    Live smoke test: runs every tool through the MCP Inspector CLI against the Worker
    (default: `npx wrangler dev` on http://localhost:8787/mcp) with Basic, Pro and Enterprise
    keys, plus Developer-key refusal and wrong-key checks.

.DESCRIPTION
    Keys come from a key script you pass with -KeyScript (or set SD_USE_APIKEY_SCRIPT): it is run as
    `powershell -NoProfile -File <script> -Plan <plan> -Bash` and must print the lines
    SCHOOLDIGGER_APP_ID='...' and SCHOOLDIGGER_APP_KEY='...'. Keys are passed to the Inspector on its
    command line only; they are never printed or written to a file.

    API calls spent: 8 per paid plan (about_data makes none). The Developer check spends none
    (the server refuses the key after 3scale authorize, before any API call): the Developer key
    allows only 20 calls a day.

    Exit code 0 when every check passes, 1 otherwise.

.EXAMPLE
    .\tools\smoke.ps1 -KeyScript <path to your key script>
    .\tools\smoke.ps1 -Url https://sd-mcp.example.workers.dev/mcp -Plans Pro
#>
[CmdletBinding()]
param(
    [string]$Url = 'http://localhost:8787/mcp',
    [ValidateSet('Basic', 'Pro', 'Enterprise')]
    [string[]]$Plans = @('Basic', 'Pro', 'Enterprise'),
    [string]$KeyScript = $env:SD_USE_APIKEY_SCRIPT,
    [switch]$SkipDeveloper
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$inspector = Join-Path $root 'node_modules\@modelcontextprotocol\inspector\clients\launcher\build\index.js'
$maxBytes = 25000
$address = '17401 Ballinger Way NE Lake Forest Park WA 98155'

if (-not $KeyScript -or -not (Test-Path $KeyScript)) { throw 'Pass -KeyScript <path to your key script> or set SD_USE_APIKEY_SCRIPT.' }
if (-not (Test-Path $inspector)) { throw 'MCP Inspector not installed: run npm install.' }

# Windows command-line quoting (CommandLineToArgvW rules), so JSON tool arguments survive Windows PowerShell 5.1.
function ConvertTo-CmdArg([string]$a) {
    if ($a -notmatch '[\s"]' -and $a.Length -gt 0) { return $a }
    $sb = New-Object System.Text.StringBuilder
    [void]$sb.Append('"')
    $bs = 0
    foreach ($ch in $a.ToCharArray()) {
        if ($ch -eq '\') { $bs++; continue }
        if ($ch -eq '"') { [void]$sb.Append('\' * (2 * $bs + 1)); [void]$sb.Append('"'); $bs = 0; continue }
        if ($bs) { [void]$sb.Append('\' * $bs); $bs = 0 }
        [void]$sb.Append($ch)
    }
    if ($bs) { [void]$sb.Append('\' * (2 * $bs)) }
    [void]$sb.Append('"')
    $sb.ToString()
}

function Invoke-Inspector([string]$Header, [string[]]$InspectorArgs) {
    $all = @($inspector, '--cli', $Url, '--transport', 'http', '--header', $Header) + $InspectorArgs
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = 'node'
    $psi.Arguments = ($all | ForEach-Object { ConvertTo-CmdArg $_ }) -join ' '
    $psi.UseShellExecute = $false
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.StandardOutputEncoding = [System.Text.Encoding]::UTF8
    $psi.WorkingDirectory = $root
    $p = [System.Diagnostics.Process]::Start($psi)
    $errTask = $p.StandardError.ReadToEndAsync()
    $out = $p.StandardOutput.ReadToEnd()
    $p.WaitForExit()
    [pscustomobject]@{ Exit = $p.ExitCode; Out = $out; Err = $errTask.Result }
}

$utf8 = New-Object System.Text.UTF8Encoding $false
$results = New-Object System.Collections.Generic.List[object]
$failures = 0

function Add-Result($Plan, $Tool, $Case, $Ok, $IsError, $Bytes, $Note) {
    $script:results.Add([pscustomobject]@{ Plan = $Plan; Tool = $Tool; Case = $Case; Pass = $Ok; IsError = $IsError; Bytes = $Bytes; Note = $Note })
    if (-not $Ok) { $script:failures++ }
}

function Invoke-Tool($Plan, $Header, $Tool, $Case, [string[]]$ToolArgs, [scriptblock]$Check) {
    $a = @('--method', 'tools/call', '--tool-name', $Tool)
    foreach ($t in $ToolArgs) { $a += @('--tool-arg', $t) }
    $r = Invoke-Inspector $Header $a
    $text = $null; $isError = $false; $note = ''
    try {
        $j = $r.Out | ConvertFrom-Json
        if ($j.error) { $note = "inspector: $($j.error.message)" }
        else {
            $text = $j.content[0].text
            $isError = [bool]$j.isError
        }
    } catch { $note = 'unreadable inspector output' }
    $bytes = if ($null -ne $text) { $utf8.GetByteCount($text) } else { 0 }
    $ok = $null -ne $text -and $bytes -le $maxBytes
    if ($ok -and $Check) {
        try { $msg = & $Check $text $isError; if ($msg) { $ok = $false; $note = $msg } } catch { $ok = $false; $note = "check failed: $($_.Exception.Message)" }
    }
    if ($ok -and -not $note) { $note = if ($isError) { $text.Substring(0, [Math]::Min(90, $text.Length)) } else { '' } }
    Add-Result $Plan $Tool $Case $ok $isError $bytes $note
}

function Get-Key($Plan) {
    $lines = & powershell -NoProfile -File $KeyScript -Plan $Plan -Bash
    $id = ($lines | Where-Object { $_ -match "SCHOOLDIGGER_APP_ID='(.*)'" } | ForEach-Object { $Matches[1] })
    $key = ($lines | Where-Object { $_ -match "SCHOOLDIGGER_APP_KEY='(.*)'" } | ForEach-Object { $Matches[1] })
    if (-not $id -or -not $key) { throw "Could not load the $Plan key." }
    @{ Id = $id; Key = $key }
}

function Invoke-Raw($HeaderValue) {
    $body = '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"smoke","version":"1"}}}'
    $h = @{ Accept = 'application/json, text/event-stream' }
    if ($HeaderValue) { $h['X-API-Key'] = $HeaderValue }
    try {
        $r = Invoke-WebRequest -Uri $Url -Method Post -Body $body -ContentType 'application/json' -Headers $h -UseBasicParsing
        return [pscustomobject]@{ Status = [int]$r.StatusCode; Body = $r.Content }
    } catch [System.Net.WebException] {
        $resp = $_.Exception.Response
        if (-not $resp) { throw }
        # Windows PowerShell has already read the error body into ErrorDetails.
        return [pscustomobject]@{ Status = [int]$resp.StatusCode; Body = [string]$_.ErrorDetails.Message }
    }
}

foreach ($plan in $Plans) {
    $k = Get-Key $plan
    $hdr = "X-API-Key: $($k.Id):$($k.Key)"

    $list = Invoke-Inspector $hdr @('--method', 'tools/list')
    try {
        $tools = @(($list.Out | ConvertFrom-Json).tools)
        # R2: every tool has a title and readOnlyHint true, destructiveHint false, openWorldHint false.
        $bad = @($tools | Where-Object { -not $_.title -or $_.annotations.readOnlyHint -ne $true -or $_.annotations.destructiveHint -ne $false -or $_.annotations.openWorldHint -ne $false })
        $ok = $tools.Count -eq 8 -and $bad.Count -eq 0
        Add-Result $plan 'tools/list' 'titles + annotations' $ok $false 0 ("{0} tools, {1} missing title/annotations" -f $tools.Count, $bad.Count)
    } catch { Add-Result $plan 'tools/list' '' $false $false 0 'unreadable' }

    Invoke-Tool $plan $hdr 'about_data' 'coverage' @('topic=coverage') { param($t, $e) if ($e) { 'isError' } }
    Invoke-Tool $plan $hdr 'search_schools' 'st=WA city=Shoreline' @('st=WA', 'city=Shoreline') {
        param($t, $e) if ($e) { return 'isError' }; $j = $t | ConvertFrom-Json; if (-not $j.schools[0].schoolDiggerUrl) { 'no schoolDiggerUrl' } }
    Invoke-Tool $plan $hdr 'get_school' 'all sections, years=10' @('id=530792001309', 'include=["testScores","rankHistory","demographics","finance","outcomes","reviews","vaccination"]', 'years=10') {
        param($t, $e) if ($e) { return 'isError' }
        if ($plan -eq 'Basic' -and $t -notmatch 'Test scores are not included in the Basic plan; Pro includes 4 years, Enterprise 10\.') { return 'missing Basic test-score notice' }
        if ($plan -ne 'Basic' -and $t -notmatch '"testScores":\[') { return 'no test scores' } }
    Invoke-Tool $plan $hdr 'search_districts' 'st=WA q=Shoreline' @('st=WA', 'q=Shoreline') { param($t, $e) if ($e) { 'isError' } }
    Invoke-Tool $plan $hdr 'get_district' 'all sections, years=10' @('id=5307920', 'include=["testScores","rankHistory","demographics","finance","outcomes"]', 'years=10') {
        param($t, $e) if ($e) { return 'isError' }; if ($t -match 'polyline') { 'boundary returned' } }
    Invoke-Tool $plan $hdr 'school_rankings' 'WA High' @('st=WA', 'level=High', 'perPage=25') { param($t, $e) if ($e) { 'isError' } }
    Invoke-Tool $plan $hdr 'district_rankings' 'WA' @('st=WA', 'perPage=25') { param($t, $e) if ($e) { 'isError' } }
    Invoke-Tool $plan $hdr 'search_schools' 'nearAddress' @("nearAddress=$address", 'distanceMiles=2') {
        param($t, $e)
        if ($plan -eq 'Basic') { if (-not $e -or $t -notmatch "^'nearAddress' is available at the Pro and Enterprise levels") { 'expected the API''s plan error' } }
        elseif ($e) { 'isError' } }
    Invoke-Tool $plan $hdr 'district_for_address' 'Ballinger Way' @("address=$address") {
        param($t, $e)
        if ($plan -eq 'Enterprise') {
            if ($e) { return 'isError' }
            $j = $t | ConvertFrom-Json
            if ($j.districts[0].id -ne '5307920' -or $j.districts[0].name -ne 'Shoreline School District') { 'expected Shoreline School District (5307920)' }
        } elseif (-not $e -or $t -notmatch "^'isInBoundaryOnly' is available at the Enterprise level") { 'expected the API''s Enterprise-only error' } }

    if ($plan -eq $Plans[0]) {
        $init = Invoke-Raw "$($k.Id):$($k.Key)"
        Add-Result $plan 'initialize' 'instructions' ($init.Status -eq 200 -and $init.Body -match '"instructions":"SchoolDigger data') $false 0 "HTTP $($init.Status)"
        $bad = Invoke-Raw "$($k.Id):wrongkey0000"
        Add-Result $plan '(auth)' 'wrong appKey' ($bad.Status -eq 401 -and $bad.Body -match 'not recognized') $false 0 "HTTP $($bad.Status)"
        $none = Invoke-Raw $null
        Add-Result '-' '(auth)' 'no key' ($none.Status -eq 401 -and $none.Body -match 'Missing SchoolDigger API key') $false 0 "HTTP $($none.Status)"
    }
    $k = $null; $hdr = $null
}

if (-not $SkipDeveloper) {
    $d = Get-Key 'Developer'
    $r = Invoke-Raw "$($d.Id):$($d.Key)"
    $d = $null
    Add-Result 'Developer' '(auth)' 'refused' ($r.Status -eq 401 -and $r.Body -match '7-day free trial') $false 0 "HTTP $($r.Status)"
}

$results | Format-Table -AutoSize Plan, Tool, Case, Pass, IsError, Bytes, Note | Out-String -Width 220 | Write-Host
$largest = $results | Sort-Object Bytes -Descending | Select-Object -First 1
Write-Host ("Largest result: {0} bytes ({1} {2} {3}); cap {4}." -f $largest.Bytes, $largest.Plan, $largest.Tool, $largest.Case, $maxBytes)
if ($failures) { Write-Host "$failures check(s) failed." -ForegroundColor Red; exit 1 }
Write-Host 'All checks passed.' -ForegroundColor Green
exit 0
