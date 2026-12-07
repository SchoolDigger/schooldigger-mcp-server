<#
.SYNOPSIS
    Builds the gitignored .dev.vars (secrets for `wrangler dev`) from an Azure Key Vault.

.DESCRIPTION
    Reads the 3scale credential from the vault and writes .dev.vars in the repo root:

        THREESCALE_PROVIDER_KEY=...   (or THREESCALE_SERVICE_TOKEN=... with -ServiceTokenSecret)
        COOKIE_SECRET=...             (kept from the existing file, else 32 new random bytes)

    The vault name comes from -VaultName or the SD_KEYVAULT environment variable; there is no
    default. Needs `az login` with read access to the vault. The file is in .gitignore; never
    commit it and never copy its values anywhere else. Deployed secrets are set with
    `wrangler secret put`, not from this file.

.EXAMPLE
    .\tools\New-DevVars.ps1 -VaultName my-vault
    .\tools\New-DevVars.ps1 -VaultName my-vault -ServiceTokenSecret ThreeScale--ServiceToken
#>
[CmdletBinding()]
param(
    [string]$VaultName = $env:SD_KEYVAULT,
    [string]$ProviderKeySecret = 'ThreeScale--ProviderKey',
    [string]$ServiceTokenSecret
)

$ErrorActionPreference = 'Stop'
if (-not $VaultName) { throw 'Pass -VaultName or set SD_KEYVAULT.' }
$root = Split-Path -Parent $PSScriptRoot
$target = Join-Path $root '.dev.vars'

function Get-VaultSecret([string]$Name) {
    # Windows PowerShell turns az's stderr into a terminating error under Stop; check the exit code instead.
    $ErrorActionPreference = 'Continue'
    $value = az keyvault secret show --vault-name $VaultName --name $Name --query value -o tsv 2>$null
    $ErrorActionPreference = 'Stop'
    if ($LASTEXITCODE -ne 0 -or -not $value) {
        throw "Could not read secret '$Name' from $VaultName. Run 'az login'."
    }
    return $value.Trim()
}

if ($ServiceTokenSecret) {
    $credential = "THREESCALE_SERVICE_TOKEN=$(Get-VaultSecret $ServiceTokenSecret)"
} else {
    $credential = "THREESCALE_PROVIDER_KEY=$(Get-VaultSecret $ProviderKeySecret)"
}

# Keep an existing COOKIE_SECRET (it signs open sign-in pages); otherwise make one.
$cookie = $null
if (Test-Path $target) {
    $cookie = Get-Content $target | Where-Object { $_ -like 'COOKIE_SECRET=*' } | Select-Object -First 1
}
if (-not $cookie) {
    $bytes = New-Object byte[] 32
    [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
    $cookie = 'COOKIE_SECRET=' + ([Convert]::ToBase64String($bytes).TrimEnd('=').Replace('+', '-').Replace('/', '_'))
}

$lines = @(
    '# Written by tools/New-DevVars.ps1. Gitignored: never commit.'
    $credential
    $cookie
)
# UTF-8 without BOM, LF line endings, so wrangler parses the first key correctly.
[System.IO.File]::WriteAllText($target, (($lines -join "`n") + "`n"), (New-Object System.Text.UTF8Encoding $false))
Write-Host "Wrote $target ($($credential.Split('=')[0]), COOKIE_SECRET)."
