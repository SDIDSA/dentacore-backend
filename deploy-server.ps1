<#
.SYNOPSIS
  Deploys the backend to the hosted server from this PC.
.DESCRIPTION
  Checks the working tree, runs the tests against a throwaway database, builds the
  package, refuses it if it carries anything secret, uploads it over SSH with your
  own key and lets deploy/remote-update.sh back up, install, verify and, on
  failure, put the previous code back.

  The server address comes from -Server, SERA_DEPLOY_SERVER or the untracked
  file .deploy-server (one line, user@host): this repository is public.

  The server's keys stay in its own .env: this script never reads, copies or
  prints it. The first install of a server is manual (docs/HOSTING.md).

  -DryRun does everything up to the upload and never contacts the server.
.EXAMPLE
  .\deploy-server.ps1 -DryRun
.EXAMPLE
  .\deploy-server.ps1
#>
param(
    [switch]$DryRun,
    [switch]$Yes,
    [string]$Server = $env:SERA_DEPLOY_SERVER
)

$ErrorActionPreference = 'Stop'
$ROOT = $PSScriptRoot
$REMOTE_DIR = '/opt/sera-deploy'
$work = Join-Path $env:TEMP ("sera-deploy-" + [IO.Path]::GetRandomFileName().Split('.')[0])

function Step([string]$title) { Write-Host ""; Write-Host "== $title" }

# Native tools write to stderr in normal operation; only the exit code decides.
function Invoke-Tool([string]$what, [scriptblock]$command) {
    $ErrorActionPreference = 'Continue'
    & $command
    if ($LASTEXITCODE -ne 0) { throw "$what failed (exit $LASTEXITCODE)" }
}

function Find-PostgresBin {
    foreach ($dir in (Join-Path $ROOT '.prod-tools\pgsql\bin'), (Join-Path $ROOT '.dev-tools\pgsql\bin')) {
        if (Test-Path (Join-Path $dir 'initdb.exe')) { return $dir }
    }
    $cmd = Get-Command initdb.exe -ErrorAction SilentlyContinue
    if ($cmd) { return Split-Path $cmd.Source -Parent }
    throw "PostgreSQL tools not found (initdb.exe): run .\prod.ps1 or .\dev.ps1 once, or add them to PATH"
}

# Started detached: a server that inherits this console's handles keeps callers waiting.
function Invoke-PgCtl([string]$bin, [string]$arguments) {
    $p = Start-Process -FilePath (Join-Path $bin 'pg_ctl.exe') -ArgumentList $arguments -PassThru -WindowStyle Hidden
    $null = $p.Handle
    $p.WaitForExit()
    return $p.ExitCode
}

function Invoke-Tests {
    $bin = Find-PostgresBin
    $data = Join-Path $work 'pgdata'
    $listener = New-Object Net.Sockets.TcpListener ([Net.IPAddress]::Loopback, 0)
    $listener.Start(); $port = $listener.LocalEndpoint.Port; $listener.Stop()

    Invoke-Tool 'initdb' { & (Join-Path $bin 'initdb.exe') -D $data -U dentacore --auth=trust -E UTF8 | Out-Null }
    $started = $false
    $oldEncoding = $env:PGCLIENTENCODING
    try {
        $log = Join-Path $work 'pg.log'
        $code = Invoke-PgCtl $bin "start -w -D `"$data`" -l `"$log`" -o `"-p $port -c listen_addresses=127.0.0.1`""
        if ($code -ne 0) { throw "the test database did not start (see $log)" }
        $started = $true
        $env:PGCLIENTENCODING = 'UTF8'
        $at = @('-h', '127.0.0.1', '-p', "$port", '-U', 'dentacore')
        Invoke-Tool 'createdb' { & (Join-Path $bin 'createdb.exe') @at dentacore_test }
        foreach ($sql in 'db.sql', 'seed-prod.sql', 'seed.sql') {
            $errors = Join-Path $work 'psql.err'
            $p = Start-Process -FilePath (Join-Path $bin 'psql.exe') -PassThru -NoNewWindow -Wait `
                -WorkingDirectory $ROOT -RedirectStandardError $errors -RedirectStandardOutput (Join-Path $work 'psql.out') `
                -ArgumentList ($at + @('-q', '-d', 'dentacore_test', '-v', 'ON_ERROR_STOP=1', '-f', $sql))
            if ($p.ExitCode -ne 0) {
                Get-Content $errors -Tail 10 | Write-Host
                throw "$sql did not apply to an empty database"
            }
        }
        Push-Location $ROOT
        try { Invoke-Tool 'the test suite' { node scripts/test-isolated.js $port } }
        finally { Pop-Location }
    }
    finally {
        $env:PGCLIENTENCODING = $oldEncoding
        if ($started) { $null = Invoke-PgCtl $bin "stop -w -m fast -D `"$data`"" }
    }
}

# Refuses a package that carries a settings file, a key, or any secret value found
# in the local .env. Values are compared in memory and never shown.
function Test-PackageIsClean([string]$zipPath) {
    $secrets = @{}
    $envFile = Join-Path $ROOT '.env'
    if (Test-Path -LiteralPath $envFile) {
        $pairs = @{}
        foreach ($line in [IO.File]::ReadAllLines($envFile)) {
            if ($line -match '^\s*([A-Za-z_]\w*)\s*=(.*)$') { $pairs[$Matches[1]] = $Matches[2].Trim().Trim('"', "'") }
        }
        $names = @($pairs['DB_NAME'], $pairs['DB_USER'], 'dentacore')
        foreach ($key in $pairs.Keys) {
            $value = $pairs[$key]
            if ($key -notmatch 'SECRET|PASS|KEY|TOKEN|WEBHOOK|CLOUD_NAME') { continue }
            if ($value.Length -lt 8 -or $value -match '(?i)change_?me' -or $names -contains $value) { continue }
            $secrets[$key] = $value
        }
    }

    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $zip = [IO.Compression.ZipFile]::OpenRead($zipPath)
    $problems = New-Object Collections.Generic.List[string]
    try {
        $template = $null
        foreach ($entry in $zip.Entries) {
            $name = $entry.FullName
            $leaf = $name.Split('/')[-1]
            if (($leaf -like '.env*' -and $leaf -ne '.env.example') -or
                $leaf -match '(?i)\.(pem|key|pfx|p12|jks|keystore)$|^id_(rsa|ed25519)' -or
                $name -match '(^|/)(\.prod-tools|\.dev-tools|node_modules|logs)/') {
                $problems.Add("forbidden file: $name")
                continue
            }
            $reader = New-Object IO.StreamReader($entry.Open())
            try { $text = $reader.ReadToEnd() } finally { $reader.Dispose() }
            if ($name -eq 'sera-backend/.env.example') { $template = $text }
            foreach ($key in $secrets.Keys) {
                if ($text.Contains($secrets[$key])) { $problems.Add("the value of $key from your .env is in $name") }
            }
        }
        if ($null -eq $template) { $problems.Add('.env.example is missing') }
        else {
            foreach ($line in ($template -split "`r?`n")) {
                if ($line -notmatch '^\s*([A-Za-z_]\w*)\s*=(.*)$') { continue }
                $key = $Matches[1]; $value = $Matches[2].Trim()
                if ($key -match '^CLOUDINARY_' -and $value -ne 'change_me') { $problems.Add(".env.example: $key is not 'change_me'") }
                elseif ($key -match '^(DB_PASSWORD|JWT_SECRET|JWT_REFRESH_SECRET)$' -and $value -notlike 'CHANGE_ME*') { $problems.Add(".env.example: $key is not a placeholder") }
                elseif ($key -match '^(SMTP_USER|SMTP_PASS|ERROR_WEBHOOK_URL)$' -and $value) { $problems.Add(".env.example: $key is not empty") }
            }
        }
    }
    finally { $zip.Dispose() }

    if ($problems.Count) {
        $problems | ForEach-Object { Write-Host "   $_" }
        throw "the package is not safe to upload"
    }
    Write-Host ("   no settings file, key file or local secret value ({0} values compared)" -f $secrets.Count)
}

function Get-Status([string]$url) {
    try { return [int](Invoke-WebRequest -Uri $url -UseBasicParsing -TimeoutSec 20).StatusCode }
    catch {
        if ($_.Exception.Response) { return [int]$_.Exception.Response.StatusCode }
        return 0
    }
}

New-Item -ItemType Directory -Path $work -Force | Out-Null
try {
    $serverFile = Join-Path $ROOT '.deploy-server'
    if (-not $Server -and (Test-Path -LiteralPath $serverFile)) { $Server = ([IO.File]::ReadAllText($serverFile)).Trim() }
    if (-not $Server -and -not $DryRun) { throw "no server address: pass -Server user@host, or write it in $serverFile" }

    Step "Checking the working tree"
    $dirty = @(git -C $ROOT status --porcelain)
    if ($LASTEXITCODE -ne 0) { throw "git status failed in $ROOT" }
    $commit = (git -C $ROOT rev-parse --short HEAD)
    if ($dirty.Count) {
        $dirty | ForEach-Object { Write-Host "   $_" }
        if (-not $DryRun) { throw "uncommitted changes: commit them first, so what runs on the server is a known commit" }
        Write-Host "   WARNING: uncommitted changes - a real deployment stops here"
    }
    else { Write-Host "   clean at $commit" }

    $pom = Join-Path $ROOT '..\dentacore\pom.xml'
    $release = Select-String -Path $pom -Pattern '<version>([^<]+)</version>' | Select-Object -First 1
    $api = Select-String -Path $pom -Pattern '<api\.url>([^<]+)</api\.url>' | Select-Object -First 1
    if (-not $release -or -not $api) { throw "version or api.url not found in $pom" }
    $version = "$($release.Matches[0].Groups[1].Value)-$commit"
    if ($dirty.Count) { $version += '-dirty' }
    $publicUrl = $api.Matches[0].Groups[1].Value.TrimEnd('/')

    Step "Running the tests against a throwaway database"
    Invoke-Tests

    Step "Building package $version"
    # a dry run keeps its package apart, so it cannot be mistaken for a deployable one
    $outDir = Join-Path $ROOT $(if ($DryRun) { 'dist\dry-run' } else { 'dist' })
    & (Join-Path $ROOT 'package-backend.ps1') -Version $version -OutDir $outDir
    $zipPath = Join-Path $outDir "sera-backend-$version.zip"
    if (-not (Test-Path $zipPath) -or -not (Test-Path "$zipPath.sha256")) { throw "package not produced: $zipPath" }
    if (-not $dirty.Count -and @(git -C $ROOT status --porcelain).Count) {
        git -C $ROOT status --short
        throw "packaging re-stamped tracked files: review and commit them, then deploy again"
    }

    Step "Checking the package for secrets"
    Test-PackageIsClean $zipPath

    $remoteScript = Join-Path $work 'remote-update.sh'
    $body = [IO.File]::ReadAllText((Join-Path $ROOT 'deploy\remote-update.sh')) -replace "`r`n", "`n"
    [IO.File]::WriteAllText($remoteScript, $body, (New-Object Text.UTF8Encoding $false))
    $zipName = Split-Path $zipPath -Leaf

    if ($DryRun) {
        Step "Dry run finished - the server was not contacted"
        Write-Host "   package: $zipPath"
        $target = if ($Server) { $Server } else { '<no server address set>' }
        Write-Host "   a real run uploads it to ${target}:$REMOTE_DIR/ and runs deploy/remote-update.sh there"
        return
    }

    Step "Ready to deploy $version to $Server"
    Write-Host "   The service stops for a few minutes while it updates."
    if (-not $Yes) {
        $answer = Read-Host "   Type yes to continue"
        if ($answer -ne 'yes') { throw "cancelled: the server was not contacted" }
    }

    Step "Uploading"
    $ssh = @('-o', 'ConnectTimeout=20', '-o', 'ServerAliveInterval=15')
    Invoke-Tool 'ssh' { ssh @ssh $Server "install -d -m 700 $REMOTE_DIR" }
    Invoke-Tool 'upload' { scp @ssh $zipPath "$zipPath.sha256" $remoteScript "${Server}:$REMOTE_DIR/" }

    Step "Updating the server"
    $ErrorActionPreference = 'Continue'
    ssh @ssh $Server "bash $REMOTE_DIR/remote-update.sh $REMOTE_DIR/$zipName"
    $result = $LASTEXITCODE
    $ErrorActionPreference = 'Stop'
    switch ($result) {
        0 { }
        10 { throw "the server refused the update; nothing changed there" }
        20 { throw "the update failed and the previous code was restored (database not restored, see above)" }
        30 { throw "the update AND the restore failed: the server needs attention now (see above)" }
        default {
            throw "connection or script error (exit $result). The update may still be running; read $REMOTE_DIR/$($zipName -replace '\.zip$', '.deploy.log') on the server before trying again"
        }
    }

    Step "Checking the public site $publicUrl"
    $failed = @()
    foreach ($check in @(@('/health', 200), @('/', 200), @('/book', 200), @('/api/v1/users', 401))) {
        $status = Get-Status ($publicUrl + $check[0])
        Write-Host ("   {0,-16} {1}" -f $check[0], $status)
        if ($status -ne $check[1]) { $failed += "$($check[0]) answered $status, expected $($check[1])" }
    }
    if ($failed.Count) {
        throw "the server updated and answers locally, but the public checks failed: $($failed -join '; ')"
    }
    Step "Deployed $version"
}
catch {
    Write-Host ""
    Write-Host "STOPPED: $($_.Exception.Message)"
    exit 1
}
finally {
    Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue
}
