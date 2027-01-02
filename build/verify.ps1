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
Invoke-Check 'Strict frontend types' { npm.cmd run typecheck }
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
Invoke-Check 'Console-only dependency boundary' {
    $deps = cargo tree --locked --manifest-path build/Cargo.toml --no-default-features --edges normal --prefix none
    if ($LASTEXITCODE -ne 0) { throw 'Unable to inspect the console dependency tree' }
    if ($deps -match '^(wry|webview2-com|webview2-com-sys|raw-window-handle) ') {
        throw 'Console-only Host depends on the desktop runtime'
    }
}
Invoke-Check 'Console-only Clippy' { cargo clippy --locked --manifest-path build/Cargo.toml --no-default-features --all-targets -- -D warnings }
Invoke-Check 'Console-only Rust tests' { cargo test --locked --manifest-path build/Cargo.toml --no-default-features }
Invoke-Check 'Build console-only Host' { cargo build --locked --manifest-path build/Cargo.toml --no-default-features }
Invoke-Check 'Browser tests against the console-only Host' {
    $env:MODEX_TEST_BACKEND = 'rust-console'
    node --test tests/browser.test.mjs
}
Invoke-Check 'Build Windows executable' { npm.cmd run build:exe }
Invoke-Check 'Browser tests against the rebuilt Rust host' {
    $env:MODEX_TEST_BACKEND = 'rust'
    node --test tests/browser.test.mjs
}
