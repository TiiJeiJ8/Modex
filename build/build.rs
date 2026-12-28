use flate2::{Compression, write::GzEncoder};
use std::{env, fs, io, path::Path};
use tar::{Builder, HeaderMode};

fn main() -> io::Result<()> {
    println!("cargo:rerun-if-changed=modex.ico");
    tauri_winres::WindowsResource::new()
        .set_icon_with_id("modex.ico", "1")
        .compile()?;
    let root = Path::new("..");
    let dest = Path::new(&env::var_os("OUT_DIR").unwrap()).join("app.tar.gz");
    let mut archive = Builder::new(GzEncoder::new(fs::File::create(dest)?, Compression::best()));
    archive.mode(HeaderMode::Deterministic);
    archive.follow_symlinks(false);
    for dir in ["src", "web"] {
        println!("cargo:rerun-if-changed=../{dir}");
        archive.append_dir_all(dir, root.join(dir))?;
    }
    for file in ["package.json", "package-lock.json"] {
        println!("cargo:rerun-if-changed=../{file}");
    }
    archive.append_path_with_name(root.join("package.json"), "package.json")?;
    let lock: serde_json::Value =
        serde_json::from_slice(&fs::read(root.join("package-lock.json"))?)?;
    for (name, info) in lock["packages"].as_object().unwrap() {
        if name.matches("node_modules/").count() != 1 || info["dev"] == true {
            continue;
        }
        let dir = root.join(name);
        println!("cargo:rerun-if-changed={}", dir.display());
        if name == "node_modules/lucide-static" {
            archive.append_path_with_name(dir.join("LICENSE"), format!("{name}/LICENSE"))?;
            let mut references = String::new();
            for file in fs::read_dir(root.join("web"))? {
                let file = file?;
                if file.file_type()?.is_file() {
                    references.push_str(&fs::read_to_string(file.path())?);
                }
            }
            for item in fs::read_dir(dir.join("icons"))? {
                let item = item?;
                let icon = item.file_name().to_string_lossy().into_owned();
                if references.contains(&format!("/icons/{icon}")) {
                    archive.append_path_with_name(item.path(), format!("{name}/icons/{icon}"))?;
                }
            }
        } else {
            archive.append_dir_all(name, dir)?;
        }
    }
    // Browser-only packages ship their prebuilt assets without build tools or unused fonts.
    let font = "node_modules/lxgw-wenkai-screen-webfont";
    for path in [
        "@highlightjs/cdn-assets/LICENSE",
        "@highlightjs/cdn-assets/es/highlight.min.js",
        "@highlightjs/cdn-assets/es/languages/powershell.min.js",
        "mermaid/LICENSE",
        "mermaid/THIRD_PARTY_NOTICES",
        "mermaid/dist/mermaid.min.js",
        "qrcode-generator/dist/qrcode.mjs",
        "lxgw-wenkai-screen-webfont/LICENSE",
        "lxgw-wenkai-screen-webfont/OFL.txt",
        "lxgw-wenkai-screen-webfont/lxgwwenkaigbscreen.css",
    ] {
        let name = Path::new("node_modules").join(path);
        println!("cargo:rerun-if-changed={}", root.join(&name).display());
        archive.append_path_with_name(root.join(&name), name)?;
    }
    let files = Path::new(font).join("files");
    println!("cargo:rerun-if-changed={}", root.join(&files).display());
    for file in fs::read_dir(root.join(&files))? {
        let file = file?;
        if file
            .file_name()
            .to_string_lossy()
            .starts_with("lxgwwenkaigbscreen-subset-")
        {
            archive.append_path_with_name(file.path(), files.join(file.file_name()))?;
        }
    }
    archive.into_inner()?.finish()?;
    Ok(())
}
