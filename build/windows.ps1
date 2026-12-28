$ErrorActionPreference = 'Stop'
$project = Split-Path $PSScriptRoot -Parent
$dist = Join-Path $project 'dist'
$manifest = Join-Path $PSScriptRoot 'Cargo.toml'
$target = Join-Path $PSScriptRoot 'target'
& cargo build --manifest-path $manifest --target-dir $target --locked --release
if ($LASTEXITCODE -ne 0) { throw 'Failed to build Modex.exe' }
[void][IO.Directory]::CreateDirectory($dist)
$exe = Join-Path $dist 'Modex.exe'
Copy-Item -LiteralPath (Join-Path $target 'release\modex.exe') -Destination $exe -Force
Get-Item -LiteralPath $exe | Select-Object FullName, Length
