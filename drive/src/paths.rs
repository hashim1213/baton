//! The same rules as src/paths.ts; test/paths.json checks both.

const BLOCKED_SEGMENTS: &[&str] = &[
    ".git", ".baton", ".claude", ".codex", ".cursor", ".vscode", ".idea", "node_modules",
    ".spotlight-v100", ".trashes", ".fseventsd", ".temporaryitems",
];
const ENV_TEMPLATES: &[&str] = &[".env.example", ".env.sample", ".env.template"];
const KEY_FILES: &[&str] = &[".pem", ".key", ".p12", ".pfx", ".jks", ".keystore"];
const INSTRUCTIONS: &[&str] = &[
    "agents.md", "agents.override.md", "claude.md", "claude.local.md", "gemini.md", "skill.md",
    "copilot-instructions.md", ".cursorrules", ".windsurfrules", ".gitignore", ".batonignore",
];

/// False for paths that stay on this machine.
pub fn is_syncable(path: &str) -> bool {
    if path.is_empty() || path.encode_utf16().count() > 1024 || path.starts_with('/') || path.chars().any(|c| c == '\\' || c < ' ') {
        return false;
    }
    let path = path.to_lowercase();
    let bad = |p: &str| {
        p.is_empty() || p == "." || p == ".." || p.ends_with(['.', ' ']) || p.contains(':') || BLOCKED_SEGMENTS.contains(&p)
    };
    if path.split('/').any(bad) {
        return false;
    }
    let name = path.rsplit('/').next().unwrap();
    ENV_TEMPLATES.contains(&name)
        || !(matches!(name, ".mcp.json" | ".envrc" | ".env" | ".ds_store" | "id_rsa" | "id_ed25519" | "id_ecdsa")
            || (name.starts_with(".env.") && name.len() > 5)
            || name.starts_with("._")
            || name.starts_with(".nfs")
            || name.contains(".baton-conflict-")
            || name.contains(".baton-tmp-")
            || KEY_FILES.iter().any(|ext| name.ends_with(ext)))
}

pub fn is_instruction(path: &str) -> bool {
    let path = path.to_lowercase();
    let parts: Vec<&str> = path.split('/').collect();
    if INSTRUCTIONS.contains(parts.last().unwrap()) || parts.contains(&".github") {
        return true;
    }
    match parts.iter().position(|p| *p == ".agents") {
        Some(i) => !(parts.get(i + 1) == Some(&"memory") && parts.len() > i + 2),
        None => false,
    }
}

pub fn in_scope(path: &str, scope: &Option<Vec<String>>) -> bool {
    scope.as_ref().is_none_or(|dirs| dirs.iter().any(|d| d == "." || path == d || path.strip_prefix(d.as_str()).is_some_and(|r| r.starts_with('/'))))
}

pub fn parent(path: &str) -> &str {
    path.rsplit_once('/').map_or("", |(dir, _)| dir)
}
pub fn join(dir: &str, name: &str) -> String {
    if dir.is_empty() { name.to_string() } else { format!("{dir}/{name}") }
}

#[cfg(test)]
mod tests {
    #[test]
    fn matches_the_hub() {
        let cases: serde_json::Value = serde_json::from_str(include_str!("../../test/paths.json")).unwrap();
        let each = |key: &str, check: &dyn Fn(&str) -> bool| {
            for p in cases[key].as_array().unwrap() {
                assert!(check(p.as_str().unwrap()), "{key}: {p}");
            }
        };
        each("syncable", &super::is_syncable);
        each("blocked", &|p| !super::is_syncable(p));
        each("instruction", &super::is_instruction);
        each("ordinary", &|p| !super::is_instruction(p));
    }
}
