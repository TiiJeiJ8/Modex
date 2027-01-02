use flate2::{Compression, write::GzEncoder};
use std::{collections::BTreeMap, env, fs, io, path::Path, process::Command};
use tar::{Builder, HeaderMode};

fn main() -> io::Result<()> {
    if env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows") {
        println!("cargo:rerun-if-changed=modex.ico");
        tauri_winres::WindowsResource::new()
            .set_icon_with_id("modex.ico", "1")
            .compile()?;
    }
    let root = Path::new("..");
    let out = env::var_os("OUT_DIR").unwrap();
    let out = Path::new(&out);
    println!("cargo:rerun-if-changed=assets.mjs");
    for path in [
        "web",
        "tsconfig.web.json",
        "package.json",
        "package-lock.json",
        "node_modules/esbuild",
        "node_modules/@esbuild",
    ] {
        println!("cargo:rerun-if-changed=../{path}");
    }
    let scan = Command::new("node").arg("assets.mjs").arg(out).status()?;
    if !scan.success() {
        return Err(io::Error::other("Could not compile the frontend assets"));
    }
    // Assets::load reads the manifest first, then files in route order.
    let manifest = out.join("assets.json");
    let mut index: serde_json::Value = serde_json::from_slice(&fs::read(&manifest)?)?;
    let files: BTreeMap<String, (String, String)> = serde_json::from_value(index["files"].take())?;
    let dest = out.join("app.tar.gz");
    let mut archive = Builder::new(GzEncoder::new(fs::File::create(dest)?, Compression::best()));
    archive.mode(HeaderMode::Deterministic);
    archive.follow_symlinks(false);
    archive.append_path_with_name(manifest, "web/assets.json")?;
    for (name, _) in files.values() {
        if name.starts_with("node_modules/") {
            println!("cargo:rerun-if-changed={}", root.join(name).display());
        }
        archive.append_path_with_name(out.join(name), name)?;
    }
    let package: serde_json::Value = serde_json::from_slice(&fs::read(root.join("package.json"))?)?;
    println!(
        "cargo:rustc-env=MODEX_VERSION={}",
        package["version"].as_str().unwrap()
    );
    for path in [
        "lucide-static/LICENSE",
        "qr-scanner/LICENSE",
        "qrcode-generator/README.md",
        "@highlightjs/cdn-assets/LICENSE",
        "mermaid/LICENSE",
        "mermaid/THIRD_PARTY_NOTICES",
    ] {
        let name = Path::new("node_modules").join(path);
        println!("cargo:rerun-if-changed={}", root.join(&name).display());
        archive.append_path_with_name(root.join(&name), name)?;
    }
    archive.into_inner()?.finish()?;
    Ok(())
}
