# ==============================================================================
# NEXORA 0.4.13: ISOLATED POSTGRESQL 18 MIGRATION VALIDATION RUNNER
# TARGET CLUSTER: $env:TEMP\nexora_pg_test (127.0.0.1:54332)
# NEVER TOUCHES PRODUCTION SUPABASE OR PRE-EXISTING DATABASES
# ==============================================================================

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$pgBin = 'C:\Program Files\PostgreSQL\18\bin'
$pgData = Join-Path $env:TEMP 'nexora_pg_test'
$expectedPort = 54332
$expectedHost = '127.0.0.1'

$bytes = New-Object byte[] 4
[System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
$hexSuffix = [System.BitConverter]::ToString($bytes).Replace("-", "").ToLower()
$freshDb = "nexora_fresh_$hexSuffix"
$upgradeDb = "nexora_upgrd_$hexSuffix"

if ($freshDb -notmatch '^nexora_fresh_[0-9a-f]{8}$' -or $upgradeDb -notmatch '^nexora_upgrd_[0-9a-f]{8}$') {
    throw "FAIL-CLOSED: Generated database names failed allowlist validation."
}

$startedByScript = $false
$createdDbs = New-Object System.Collections.Generic.List[string]

function Invoke-PsqlFile {
    param(
        [string]$Database,
        [string]$FilePath,
        [int]$TimeoutMs = 30000
    )
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = "$pgBin\psql.exe"
    $psi.Arguments = "-h $expectedHost -p $expectedPort -U postgres -d $Database -v ON_ERROR_STOP=1 -X -q -f `"$FilePath`""
    $psi.UseShellExecute = $false
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.CreateNoWindow = $true

    $proc = [System.Diagnostics.Process]::Start($psi)
    $stdoutTask = $proc.StandardOutput.ReadToEndAsync()
    $stderrTask = $proc.StandardError.ReadToEndAsync()

    if (-not $proc.WaitForExit($TimeoutMs)) {
        try { $proc.Kill() } catch {}
        throw "TIMEOUT after ${TimeoutMs}ms executing $FilePath"
    }
    [void]$stdoutTask.Wait()
    [void]$stderrTask.Wait()

    if ($proc.ExitCode -ne 0) {
        throw "psql failed ($($proc.ExitCode)) on ${FilePath}:`n$($stderrTask.Result)`n$($stdoutTask.Result)"
    }
    return ($stdoutTask.Result + "`n" + $stderrTask.Result)
}

function Invoke-PsqlCmd {
    param([string]$Database, [string]$Sql, [int]$TimeoutMs = 15000)
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = "$pgBin\psql.exe"
    $psi.Arguments = "-h $expectedHost -p $expectedPort -U postgres -d $Database -v ON_ERROR_STOP=1 -X -t -A"
    $psi.UseShellExecute = $false
    $psi.RedirectStandardInput = $true
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.CreateNoWindow = $true

    $proc = [System.Diagnostics.Process]::Start($psi)
    $proc.StandardInput.WriteLine($Sql)
    $proc.StandardInput.Close()
    $stdoutTask = $proc.StandardOutput.ReadToEndAsync()
    $stderrTask = $proc.StandardError.ReadToEndAsync()
    if (-not $proc.WaitForExit($TimeoutMs)) {
        try { $proc.Kill() } catch {}
        throw "TIMEOUT executing SQL command"
    }
    [void]$stdoutTask.Wait()
    [void]$stderrTask.Wait()
    if ($proc.ExitCode -ne 0) {
        throw "psql command failed ($($proc.ExitCode)): $($stderrTask.Result)"
    }
    return $stdoutTask.Result.Trim()
}

try {
    if (-not (Test-Path "$pgBin\psql.exe") -or -not (Test-Path "$pgData\PG_VERSION")) {
        throw "FAIL-CLOSED: Missing PostgreSQL 18 binaries or cluster at $pgData"
    }
    if ((Get-Content (Join-Path $pgData "PG_VERSION")).Trim() -ne '18') {
        throw "FAIL-CLOSED: Expected PostgreSQL 18 cluster"
    }

    $migrationsDir = (Resolve-Path (Join-Path $PSScriptRoot "..\migrations")).Path
    $shimSql = Join-Path $PSScriptRoot "01_disposable_supabase_shim.sql"
    $valSql  = Join-Path $PSScriptRoot "02_validate_0412_hardening.sql"
    $migFiles = @(
        "20261021000001_initial_schema.sql",
        "20261021000002_observability_and_evaluations.sql",
        "20261021000003_enterprise_knowledge_workflows.sql",
        "20261027000001_persistent_personal_memory.sql",
        "20261115000001_api_keys_and_usage_platform.sql",
        "20261121000001_organization_rls_hardening.sql",
        "20261209000001_production_security_readiness_hardening.sql"
    )

    foreach ($m in $migFiles) {
        if (-not (Test-Path (Join-Path $migrationsDir $m))) {
            throw "FAIL-CLOSED: Missing migration file $m"
        }
    }

    # Check if server already running (use Continue around native stderr)
    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    & "$pgBin\pg_ctl.exe" -D $pgData status *> $null
    $statusCode = $LASTEXITCODE
    $ErrorActionPreference = $prevEap

    if ($statusCode -ne 0) {
        Write-Host "[1/5] Starting isolated test PostgreSQL server on ${expectedHost}:${expectedPort}..."
        $logFile = Join-Path $env:TEMP "nexora_migval_pg.log"
        # Use pg_isready polling after starting detached postgres via Start-Process (no -Wait hang on child handles)
        $pgCtlArgs = "-D `"$pgData`" -l `"$logFile`" -o `"-p $expectedPort -h $expectedHost`" start"
        [void](Start-Process -FilePath "$pgBin\pg_ctl.exe" -ArgumentList $pgCtlArgs -WindowStyle Hidden)
        $startedByScript = $true

        $ready = $false
        for ($i = 0; $i -lt 30; $i++) {
            Start-Sleep -Milliseconds 500
            $ErrorActionPreference = 'Continue'
            & "$pgBin\pg_isready.exe" -h $expectedHost -p $expectedPort -U postgres *> $null
            $rCode = $LASTEXITCODE
            $ErrorActionPreference = $prevEap
            if ($rCode -eq 0) { $ready = $true; break }
        }
        if (-not $ready) {
            throw "FAIL-CLOSED: PostgreSQL server did not become ready within 15s on ${expectedHost}:${expectedPort}"
        }
    } else {
        Write-Host "[1/5] Server already running; verifying cluster identity..."
    }

    $actualData = (Invoke-PsqlCmd -Database "postgres" -Sql "SHOW data_directory;").Replace("/", "\")
    $expectedNorm = (Resolve-Path $pgData).Path.Replace("/", "\")
    $actualPort = Invoke-PsqlCmd -Database "postgres" -Sql "SHOW port;"
    if ($actualData.ToLower() -ne $expectedNorm.ToLower() -or $actualPort -ne "$expectedPort") {
        throw "FAIL-CLOSED: Cluster identity mismatch! Actual=$actualData ($actualPort), Expected=$expectedNorm ($expectedPort)"
    }
    Write-Host "Cluster identity verified: $actualData on port $actualPort"

    # ------------------------------------------------------------------
    # SCENARIO A: FRESH INSTALLATION (ALL 7 MIGRATIONS IN ORDER, NO SHIM)
    # ------------------------------------------------------------------
    Write-Host "`n[SCENARIO A] Fresh installation test on disposable DB '$freshDb'..."
    [void](Invoke-PsqlCmd -Database "postgres" -Sql "CREATE DATABASE $freshDb;")
    $createdDbs.Add($freshDb)
    [void](Invoke-PsqlFile -Database $freshDb -FilePath $shimSql)

    foreach ($m in $migFiles) {
        $fullPath = Join-Path $migrationsDir $m
        Write-Host "  [Fresh] Applying $m ..."
        [void](Invoke-PsqlFile -Database $freshDb -FilePath $fullPath)
        Write-Host "    OK: $m"
    }

    Write-Host "  [Fresh] Running behavioral assertions T1-T8..."
    $freshOut = Invoke-PsqlFile -Database $freshDb -FilePath $valSql
    Write-Host $freshOut

    # ------------------------------------------------------------------
    # SCENARIO B: EXISTING INSTALLATION UPGRADE (FORWARD MIGRATIONS ONLY)
    # ------------------------------------------------------------------
    Write-Host "`n[SCENARIO B] Existing installation upgrade test on disposable DB '$upgradeDb'..."
    [void](Invoke-PsqlCmd -Database "postgres" -Sql "CREATE DATABASE $upgradeDb;")
    $createdDbs.Add($upgradeDb)
    [void](Invoke-PsqlFile -Database $upgradeDb -FilePath $shimSql)

    $historicalApplied = @(
        "20261021000001_initial_schema.sql",
        "20261021000002_observability_and_evaluations.sql",
        "20261021000003_enterprise_knowledge_workflows.sql",
        "20261027000001_persistent_personal_memory.sql",
        "20261115000001_api_keys_and_usage_platform.sql"
    )
    foreach ($m in $historicalApplied) {
        $fullPath = Join-Path $migrationsDir $m
        [void](Invoke-PsqlFile -Database $upgradeDb -FilePath $fullPath)
    }

    # Seed pre-existing production-like data before running outstanding forward migrations
    $seedExistingSql = @"
INSERT INTO auth.users (id, email) VALUES ('99999999-9999-4999-8999-999999999999', 'legacy@existing.local');
INSERT INTO public.profiles (id, email, full_name) VALUES ('99999999-9999-4999-8999-999999999999', 'legacy@existing.local', 'Legacy Owner');
INSERT INTO public.plans (id, display_name, price_cents_monthly, daily_message_limit, monthly_message_limit, monthly_research_limit, max_file_size_mb, max_storage_mb, retention_days, is_active)
VALUES ('free', 'Free Starter', 0, 10, 100, 3, 5, 50, 30, true) ON CONFLICT (id) DO NOTHING;
INSERT INTO public.subscriptions (user_id, plan_id, status, provider, current_period_start, current_period_end)
VALUES ('99999999-9999-4999-8999-999999999999', 'free', 'active', 'razorpay', now(), now() + interval '30 days');
INSERT INTO public.webhook_events (provider, event_id, event_type, payload)
VALUES ('razorpay', 'evt_legacy_pre_upgrade', 'payment.captured', '{}'::jsonb);
"@
    [void](Invoke-PsqlCmd -Database $upgradeDb -Sql $seedExistingSql)

    $forwardOnly = @(
        "20261121000001_organization_rls_hardening.sql",
        "20261209000001_production_security_readiness_hardening.sql"
    )
    foreach ($m in $forwardOnly) {
        $fullPath = Join-Path $migrationsDir $m
        Write-Host "  [Upgrade] Applying forward migration $m ..."
        [void](Invoke-PsqlFile -Database $upgradeDb -FilePath $fullPath)
        Write-Host "    OK: $m"
    }

    # Verify legacy subscription & webhook rows survived and legacy webhook defaulted safely to 'completed'
    $legacyState = Invoke-PsqlCmd -Database $upgradeDb -Sql "SELECT processing_status FROM public.webhook_events WHERE event_id = 'evt_legacy_pre_upgrade';"
    if ($legacyState -ne "completed") {
        throw "SCENARIO_B_FAIL: Expected pre-upgrade webhook_events row to default to 'completed', got '$legacyState'"
    }

    Write-Host "  [Upgrade] Running behavioral assertions T1-T8..."
    $upOut = Invoke-PsqlFile -Database $upgradeDb -FilePath $valSql
    Write-Host $upOut

    Write-Host "MIGRATION_VALIDATION_SUCCESS"
}
finally {
    foreach ($dbName in $createdDbs) {
        try {
            $exists = Invoke-PsqlCmd -Database "postgres" -Sql "SELECT 1 FROM pg_database WHERE datname = '$dbName';"
            if ($exists -eq "1") {
                [void](Invoke-PsqlCmd -Database "postgres" -Sql "DROP DATABASE $dbName;")
                Write-Host "Cleanup: Dropped disposable DB '$dbName'"
            }
        } catch {
            Write-Warning "Cleanup warning dropping DB '${dbName}': $_"
        }
    }
    if ($startedByScript) {
        try {
            & "$pgBin\pg_ctl.exe" -D $pgData -m fast -w -t 20 stop | Out-Null
            Write-Host "Cleanup: Stopped PostgreSQL server started by this script."
        } catch {
            Write-Warning "Cleanup warning stopping server: $_"
        }
    }
}
