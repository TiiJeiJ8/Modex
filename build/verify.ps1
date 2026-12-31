$ErrorActionPreference = 'Stop'

function Invoke-Check([string]$Name, [scriptblock]$Action) {
    Write-Host "== $Name =="
    & $Action | ForEach-Object {
        if ($env:GITHUB_ACTIONS -and $_ -match '^not ok [0-9]+ - (.+)$') {
            $test = $Matches[1].Replace('%', '%25')
            Write-Host "::error title=$($Name)::$test"
        }
        $_
    }
    if ($LASTEXITCODE -ne 0) { throw "$Name failed with exit code $LASTEXITCODE" }
}

# Actions supplies a shared npm cache. Keep local verification inside the build tree.
if (!$env:GITHUB_ACTIONS) {
    $env:npm_config_cache = Join-Path $PSScriptRoot 'target/npm-cache'
}

# Always test both hosts, even if the caller previously selected the Rust backend.
$env:MODEX_TEST_BACKEND = $null
Invoke-Check 'Install locked dependencies' { npm.cmd ci }
Invoke-Check 'JavaScript tests and reference host' { npm.cmd test }
Invoke-Check 'JavaScript syntax' {
    $scripts = @(Get-ChildItem src,web,tests -File -Include *.mjs,*.js -Recurse)
    $scripts += Get-ChildItem build -File -Filter *.mjs
    foreach ($script in $scripts) {
        node --check $script.FullName
        if ($LASTEXITCODE -ne 0) { throw "Syntax check failed for $script" }
    }
}
Invoke-Check 'Rust formatting' { cargo fmt --manifest-path build/Cargo.toml -- --check }
Invoke-Check 'Clippy' { cargo clippy --locked --manifest-path build/Cargo.toml --all-targets -- -D warnings }
Invoke-Check 'Rust tests' { cargo test --locked --manifest-path build/Cargo.toml }
Invoke-Check 'Build Windows executable' { npm.cmd run build:exe }
Invoke-Check 'Browser tests against the rebuilt Rust host' {
    $env:MODEX_TEST_BACKEND = 'rust'
    node --test tests/browser.test.mjs
}
