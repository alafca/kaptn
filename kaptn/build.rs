// Builds the phone page (app/dist-phone, from `pnpm build:phone`) into the daemon, which serves it
// to paired devices (remote.rs): `PHONE`, each file's path and bytes. Not built yet: none, and the
// daemon says so instead of a page.
use std::path::{Path, PathBuf};

fn main() {
    let dist = Path::new(env!("CARGO_MANIFEST_DIR")).join("..").join("app").join("dist-phone");
    println!("cargo:rerun-if-changed={}", dist.display());
    let mut files = vec![];
    walk(&dist, &mut files);
    let rows: String = files
        .iter()
        .map(|f| {
            let rel = f.strip_prefix(&dist).unwrap().to_string_lossy().replace('\\', "/");
            format!("    ({rel:?}, include_bytes!({:?})),\n", f.canonicalize().unwrap())
        })
        .collect();
    let out = PathBuf::from(std::env::var("OUT_DIR").unwrap()).join("phone.rs");
    std::fs::write(out, format!("/// The phone page's files: path, bytes.\npub static PHONE: &[(&str, &[u8])] = &[\n{rows}];\n")).unwrap();
}

fn walk(dir: &Path, out: &mut Vec<PathBuf>) {
    for e in std::fs::read_dir(dir).into_iter().flatten().flatten() {
        let p = e.path();
        println!("cargo:rerun-if-changed={}", p.display());
        if p.is_dir() {
            walk(&p, out);
        } else {
            out.push(p);
        }
    }
}
