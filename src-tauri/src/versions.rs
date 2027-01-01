//! The Python environments and the versions of Python and Node.js that this machine has, for the menus of the prompt.
//! It only lists files: it runs none of the programs it finds.

use std::env;
use std::fs::{self, File};
use std::io::Read;
use std::path::{Path, PathBuf};

use serde::Serialize;

use crate::platform::normalize;

/// A Python: the environment in the folder `path`, or the program `path` of `version`.
#[derive(Debug, PartialEq, Serialize)]
pub struct Python {
    path: String,
    version: String,
}

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PythonChoices {
    /// Environments of the folder and of those above it, nearest first.
    environments: Vec<Python>,
    conda: Vec<String>,
    installed: Vec<Python>,
    /// Whether the folder already has a `.venv`.
    has_venv: bool,
}

#[derive(Debug, Default, PartialEq, Serialize)]
pub struct NodeChoices {
    /// `nvm` or `fnm`; null when neither has a version.
    manager: Option<&'static str>,
    versions: Vec<String>,
    /// The version that a `.nvmrc` or `.node-version` of the project asks for.
    wanted: Option<String>,
}

const MAX_NAMES: usize = 500;
/// Most read of a file that states a version.
const MAX_VERSION_BYTES: u64 = 64 * 1024;
/// The versions 3.N looked for among the programs of the system.
const MIN_MINOR: u32 = 6;
const MAX_MINOR: u32 = 40;

fn names_in(dir: &Path) -> Vec<String> {
    let Ok(entries) = fs::read_dir(dir) else { return Vec::new() };
    let mut names: Vec<String> = entries.flatten().take(MAX_NAMES).filter_map(|entry| entry.file_name().into_string().ok()).collect();
    names.sort();
    names
}

/// The text of a file of a project, which could also be a link to a device or a pipe, without end.
fn small_text(path: &Path) -> Option<String> {
    let mut text = String::new();
    File::open(path.is_file().then_some(path)?).ok()?.take(MAX_VERSION_BYTES).read_to_string(&mut text).ok()?;
    Some(text)
}

/// The numbers of a version such as `v20.11.1`, `3.12` or `cpython-3.12.1-linux`; empty for another text.
fn numbers(version: &str) -> Vec<u32> {
    let start = version.find(|c: char| c.is_ascii_digit()).unwrap_or(version.len());
    let end = version[start..].find(|c: char| !c.is_ascii_digit() && c != '.').map_or(version.len(), |at| start + at);
    version[start..end].split('.').map_while(|part| part.parse().ok()).collect()
}

fn version_text(name: &str) -> String {
    numbers(name).iter().map(u32::to_string).collect::<Vec<_>>().join(".")
}

/// `dir` and the folders above it, without the home folder and what holds it.
fn project_dirs<'a>(dir: &'a Path, home: Option<&'a Path>) -> impl Iterator<Item = &'a Path> {
    dir.ancestors().take_while(move |dir| home != Some(*dir))
}

/// The environment in `dir`, with the version its `pyvenv.cfg` states.
fn environment(dir: &Path) -> Option<Python> {
    let config = small_text(&dir.join("pyvenv.cfg"))?;
    let version = config
        .lines()
        .filter_map(|line| line.split_once('='))
        .find(|(key, _)| matches!(key.trim(), "version" | "version_info"))
        .map_or(String::new(), |(_, value)| version_text(value));
    Some(Python { path: dir.to_str()?.to_string(), version })
}

fn environments(dir: &Path, home: Option<&Path>) -> Vec<Python> {
    project_dirs(dir, home).flat_map(|dir| names_in(dir).into_iter().filter_map(|name| environment(&dir.join(name)))).collect()
}

/// The Pythons that managers keep in one folder of `dir` for each version, as the program `program` in it.
fn versions_in(dir: &Path, program: &str) -> Vec<Python> {
    names_in(dir)
        .into_iter()
        .filter(|name| !numbers(name).is_empty())
        .map(|name| (dir.join(&name).join(program), version_text(&name)))
        .filter(|(path, _)| path.is_file())
        .filter_map(|(path, version)| Some(Python { path: path.to_str()?.to_string(), version }))
        .collect()
}

/// The programs `python3.N` of `dir`, asked one by one: a folder of programs can hold thousands of files.
fn programs_in(dir: &Path) -> Vec<Python> {
    (MIN_MINOR..=MAX_MINOR)
        .map(|minor| (dir.join(format!("python3.{minor}")), format!("3.{minor}")))
        .filter(|(path, _)| path.is_file())
        .filter_map(|(path, version)| Some(Python { path: path.to_str()?.to_string(), version }))
        .collect()
}

fn installed_pythons(home: &Path) -> Vec<Python> {
    let mut found = if cfg!(windows) {
        let local = env::var_os("LOCALAPPDATA").map_or_else(|| home.join("AppData/Local"), PathBuf::from);
        // `Python312`, whose number has no point.
        let mut found: Vec<Python> = names_in(&local.join("Programs/Python"))
            .into_iter()
            .filter_map(|name| {
                let minor = name.strip_prefix("Python3")?.split('-').next()?.to_string();
                let path = local.join("Programs/Python").join(&name).join("python.exe");
                (path.is_file() && minor.parse::<u32>().is_ok()).then_some(())?;
                Some(Python { path: path.to_str()?.to_string(), version: format!("3.{minor}") })
            })
            .collect();
        found.extend(versions_in(&home.join(".pyenv/pyenv-win/versions"), "python.exe"));
        found.extend(versions_in(&env::var_os("APPDATA").map_or_else(|| home.join("AppData/Roaming"), PathBuf::from).join("uv/python"), "python.exe"));
        found
    } else {
        let mut found = programs_in(Path::new("/usr/bin"));
        found.extend(programs_in(Path::new("/usr/local/bin")));
        found.extend(versions_in(&home.join(".pyenv/versions"), "bin/python"));
        found.extend(versions_in(&home.join(".local/share/uv/python"), "bin/python3"));
        found
    };
    found.sort_by_key(|python| std::cmp::Reverse(numbers(&python.version)));
    // uv keeps a link to each of its versions beside it.
    found.dedup_by(|next, kept| match (fs::canonicalize(&next.path), fs::canonicalize(&kept.path)) {
        (Ok(next), Ok(kept)) => next == kept,
        _ => false,
    });
    found
}

/// The Python environments near the folder `cwd` and the Pythons a new one can be made with.
#[tauri::command(async)]
pub fn python_choices(cwd: String) -> PythonChoices {
    let (Some(dir), Some(home)) = (normalize(&cwd, None).filter(|dir| dir.is_dir()), env::home_dir()) else {
        return PythonChoices::default();
    };
    let conda = fs::read_to_string(home.join(".conda/environments.txt")).unwrap_or_default();
    PythonChoices {
        environments: environments(&dir, Some(&home)),
        conda: conda.lines().filter(|path| Path::new(path).is_dir()).map(str::to_string).collect(),
        installed: installed_pythons(&home),
        has_venv: dir.join(".venv").exists(),
    }
}

/// Newest first.
fn node_versions(dir: &Path) -> Vec<String> {
    let mut versions: Vec<String> = names_in(dir).into_iter().filter(|name| name.starts_with('v') && numbers(name).len() == 3).collect();
    versions.sort_by_key(|version| std::cmp::Reverse(numbers(version)));
    versions
}

fn wanted_node(dir: &Path, home: Option<&Path>) -> Option<String> {
    let text = project_dirs(dir, home).find_map(|dir| [".nvmrc", ".node-version"].iter().find_map(|name| small_text(&dir.join(name))))?;
    let wanted = text.trim();
    let plain = !wanted.is_empty() && wanted.len() <= 40 && wanted.chars().all(|c| c.is_ascii_alphanumeric() || "./*-".contains(c));
    plain.then(|| wanted.to_string())
}

/// The versions of Node.js that a version manager has, and the one the project of the folder `cwd` asks for.
#[tauri::command(async)]
pub fn node_choices(cwd: String) -> NodeChoices {
    let Some(home) = env::home_dir() else { return NodeChoices::default() };
    let folder = |variable: &str, default: &str| env::var_os(variable).map_or_else(|| home.join(default), PathBuf::from);
    let places = if cfg!(windows) {
        let data = folder("APPDATA", "AppData/Roaming");
        [("nvm", folder("NVM_HOME", "AppData/Roaming/nvm")), ("fnm", data.join("fnm/node-versions"))]
    } else {
        [("nvm", folder("NVM_DIR", ".nvm").join("versions/node")), ("fnm", folder("FNM_DIR", ".local/share/fnm").join("node-versions"))]
    };
    let found = places.into_iter().map(|(manager, dir)| (manager, node_versions(&dir))).find(|(_, versions)| !versions.is_empty());
    NodeChoices {
        wanted: normalize(&cwd, None).and_then(|dir| wanted_node(&dir, Some(&home))),
        manager: found.as_ref().map(|(manager, _)| *manager),
        versions: found.map(|(_, versions)| versions).unwrap_or_default(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn numbers_reads_the_version_inside_a_name() {
        assert_eq!(numbers("v20.11.1"), [20, 11, 1]);
        assert_eq!(numbers("cpython-3.12.1-linux-x86_64-gnu"), [3, 12, 1]);
        assert_eq!(numbers("3.10.12.final.0"), [3, 10, 12]);
        assert!(numbers("system").is_empty());
    }

    #[test]
    fn choices_come_from_the_project_and_the_newest_version_goes_first() {
        let home = env::temp_dir().join(format!("tm-versions-test-{}", std::process::id()));
        let project = home.join("app");
        fs::create_dir_all(project.join("src")).unwrap();
        for (dir, config) in [(home.join("other"), "version = 3.9.1"), (project.join(".venv"), "home = /usr/bin\nversion = 3.10.12\n"), (project.join("src/env39"), "version_info = 3.9.7.final.0")] {
            fs::create_dir_all(&dir).unwrap();
            fs::write(dir.join("pyvenv.cfg"), config).unwrap();
        }
        fs::write(project.join(".nvmrc"), "20\n").unwrap();
        fs::create_dir_all(home.join("bin")).unwrap();
        for name in (0..MAX_NAMES).map(|n| format!("a{n}")).chain(["python3.12".to_string(), "python3-config".to_string()]) {
            fs::write(home.join("bin").join(name), "").unwrap();
        }
        for version in ["v9.1.0", "v20.11.1", "v20.9.0", "alias"] {
            fs::create_dir_all(home.join("node").join(version)).unwrap();
        }

        let found: Vec<(bool, String)> =
            environments(&project.join("src"), Some(&home)).into_iter().map(|python| (python.path.ends_with(".venv"), python.version)).collect();
        let wanted = wanted_node(&project.join("src"), Some(&home));
        let versions = node_versions(&home.join("node"));
        let programs: Vec<String> = programs_in(&home.join("bin")).into_iter().map(|python| python.version).collect();
        fs::write(project.join(".nvmrc"), "20; rm x\n").unwrap();
        let unsafe_wanted = wanted_node(&project, Some(&home));

        fs::remove_dir_all(&home).unwrap();
        assert_eq!(found, [(false, "3.9.7".to_string()), (true, "3.10.12".to_string())]);
        assert_eq!(programs, ["3.12"]);
        assert_eq!(wanted.as_deref(), Some("20"));
        assert_eq!(versions, ["v20.11.1", "v20.9.0", "v9.1.0"]);
        assert_eq!(unsafe_wanted, None);
    }

    #[test]
    #[cfg(unix)]
    fn small_text_refuses_a_link_to_a_device_without_end() {
        let link = env::temp_dir().join(format!("tm-versions-link-{}", std::process::id()));
        std::os::unix::fs::symlink("/dev/zero", &link).unwrap();

        let actual = small_text(&link);

        fs::remove_file(&link).unwrap();
        assert_eq!(actual, None);
    }
}
