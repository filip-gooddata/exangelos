use std::ffi::{CStr, OsStr, OsString};
use std::fmt;
use std::fs;
use std::io::{self, Read, Write};
use std::os::fd::AsRawFd;
use std::os::unix::ffi::OsStrExt;
use std::os::unix::net::UnixStream;
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::str::FromStr;
use std::thread;
use std::time::{Duration, Instant};

use serde_json::Value;

const TAP: &str = "filip-gooddata/exangelos";
const TAP_PATH: &str = "Taps/filip-gooddata/homebrew-exangelos";
const FORMULA_RECIPE: &str = "Formula/exangelos.rb";
const CASK_RECIPE: &str = "Casks/exangelos-app.rb";
const TAP_REF: &str = "refs/exangelos/tray-update";
const TAP_URL: &str = "https://github.com/filip-gooddata/homebrew-exangelos";
const FORMULA: &str = "filip-gooddata/exangelos/exangelos";
const CASK: &str = "filip-gooddata/exangelos/exangelos-app";
const RELEASES: &str = "https://github.com/filip-gooddata/exangelos/releases/download";
const BUNDLE: &str = "Exangelos.app";
const MIN_BREW_VERSION: Version = Version([7, 0, 7]);
const LABEL: &str = "exangelos.daemon";

#[derive(Debug)]
pub enum Error {
    Manual(&'static str),
    Failed(String),
    Relaunch,
    Busy,
}

impl Error {
    pub fn label(&self) -> &'static str {
        match self {
            Self::Manual(reason) => reason,
            Self::Failed(_) => "Exangelos update failed · check or retry",
            Self::Relaunch => "Open Exangelos to finish · macOS may require approval",
            Self::Busy => "An Exangelos update check is already running",
        }
    }

    pub fn can_retry_install(&self) -> bool {
        matches!(self, Self::Failed(_) | Self::Relaunch)
    }
}

impl fmt::Display for Error {
    fn fmt(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Failed(detail) => write!(out, "{} ({detail})", self.label()),
            _ => out.write_str(self.label()),
        }
    }
}

const MANUAL: Error = Error::Manual("Updates are managed by your installer");
const SERVICE: Error = Error::Manual("Update manually · Homebrew user daemon required");
const PACKAGE: Error = Error::Manual("Update manually · Homebrew package pair is unavailable");
const BREW_CONFIG: Error =
    Error::Manual("Update manually · Homebrew environment configuration is active");
const BREW_RUNTIME: Error = Error::Manual("Update manually · Homebrew runtime is unavailable");
const PKGCONF: Error = Error::Manual("Update manually · Homebrew needs to repair pkgconf");
const PINNED: Error = Error::Manual("Update manually · a Homebrew package is pinned");
const TAP_STATE: Error = Error::Manual("Update manually · Exangelos Homebrew tap is modified");

#[derive(Clone, Copy, Debug, Eq, Ord, PartialEq, PartialOrd)]
pub struct Version([u32; 3]);

impl FromStr for Version {
    type Err = Error;

    fn from_str(text: &str) -> Result<Self, Error> {
        let parts: Vec<_> = text.split('.').collect();
        let [major, minor, patch] = parts.as_slice() else {
            return Err(PACKAGE);
        };
        let parse = |part: &str| part.parse::<u32>().map_err(|_| PACKAGE);
        let version = Self([parse(major)?, parse(minor)?, parse(patch)?]);
        if version.to_string() != text {
            return Err(PACKAGE);
        }
        Ok(version)
    }
}

impl fmt::Display for Version {
    fn fmt(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
        let [major, minor, patch] = self.0;
        write!(out, "{major}.{minor}.{patch}")
    }
}

pub enum Status {
    Current(Version),
    Available(Version),
    RelaunchNeeded(Version),
    Relaunched,
}

impl Status {
    pub fn label(&self) -> String {
        match self {
            Self::Current(version) => format!("Exangelos {version} is up to date"),
            Self::Available(version) => format!("Exangelos {version} is available"),
            Self::RelaunchNeeded(version) => {
                format!("Exangelos {version} ready to finish updating")
            }
            Self::Relaunched => "Exangelos relaunched".into(),
        }
    }

    pub fn can_install(&self) -> bool {
        matches!(self, Self::Available(_) | Self::RelaunchNeeded(_))
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
struct Pair {
    target: Version,
    formula: Version,
    cask: Version,
}

impl Pair {
    fn read(
        value: &Value,
        commit: &str,
        installed_formula: Version,
        installed_cask: Version,
    ) -> Result<Self, Error> {
        let [formula] = array(&value["formulae"])? else {
            return Err(PACKAGE);
        };
        let [cask] = array(&value["casks"])? else {
            return Err(PACKAGE);
        };
        let target: Version = string(&formula["versions"]["stable"])?.parse()?;
        if formula["pinned"] == true || cask["pinned"] == true {
            return Err(PINNED);
        }
        if formula["full_name"] != FORMULA
            || cask["full_token"] != CASK
            || formula["tap"] != TAP
            || cask["tap"] != TAP
            || formula["tap_git_head"] != commit
            || cask["tap_git_head"] != commit
            || formula["pinned"] != false
            || cask["pinned"] != false
            || formula["revision"] != 0
            || string(&cask["version"])?.parse::<Version>()? != target
            || cask["installed"] != installed_cask.to_string()
            || installed_formula > target
            || installed_cask > target
        {
            return Err(PACKAGE);
        }
        let installed = array(&formula["installed"])?;
        if !installed
            .iter()
            .any(|entry| entry["version"] == installed_formula.to_string())
            || [
                "dependencies",
                "build_dependencies",
                "recommended_dependencies",
                "optional_dependencies",
            ]
            .iter()
            .any(|key| !formula[*key].as_array().is_some_and(Vec::is_empty))
            || cask["depends_on"] != serde_json::json!({ "formula": [FORMULA] })
        {
            return Err(PACKAGE);
        }
        let [artifact] = array(&cask["artifacts"])? else {
            return Err(PACKAGE);
        };
        if artifact["app"] != serde_json::json!([BUNDLE]) {
            return Err(PACKAGE);
        }

        let base = format!("{RELEASES}/v{target}");
        let formula_url = string(&formula["urls"]["stable"]["url"])?;
        let cask_url = string(&cask["url"])?;
        let checksums = [
            string(&formula["urls"]["stable"]["checksum"])?,
            string(&cask["sha256"])?,
        ];
        if ![("arm64", "aarch64"), ("x64", "x64")]
            .iter()
            .any(|(binary, app)| {
                formula_url == format!("{base}/exangelos-{target}-darwin-{binary}.tar.gz")
                    && cask_url == format!("{base}/Exangelos_{target}_{app}.dmg")
            })
            || checksums.iter().any(|checksum| {
                checksum.len() != 64 || !checksum.bytes().all(|byte| byte.is_ascii_hexdigit())
            })
        {
            return Err(PACKAGE);
        }

        Ok(Self {
            target,
            formula: installed_formula,
            cask: installed_cask,
        })
    }

    fn next(self) -> Option<(&'static str, &'static str)> {
        if self.formula != self.target {
            Some(("--formula", FORMULA))
        } else if self.cask != self.target {
            Some(("--cask", CASK))
        } else {
            None
        }
    }
}

struct InstalledCask {
    version: Version,
    appdir: PathBuf,
}

pub struct Update {
    pair: Pair,
    app: Version,
    daemon: Version,
    tap: TapSnapshot,
}

impl Update {
    pub fn status(&self) -> Status {
        if self.pair.next().is_some() {
            Status::Available(self.pair.target)
        } else if self.app != self.pair.target || self.daemon != self.pair.target {
            Status::RelaunchNeeded(self.pair.target)
        } else {
            Status::Current(self.pair.target)
        }
    }

    pub fn available(&self) -> bool {
        self.status().can_install()
    }
}

pub struct Updater {
    home: PathBuf,
    bundle: PathBuf,
    running: Version,
    prefix: PathBuf,
    brew_repository: PathBuf,
    socket: PathBuf,
    state: PathBuf,
}

impl Updater {
    pub fn new(running: &str, state: PathBuf) -> Result<Self, Error> {
        let bundle = std::env::current_exe()
            .ok()
            .and_then(|path| path.ancestors().nth(3).map(Path::to_path_buf))
            .filter(|path| path.file_name() == Some(OsStr::new(BUNDLE)))
            .ok_or(MANUAL)?;
        let home = std::env::var_os("HOME")
            .map(PathBuf::from)
            .filter(|path| path.is_absolute())
            .ok_or(MANUAL)?;
        let core = crate::sidecar::core_path().map_err(|_| MANUAL)?;
        let prefix = ["/opt/homebrew", "/usr/local"]
            .map(PathBuf::from)
            .into_iter()
            .find(|prefix| {
                core == prefix.join("bin/exangelos") && prefix.join("bin/brew").is_file()
            })
            .ok_or(MANUAL)?;
        let brew_repository = prefix
            .join("bin/brew")
            .canonicalize()
            .ok()
            .and_then(|path| path.ancestors().nth(2).map(Path::to_path_buf))
            .ok_or(BREW_RUNTIME)?;
        let socket = crate::socket::daemon_socket_path(|key| std::env::var(key).ok())
            .map_err(|_| SERVICE)?;
        // SAFETY: getuid takes no arguments and returns the current real uid.
        if unsafe { libc::getuid() } == 0 {
            return Err(SERVICE);
        }
        Ok(Self {
            home,
            bundle,
            running: running.parse()?,
            prefix,
            brew_repository,
            socket,
            state,
        })
    }

    pub fn check(&self) -> Result<Update, Error> {
        self.compatible_brew_config()?;
        let (_, daemon) = self.service()?;
        let formula = self.installed_formula(None)?;
        let cask = self.installed_cask(None)?.version;
        if self
            .prefix
            .join("var/homebrew/pinned/exangelos")
            .is_symlink()
            || self
                .prefix
                .join("var/homebrew/pinned_casks/exangelos-app")
                .exists()
        {
            return Err(PINNED);
        }
        let tap = self.fetch_tap()?;
        let target = tap.version()?;
        if self.running > cask
            || [formula, cask, daemon]
                .into_iter()
                .any(|version| version > target)
        {
            return Err(PACKAGE);
        }
        Ok(Update {
            pair: Pair {
                target,
                formula,
                cask,
            },
            app: self.running,
            daemon,
            tap,
        })
    }

    pub fn install(&self, expected: Update) -> Result<Status, Error> {
        let user_config = self.compatible_brew_config()?;
        let target = expected.pair.target;
        let appdir = self.installed_cask(None)?.appdir;
        let library = expected
            .tap
            .stage(&self.brew_repository.join("Library/Homebrew"))?;
        let brew = IsolatedBrew {
            home: &self.home,
            prefix: &self.prefix,
            repository: &self.brew_repository,
            library: library.path(),
            user_config: &user_config,
            commit: &expected.tap.commit,
        };
        brew.prepare()?;
        let mut current = self.inspect(&brew, &appdir, None)?;
        verify_target(target, current.target)?;

        for (installed, kind, name) in [
            (current.formula, "--formula", FORMULA),
            (current.cask, "--cask", CASK),
        ] {
            if installed != target {
                brew.upgrade(kind, name, &appdir, true)?;
                brew.run("fetch", [kind, name])?;
            }
        }
        if current.next().is_some() {
            expected.tap.activate()?;
        }

        while let Some((kind, name)) = current.next() {
            if self.inspect(&brew, &appdir, None)? != current {
                return Err(changed());
            }
            brew.upgrade(kind, name, &appdir, false)?;
            current = self.inspect(&brew, &appdir, Some(kind))?;
            verify_target(target, current.target)?;
            if current.next() == Some((kind, name)) {
                return Err(Error::Failed(format!(
                    "Homebrew did not upgrade {name} to {target}"
                )));
            }
        }

        let (_, daemon) = self.service()?;
        if daemon != target {
            let job = service_target();
            run(
                "/bin/launchctl",
                &["kill".as_ref(), "SIGTERM".as_ref(), job.as_ref()],
            )?;
            let deadline = Instant::now() + Duration::from_secs(20);
            while !matches!(self.service(), Ok((_, version)) if version == target) {
                if Instant::now() >= deadline {
                    return Err(Error::Failed(
                        "the upgraded user daemon did not answer".into(),
                    ));
                }
                thread::sleep(Duration::from_millis(500));
            }
        }
        if self.running == target {
            return Ok(Status::Current(target));
        }
        self.relaunch(target)?;
        Ok(Status::Relaunched)
    }

    fn compatible_brew_config(&self) -> Result<PathBuf, Error> {
        let user_config = brew_user_config(&self.home, std::env::vars_os())?;
        for path in [
            PathBuf::from("/etc/homebrew/brew.env"),
            self.prefix.join("etc/homebrew/brew.env"),
            user_config.join("brew.env"),
        ] {
            check_brew_env(&path)?;
        }
        Ok(user_config)
    }

    fn inspect(
        &self,
        brew: &IsolatedBrew<'_>,
        appdir: &Path,
        upgraded: Option<&str>,
    ) -> Result<Pair, Error> {
        self.service()?;
        let installed_cask =
            self.installed_cask((upgraded == Some("--cask")).then_some(brew.commit))?;
        if installed_cask.appdir != appdir {
            return Err(changed());
        }
        let installed_formula =
            self.installed_formula((upgraded == Some("--formula")).then_some(brew.commit))?;
        let info = brew.run("info", ["--json=v2", FORMULA, CASK])?;
        Pair::read(
            &json(&info)?,
            brew.commit,
            installed_formula,
            installed_cask.version,
        )
    }

    fn installed_formula(&self, commit: Option<&str>) -> Result<Version, Error> {
        let executable = self
            .prefix
            .join("opt/exangelos/bin/exangelos")
            .canonicalize()
            .map_err(|_| MANUAL)?;
        let version = self.cellar_version(&executable)?;
        let receipt = executable
            .ancestors()
            .nth(2)
            .ok_or(MANUAL)?
            .join("INSTALL_RECEIPT.json");
        verify_receipt(&read_json(&receipt)?, commit)?;
        Ok(version)
    }

    fn installed_cask(&self, commit: Option<&str>) -> Result<InstalledCask, Error> {
        let directory = self.prefix.join("Caskroom/exangelos-app/.metadata");
        let receipt = read_json(&directory.join("INSTALL_RECEIPT.json"))?;
        let version: Version = string(&receipt["source"]["version"])?.parse()?;
        verify_receipt(&receipt, commit)?;
        let config = read_json(&directory.join("config.json"))?;
        let appdir = installed_appdir(&config, &self.home, &self.bundle)?;
        let info = plist_json(&self.bundle.join("Contents/Info.plist"))?;
        if info["CFBundleIdentifier"] != "dev.exangelos.tray"
            || string(&info["CFBundleShortVersionString"])?.parse::<Version>()? != version
        {
            return Err(MANUAL);
        }
        Ok(InstalledCask { version, appdir })
    }

    fn cellar_version(&self, executable: &Path) -> Result<Version, Error> {
        let cellar = self
            .prefix
            .join("Cellar/exangelos")
            .canonicalize()
            .map_err(|_| MANUAL)?;
        let within = executable.strip_prefix(cellar).map_err(|_| SERVICE)?;
        let mut components = within.components();
        let version = components
            .next()
            .and_then(|part| part.as_os_str().to_str())
            .ok_or(SERVICE)?;
        if components.as_path() != Path::new("bin/exangelos") {
            return Err(SERVICE);
        }
        version.parse()
    }

    fn service(&self) -> Result<(i32, Version), Error> {
        let plist = self
            .home
            .join(format!("Library/LaunchAgents/{LABEL}.plist"));
        let executable = self.prefix.join("opt/exangelos/bin/exangelos");
        let definition = plist_json(&plist).map_err(|_| SERVICE)?;
        let arguments = serde_json::json!([executable, "daemon"]);
        if definition["Label"] != LABEL
            || definition["ProgramArguments"] != arguments
            || definition["KeepAlive"] != true
        {
            return Err(SERVICE);
        }

        let job = service_target();
        let details =
            run("/bin/launchctl", &["print".as_ref(), job.as_ref()]).map_err(|_| SERVICE)?;
        let path = launchctl_field(&details, "path").map(Path::new);
        let pid: i32 = launchctl_field(&details, "pid")
            .and_then(|value| value.parse().ok())
            .ok_or(SERVICE)?;
        if path != Some(plist.as_path())
            || launchctl_field(&details, "program").map(Path::new) != Some(executable.as_path())
            || pid <= 0
            || peer_pid(&self.socket)? != pid
        {
            return Err(SERVICE);
        }

        let mut bytes = [0; libc::PROC_PIDPATHINFO_MAXSIZE as usize];
        // SAFETY: the array is writable for exactly the length passed to proc_pidpath.
        let size =
            unsafe { libc::proc_pidpath(pid, bytes.as_mut_ptr().cast(), bytes.len() as u32) };
        if size <= 0 {
            return Err(SERVICE);
        }
        let path = CStr::from_bytes_until_nul(&bytes).map_err(|_| SERVICE)?;
        let executable = Path::new(OsStr::from_bytes(path.to_bytes()));
        Ok((pid, self.cellar_version(executable)?))
    }

    fn fetch_tap(&self) -> Result<TapSnapshot, Error> {
        let repo = self.brew_repository.join("Library").join(TAP_PATH);
        let head = tap_head(&repo)?;
        git(
            &repo,
            &[
                "fetch",
                "--no-tags",
                "--no-recurse-submodules",
                "--no-write-fetch-head",
                TAP_URL,
                &format!("refs/heads/main:{TAP_REF}"),
            ],
        )?;
        let commit = git(
            &repo,
            &["rev-parse", "--verify", &format!("{TAP_REF}^{{commit}}")],
        )?;
        git(&repo, &["merge-base", "--is-ancestor", &head, &commit]).map_err(|_| TAP_STATE)?;
        Ok(TapSnapshot { repo, commit })
    }

    fn relaunch(&self, version: Version) -> Result<(), Error> {
        let request = relaunch_token();
        let version = version.to_string();
        let ready = self.state.join(format!("update-ready-{request}"));
        let result = run(
            "/usr/bin/open",
            &[
                "-n".as_ref(),
                "-g".as_ref(),
                "-a".as_ref(),
                self.bundle.as_os_str(),
                "--args".as_ref(),
                "--exangelos-update-ready".as_ref(),
                request.as_ref(),
            ],
        );
        if let Err(error) = result {
            eprintln!("opening the updated Exangelos tray failed: {error}");
            return Err(Error::Relaunch);
        }
        let deadline = Instant::now() + Duration::from_secs(20);
        while Instant::now() < deadline {
            if fs::read_to_string(&ready).ok().as_deref() == Some(version.as_str()) {
                let _ = fs::remove_file(ready);
                return Ok(());
            }
            thread::sleep(Duration::from_millis(250));
        }
        let _ = fs::remove_file(ready);
        Err(Error::Relaunch)
    }
}

pub fn signal_ready(directory: &Path, version: &str) {
    let mut args = std::env::args().skip(1);
    let Some(token) = args
        .find(|arg| arg == "--exangelos-update-ready")
        .and_then(|_| args.next())
    else {
        return;
    };
    if token.len() > 64
        || token.is_empty()
        || !token
            .bytes()
            .all(|byte| byte.is_ascii_digit() || byte == b'-')
    {
        return;
    }
    if let Ok(mut file) = fs::File::create_new(directory.join(format!("update-ready-{token}"))) {
        let _ = file.write_all(version.as_bytes());
    }
}

fn verify_receipt(receipt: &Value, commit: Option<&str>) -> Result<(), Error> {
    let source = &receipt["source"];
    if source["tap"] != TAP {
        return Err(MANUAL);
    }
    if commit.is_some_and(|expected| source["tap_git_head"] != expected) {
        return Err(changed());
    }
    Ok(())
}

fn brew_user_config(
    home: &Path,
    environment: impl IntoIterator<Item = (OsString, OsString)>,
) -> Result<PathBuf, Error> {
    let mut xdg = None;
    let mut brew_xdg = None;
    for (key, value) in environment {
        match key.as_bytes() {
            b"XDG_CONFIG_HOME" => xdg = Some(value).filter(|path| !path.is_empty()),
            b"HOMEBREW_XDG_CONFIG_HOME" => brew_xdg = Some(value).filter(|path| !path.is_empty()),
            b"HOMEBREW_PREFIX" | b"HOMEBREW_CELLAR" | b"HOMEBREW_REPOSITORY" => {}
            name if name.starts_with(b"HOMEBREW_") => return Err(BREW_CONFIG),
            _ => {}
        }
    }
    Ok(xdg.or(brew_xdg).map_or_else(
        || home.join(".homebrew"),
        |path| PathBuf::from(path).join("homebrew"),
    ))
}

fn check_brew_env(path: &Path) -> Result<(), Error> {
    match fs::read_to_string(path) {
        Ok(contents)
            if contents.lines().all(|line| {
                let line = line.trim_start();
                line.is_empty() || line.starts_with('#')
            }) =>
        {
            Ok(())
        }
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(()),
        _ => Err(BREW_CONFIG),
    }
}

fn installed_appdir(config: &Value, home: &Path, bundle: &Path) -> Result<PathBuf, Error> {
    let appdir = ["explicit", "env", "default"]
        .into_iter()
        .find_map(|section| config[section].get("appdir"))
        .ok_or(MANUAL)?;
    let appdir = string(appdir)?;
    let appdir = appdir
        .strip_prefix("~/")
        .map_or_else(|| PathBuf::from(appdir), |path| home.join(path));
    if !appdir.is_absolute() {
        return Err(MANUAL);
    }
    let appdir = appdir.canonicalize().map_err(|_| MANUAL)?;
    if appdir.join(BUNDLE) != bundle || bundle.canonicalize().map_err(|_| MANUAL)? != bundle {
        return Err(MANUAL);
    }
    Ok(appdir)
}

fn appdir_flag(appdir: &Path) -> OsString {
    let mut flag = OsString::from("--appdir=");
    flag.push(appdir);
    flag
}

fn relaunch_token() -> String {
    let elapsed = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default();
    format!("{}-{}", std::process::id(), elapsed.as_nanos())
}

struct IsolatedBrew<'a> {
    home: &'a Path,
    prefix: &'a Path,
    repository: &'a Path,
    library: &'a Path,
    user_config: &'a Path,
    commit: &'a str,
}

impl IsolatedBrew<'_> {
    fn prepare(&self) -> Result<(), Error> {
        let config = self.library.join("user-config");
        fs::create_dir(&config).map_err(|err| Error::Failed(err.to_string()))?;
        let trust = self.user_config.join("trust.json");
        if let Err(err) = fs::copy(trust, config.join("trust.json")) {
            if err.kind() != io::ErrorKind::NotFound {
                return Err(Error::Failed(err.to_string()));
            }
        }
        let vendor = self.library.join("Homebrew/vendor");
        let version =
            fs::read_to_string(vendor.join("portable-ruby-version")).map_err(|_| BREW_RUNTIME)?;
        let ruby = vendor.join("portable-ruby/current");
        if ruby.canonicalize().map_err(|_| BREW_RUNTIME)?
            != vendor
                .join("portable-ruby")
                .canonicalize()
                .map_err(|_| BREW_RUNTIME)?
                .join(version.trim())
            || !ruby.join("bin/ruby").is_file()
            || !ruby.join("bin/bundle").is_file()
            || !self.library.join("Homebrew/brew.sh").is_file()
        {
            return Err(BREW_RUNTIME);
        }
        let release = self.run("--version", std::iter::empty::<&str>())?;
        let version = release
            .strip_prefix("Homebrew ")
            .and_then(|release| release.split(['-', '\n', ' ']).next())
            .and_then(|version| version.parse::<Version>().ok())
            .ok_or(BREW_RUNTIME)?;
        let repo = self.run("--repository", [TAP])?;
        if version < MIN_BREW_VERSION
            || version.0[0] != MIN_BREW_VERSION.0[0]
            || Path::new(&repo) != self.library.join(TAP_PATH)
        {
            return Err(BREW_RUNTIME);
        }
        Ok(())
    }

    fn upgrade(&self, kind: &str, name: &str, appdir: &Path, dry_run: bool) -> Result<(), Error> {
        let mut command = self.command("upgrade", [kind, name]);
        if kind == "--cask" {
            command.arg(appdir_flag(appdir));
        }
        if dry_run {
            command.arg("--dry-run");
        }
        let (stdout, stderr) = captured_output(command)?;
        let repair = "pkgconf would be reinstalled due to macOS version mismatch";
        if dry_run && (stdout.contains(repair) || stderr.contains(repair)) {
            return Err(PKGCONF);
        }
        Ok(())
    }

    fn run(
        &self,
        action: &str,
        args: impl IntoIterator<Item = impl AsRef<OsStr>>,
    ) -> Result<String, Error> {
        output(self.command(action, args))
    }

    fn command(&self, action: &str, args: impl IntoIterator<Item = impl AsRef<OsStr>>) -> Command {
        let mut brew = command("/bin/bash");
        brew.arg("-p")
            .arg(self.library.join("Homebrew/brew.sh"))
            .arg(action)
            .args(args)
            .current_dir(self.library)
            .env("HOME", self.home)
            .env(
                "HOMEBREW_USER_CONFIG_HOME",
                self.library.join("user-config"),
            )
            .env("HOMEBREW_PREFIX", self.prefix)
            .env("HOMEBREW_REPOSITORY", self.repository)
            .env("HOMEBREW_LIBRARY", self.library)
            .envs([
                ("HOMEBREW_BREW_FILE", "/usr/bin/false"),
                ("GIT_CONFIG_NOSYSTEM", "1"),
                ("GIT_CONFIG_GLOBAL", "/dev/null"),
                ("GIT_NO_REPLACE_OBJECTS", "1"),
                ("HOMEBREW_NO_AUTO_UPDATE", "1"),
                ("HOMEBREW_NO_INSTALL_CLEANUP", "1"),
                ("HOMEBREW_NO_INSTALLED_DEPENDENTS_CHECK", "1"),
                ("HOMEBREW_NO_ANALYTICS", "1"),
                ("HOMEBREW_NO_SUDO", "1"),
                ("HOMEBREW_FORBIDDEN_FORMULAE", "pkgconf"),
                ("HOMEBREW_NO_UPGRADE_QUIT_CASKS", "1"),
                ("NONINTERACTIVE", "1"),
            ]);
        brew
    }
}

struct TapSnapshot {
    repo: PathBuf,
    commit: String,
}

impl TapSnapshot {
    fn version(&self) -> Result<Version, Error> {
        let read = |file: &str| git(&self.repo, &["show", &format!("{}:{file}", self.commit)]);
        let formula = read(FORMULA_RECIPE)?;
        let cask = read(CASK_RECIPE)?;
        let version = recipe_version(&formula)?;
        if recipe_version(&cask)? != version || cask.contains("sha256 :no_check") {
            return Err(PACKAGE);
        }
        Ok(version)
    }

    fn stage(&self, homebrew_code: &Path) -> Result<tempfile::TempDir, Error> {
        let library = tempfile::tempdir().map_err(|err| Error::Failed(err.to_string()))?;
        let repo = library.path().join(TAP_PATH);
        fs::create_dir_all(&repo).map_err(|err| Error::Failed(err.to_string()))?;
        std::os::unix::fs::symlink(homebrew_code, library.path().join("Homebrew"))
            .map_err(|err| Error::Failed(err.to_string()))?;
        git(&repo, &["init", "--quiet", "--template="])?;
        git(&repo, &["remote", "add", "origin", TAP_URL])?;
        let source = self.repo.to_str().ok_or(TAP_STATE)?;
        git(
            &repo,
            &[
                "-c",
                "protocol.file.allow=always",
                "fetch",
                "--quiet",
                "--no-tags",
                "--no-recurse-submodules",
                "--update-shallow",
                "--depth=1",
                source,
                &self.commit,
            ],
        )?;
        git(&repo, &["update-ref", "--no-deref", "HEAD", &self.commit])?;
        for path in [FORMULA_RECIPE, CASK_RECIPE] {
            let entry = git(&repo, &["ls-tree", "HEAD", "--", path])?;
            if !entry.starts_with("100644 blob ") {
                return Err(PACKAGE);
            }
        }
        git(
            &repo,
            &["checkout", "HEAD", "--", FORMULA_RECIPE, CASK_RECIPE],
        )?;
        Ok(library)
    }

    fn activate(&self) -> Result<(), Error> {
        if tap_head(&self.repo)? != self.commit {
            git(&self.repo, &["merge", "--ff-only", &self.commit]).map_err(|_| TAP_STATE)?;
        }
        if tap_head(&self.repo)? != self.commit {
            return Err(changed());
        }
        Ok(())
    }
}

fn tap_head(repo: &Path) -> Result<String, Error> {
    if !repo.join(".git").is_dir() {
        return Err(TAP_STATE);
    }
    let origin = git(repo, &["remote", "get-url", "origin"])?;
    if ![TAP_URL, &format!("{TAP_URL}.git")].contains(&origin.as_str())
        || git(repo, &["branch", "--show-current"])? != "main"
        || !git(repo, &["status", "--porcelain", "--untracked-files=all"])?.is_empty()
    {
        return Err(TAP_STATE);
    }
    git(repo, &["rev-parse", "--verify", "HEAD"])
}

fn recipe_version(recipe: &str) -> Result<Version, Error> {
    let mut versions = recipe
        .lines()
        .filter_map(|line| line.trim().strip_prefix("version \"")?.strip_suffix('"'));
    let version = versions.next().ok_or(PACKAGE)?.parse()?;
    if versions.next().is_some() {
        return Err(PACKAGE);
    }
    Ok(version)
}

fn changed() -> Error {
    Error::Failed("the Homebrew package pair changed during the update".into())
}

fn verify_target(expected: Version, actual: Version) -> Result<(), Error> {
    if actual == expected {
        Ok(())
    } else {
        Err(changed())
    }
}

fn array(value: &Value) -> Result<&[Value], Error> {
    value.as_array().map(Vec::as_slice).ok_or(PACKAGE)
}

fn string(value: &Value) -> Result<&str, Error> {
    value.as_str().ok_or(PACKAGE)
}

fn json(text: &str) -> Result<Value, Error> {
    serde_json::from_str(text).map_err(|error| Error::Failed(error.to_string()))
}

fn read_json(path: &Path) -> Result<Value, Error> {
    json(&fs::read_to_string(path).map_err(|_| MANUAL)?)
}

fn plist_json(path: &Path) -> Result<Value, Error> {
    json(&run(
        "/usr/bin/plutil",
        &[
            "-convert".as_ref(),
            "json".as_ref(),
            "-o".as_ref(),
            "-".as_ref(),
            path.as_os_str(),
        ],
    )?)
}

fn service_target() -> String {
    // SAFETY: getuid takes no arguments and returns the current real uid.
    let uid = unsafe { libc::getuid() };
    format!("gui/{uid}/{LABEL}")
}

fn launchctl_field<'a>(details: &'a str, field: &str) -> Option<&'a str> {
    details.lines().find_map(|line| {
        let (key, value) = line.strip_prefix('\t')?.split_once(" = ")?;
        (key == field).then_some(value)
    })
}

fn peer_pid(socket: &Path) -> Result<i32, Error> {
    let stream = UnixStream::connect(socket).map_err(|_| SERVICE)?;
    let mut pid: libc::pid_t = 0;
    let mut size = size_of::<libc::pid_t>() as libc::socklen_t;
    // SAFETY: stream owns the fd and getsockopt receives writable pointers of the declared size.
    let result = unsafe {
        libc::getsockopt(
            stream.as_raw_fd(),
            libc::SOL_LOCAL,
            libc::LOCAL_PEERPID,
            (&mut pid as *mut libc::pid_t).cast(),
            &mut size,
        )
    };
    if result == 0 && size as usize == size_of::<libc::pid_t>() {
        Ok(pid)
    } else {
        Err(SERVICE)
    }
}

fn git(repository: &Path, args: &[&str]) -> Result<String, Error> {
    let mut command = command("/usr/bin/git");
    command
        .current_dir(repository)
        .args([
            "-c",
            "core.hooksPath=/dev/null",
            "-c",
            "fetch.recurseSubmodules=false",
            "-c",
            "maintenance.auto=false",
            "-c",
            "http.sslVerify=true",
            "-c",
            "protocol.allow=never",
            "-c",
            "protocol.https.allow=always",
        ])
        .args(args)
        .envs([
            ("GIT_TERMINAL_PROMPT", "0"),
            ("GIT_CONFIG_NOSYSTEM", "1"),
            ("GIT_CONFIG_GLOBAL", "/dev/null"),
            ("GIT_NO_REPLACE_OBJECTS", "1"),
        ]);
    output(command)
}

fn run(program: &str, args: &[&OsStr]) -> Result<String, Error> {
    let mut command = command(program);
    command.args(args);
    output(command)
}

fn command(program: impl AsRef<OsStr>) -> Command {
    let mut result = Command::new(program);
    result
        .env_clear()
        .env("PATH", "/usr/bin:/bin:/usr/sbin:/sbin")
        .env("LC_ALL", "C")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .process_group(0);
    if let Some(home) = std::env::var_os("HOME") {
        result.env("HOME", home);
    }
    result
}

fn read_output(mut reader: impl Read) -> io::Result<Vec<u8>> {
    let mut captured = Vec::new();
    (&mut reader)
        .take(4 * 1024 * 1024)
        .read_to_end(&mut captured)?;
    io::copy(&mut reader, &mut io::sink())?;
    Ok(captured)
}

fn output(command: Command) -> Result<String, Error> {
    captured_output(command).map(|(stdout, _)| stdout)
}

fn captured_output(mut command: Command) -> Result<(String, String), Error> {
    let program = command.get_program().to_string_lossy().into_owned();
    let mut child = command
        .spawn()
        .map_err(|error| Error::Failed(format!("{program}: {error}")))?;
    let stdout = child.stdout.take().expect("stdout configured as a pipe");
    let stderr = child.stderr.take().expect("stderr configured as a pipe");
    let out = thread::spawn(move || read_output(stdout));
    let err = thread::spawn(move || read_output(stderr));
    let deadline = Instant::now() + Duration::from_secs(300);
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if Instant::now() < deadline => thread::sleep(Duration::from_millis(50)),
            _ => {
                // SAFETY: Command created this child as the leader of its own process group.
                unsafe { libc::kill(-(child.id() as i32), libc::SIGKILL) };
                let _ = child.wait();
                return Err(Error::Failed(format!("{program} did not finish")));
            }
        }
    };
    let collect = |reader: thread::JoinHandle<io::Result<Vec<u8>>>| {
        reader
            .join()
            .ok()
            .and_then(Result::ok)
            .map(|bytes| String::from_utf8_lossy(&bytes).trim().to_owned())
            .ok_or_else(|| Error::Failed(format!("could not read output from {program}")))
    };
    if !status.success() {
        return Err(Error::Failed(format!(
            "{program} {status}: {}",
            collect(err)?
        )));
    }
    Ok((collect(out)?, collect(err)?))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const SHA: &str = "bbd930254e1dbee1e8dac232df4b08667910688e";

    fn metadata(target: &str, formula: &str, cask: &str) -> Value {
        let base = format!("{RELEASES}/v{target}");
        json!({
            "formulae": [{
                "full_name": FORMULA,
                "tap": TAP,
                "tap_git_head": SHA,
                "pinned": false,
                "revision": 0,
                "versions": {"stable": target},
                "urls": {"stable": {
                    "url": format!("{base}/exangelos-{target}-darwin-arm64.tar.gz"),
                    "checksum": "b".repeat(64),
                }},
                "installed": [{"version": formula}, {"version": "0.1.40"}],
                "dependencies": [],
                "build_dependencies": [],
                "recommended_dependencies": [],
                "optional_dependencies": []
            }],
            "casks": [{
                "full_token": CASK,
                "tap": TAP,
                "tap_git_head": SHA,
                "version": target,
                "installed": cask,
                "pinned": false,
                "url": format!("{base}/Exangelos_{target}_aarch64.dmg"),
                "sha256": "a".repeat(64),
                "artifacts": [{"app": [BUNDLE]}],
                "depends_on": {"formula": [FORMULA]}
            }]
        })
    }

    fn pair(target: &str, formula: &str, cask: &str) -> Result<Pair, Error> {
        Pair::read(
            &metadata(target, formula, cask),
            SHA,
            formula.parse()?,
            cask.parse()?,
        )
    }

    #[test]
    fn updates_formula_first_then_resumes_with_cask() {
        let current = pair("0.1.60", "0.1.56", "0.1.56").unwrap();
        assert_eq!(current.next(), Some(("--formula", FORMULA)));
        let partial = pair("0.1.60", "0.1.60", "0.1.56").unwrap();
        assert_eq!(partial.next(), Some(("--cask", CASK)));
        let paired = pair("0.1.60", "0.1.60", "0.1.60").unwrap();
        assert_eq!(paired.next(), None);
    }

    #[test]
    fn finishing_a_partial_update_distinguishes_live_versions_from_receipts() {
        let pair = pair("0.1.60", "0.1.60", "0.1.60").unwrap();
        let old = "0.1.56".parse().unwrap();
        let current = pair.target;
        let status = |app, daemon| {
            Update {
                pair,
                app,
                daemon,
                tap: TapSnapshot {
                    repo: PathBuf::new(),
                    commit: String::new(),
                },
            }
            .status()
        };
        assert!(matches!(status(old, old), Status::RelaunchNeeded(_)));
        assert!(matches!(status(old, current), Status::RelaunchNeeded(_)));
        assert!(matches!(status(current, old), Status::RelaunchNeeded(_)));
        assert!(matches!(status(current, current), Status::Current(_)));
    }

    #[test]
    fn rejects_split_publications_pins_and_unexpected_dependencies() {
        let old = "0.1.56".parse().unwrap();
        let fixture = metadata("0.1.60", "0.1.56", "0.1.56");
        for (path, value) in [
            ("/casks/0/version", json!("0.1.61")),
            ("/casks/0/pinned", json!(true)),
            ("/formulae/0/pinned", json!(true)),
            ("/casks/0/tap", json!("another/tap")),
            ("/casks/0/installed", json!("0.1.55")),
            ("/casks/0/sha256", json!("no_check")),
            ("/formulae/0/urls/stable/checksum", Value::Null),
            ("/formulae/0/tap_git_head", json!("advanced-head")),
            ("/casks/0/tap_git_head", json!("advanced-head")),
            (
                "/casks/0/depends_on",
                json!({"formula": [FORMULA, "other"]}),
            ),
            ("/formulae/0/dependencies", json!(["other"])),
        ] {
            let mut changed = fixture.clone();
            *changed.pointer_mut(path).unwrap() = value;
            assert!(Pair::read(&changed, SHA, old, old).is_err(), "{path}");
        }
    }

    #[test]
    fn refuses_downgrades_and_updated_plans() {
        assert!(pair("0.1.60", "0.1.61", "0.1.60").is_err());
        assert!(pair("0.1.60", "0.1.60", "0.1.61").is_err());
        let target = "0.1.60".parse().unwrap();
        assert!(verify_target(target, target).is_ok());
        assert!(verify_target(target, "0.1.61".parse().unwrap()).is_err());
    }

    #[test]
    fn accepts_a_single_plain_version_in_each_published_recipe() {
        assert_eq!(
            recipe_version("cask \"exangelos-app\" do\n  version \"0.1.60\"\nend").unwrap(),
            "0.1.60".parse().unwrap()
        );
        for recipe in [
            "version \"0.1.60\"\nversion \"0.1.61\"",
            "version \"0.1.60-rc.1\"",
            "version \"0.1.060\"",
            "version \"latest\"",
        ] {
            assert!(recipe_version(recipe).is_err(), "{recipe}");
        }
    }

    #[test]
    fn resolves_and_pins_the_receipt_appdir() {
        let home = tempfile::tempdir().unwrap();
        let home = home.path().canonicalize().unwrap();
        let appdir = home.join("Custom Applications");
        let bundle = appdir.join(BUNDLE);
        fs::create_dir_all(&bundle).unwrap();
        let config = json!({
            "explicit": {},
            "env": {"appdir": "~/Custom Applications"},
            "default": {"appdir": "/Applications"},
        });
        assert_eq!(installed_appdir(&config, &home, &bundle).unwrap(), appdir);
        assert_eq!(
            appdir_flag(&appdir),
            format!("--appdir={}", appdir.display()).as_str()
        );

        let mut explicit = config;
        explicit["explicit"]["appdir"] = json!("/Applications");
        assert!(installed_appdir(&explicit, &home, &bundle).is_err());
    }

    #[test]
    fn checks_the_snapshot_sha_on_receipts_written_by_this_update() {
        let old = json!({"source": {"tap": TAP}});
        let updated = json!({"source": {"tap": TAP, "tap_git_head": SHA}});
        assert!(verify_receipt(&old, None).is_ok());
        assert!(verify_receipt(&old, Some(SHA)).is_err());
        assert!(verify_receipt(&updated, Some(SHA)).is_ok());
        assert!(verify_receipt(&updated, Some("another-commit")).is_err());
    }

    #[test]
    fn inherited_homebrew_policy_requires_manual_install() {
        let home = Path::new("/Users/fixture");
        for (key, value) in [
            ("HOMEBREW_FORBIDDEN_FORMULAE", FORMULA),
            ("HOMEBREW_FORBIDDEN_CASKS", CASK),
            ("HOMEBREW_ALLOWED_TAPS", "homebrew/core"),
            ("HOMEBREW_FORCE_BREW_WRAPPER", "/bin/false"),
        ] {
            assert!(matches!(
                brew_user_config(home, [(key.into(), value.into())]),
                Err(Error::Manual(_))
            ));
        }
    }

    #[test]
    fn resolves_homebrew_config_in_xdg_order() {
        let home = Path::new("/Users/fixture");
        let config = |xdg: &str, brew_xdg: &str| {
            brew_user_config(
                home,
                [
                    ("HOMEBREW_XDG_CONFIG_HOME".into(), brew_xdg.into()),
                    ("XDG_CONFIG_HOME".into(), xdg.into()),
                    ("HOMEBREW_PREFIX".into(), "/opt/homebrew".into()),
                    ("HOMEBREW_CELLAR".into(), "/opt/homebrew/Cellar".into()),
                    ("HOMEBREW_REPOSITORY".into(), "/opt/homebrew".into()),
                ],
            )
            .unwrap()
        };
        assert_eq!(
            config("/config", "/brew-config"),
            Path::new("/config/homebrew")
        );
        assert_eq!(
            config("", "/brew-config"),
            Path::new("/brew-config/homebrew")
        );
        assert_eq!(config("", ""), home.join(".homebrew"));
        assert_eq!(brew_user_config(home, []).unwrap(), home.join(".homebrew"));
    }

    #[test]
    fn refuses_brew_environment_files_with_active_configuration() {
        let fixture = tempfile::tempdir().unwrap();
        let config = fixture.path().join("brew.env");
        assert!(check_brew_env(&config).is_ok());
        fs::write(&config, "  # comment\n\n").unwrap();
        assert!(check_brew_env(&config).is_ok());
        for setting in ["HOMEBREW_NO_SUDO=", "HOMEBREW_ALLOWED_TAPS=homebrew/core"] {
            fs::write(&config, setting).unwrap();
            assert!(matches!(check_brew_env(&config), Err(Error::Manual(_))));
        }
    }

    #[test]
    fn brew_upgrade_keeps_safeguards_and_passes_appdir_as_one_argument() {
        let fixture = tempfile::tempdir().unwrap();
        let root = fixture.path();
        let code = root.join("Homebrew");
        fs::create_dir(&code).unwrap();
        let ruby = code.join("vendor/portable-ruby/4.0.10/bin");
        fs::create_dir_all(&ruby).unwrap();
        fs::write(code.join("vendor/portable-ruby-version"), "4.0.10\n").unwrap();
        fs::write(ruby.join("ruby"), "").unwrap();
        fs::write(ruby.join("bundle"), "").unwrap();
        std::os::unix::fs::symlink("4.0.10", code.join("vendor/portable-ruby/current")).unwrap();
        fs::create_dir(root.join(".homebrew")).unwrap();
        let user_config = root.join("xdg/homebrew");
        fs::create_dir_all(&user_config).unwrap();
        fs::write(user_config.join("trust.json"), "{}").unwrap();
        fs::write(
            root.join(".homebrew/brew.env"),
            "HOMEBREW_NO_SUDO=\nHOMEBREW_CASK_OPTS=--no-quarantine\n",
        )
        .unwrap();
        fs::write(
            code.join("brew.sh"),
            r#"set -eu
if [ "$1" = --version ]; then
    printf '%s\n' 'Homebrew 7.0.18-53-g919b65b'
    exit
fi
if [ "$1" = --repository ]; then
    printf '%s\n' "$HOMEBREW_LIBRARY/Taps/filip-gooddata/homebrew-exangelos"
    exit
fi
[ "$HOMEBREW_NO_SUDO" = 1 ]
[ "$HOMEBREW_FORBIDDEN_FORMULAE" = pkgconf ]
[ "$HOMEBREW_NO_AUTO_UPDATE" = 1 ]
[ "$HOMEBREW_NO_INSTALL_CLEANUP" = 1 ]
[ "$HOMEBREW_NO_INSTALLED_DEPENDENTS_CHECK" = 1 ]
[ -z "${HOMEBREW_CASK_OPTS+x}" ]
[ "$HOMEBREW_BREW_FILE" = /usr/bin/false ]
[ "$HOMEBREW_USER_CONFIG_HOME" = "$HOMEBREW_LIBRARY/user-config" ]
printf '%s' 'fixture changed trust' > "$HOMEBREW_USER_CONFIG_HOME/trust.json"
[ "$1" = upgrade ]
[ "$2" = --cask ]
[ "$3" = filip-gooddata/exangelos/exangelos-app ]
[ "$4" = "--appdir=$HOME/Custom Applications" ]
if [ "$#" = 5 ]; then
    [ "$5" = --dry-run ]
    printf '%s\n' 'Warning: pkgconf would be reinstalled due to macOS version mismatch' >&2
else
    [ "$#" = 4 ]
fi
"#,
        )
        .unwrap();
        let brew = IsolatedBrew {
            home: root,
            prefix: root,
            repository: root,
            library: root,
            user_config: &user_config,
            commit: SHA,
        };
        brew.prepare().unwrap();
        assert_eq!(
            fs::read_to_string(root.join("user-config/trust.json")).unwrap(),
            "{}"
        );
        let appdir = root.join("Custom Applications");
        assert!(matches!(
            brew.upgrade("--cask", CASK, &appdir, true),
            Err(Error::Manual(_))
        ));
        brew.upgrade("--cask", CASK, &appdir, false).unwrap();
        assert_eq!(
            fs::read_to_string(user_config.join("trust.json")).unwrap(),
            "{}"
        );
    }

    #[test]
    fn staged_tap_keeps_the_verified_recipes_after_the_original_tap_advances() {
        let fixture = tempfile::tempdir().unwrap();
        let repo = fixture.path();
        git(repo, &["init", "--quiet", "--template="]).unwrap();
        git(repo, &["config", "user.name", "Exangelos Fixture"]).unwrap();
        git(repo, &["config", "user.email", "fixture@example.invalid"]).unwrap();
        for path in [FORMULA_RECIPE, CASK_RECIPE] {
            let path = repo.join(path);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, "version \"0.1.60\"\n").unwrap();
        }
        git(repo, &["add", "."]).unwrap();
        git(repo, &["commit", "-qm", "Verified release"]).unwrap();
        let commit = git(repo, &["rev-parse", "HEAD"]).unwrap();
        let source = TapSnapshot {
            repo: repo.to_owned(),
            commit: commit.clone(),
        };
        let library = source.stage(repo).unwrap();
        let staged_repo = library.path().join(TAP_PATH);

        fs::write(repo.join(FORMULA_RECIPE), "version \"0.1.61\"\n").unwrap();
        git(repo, &["commit", "-qam", "New release"]).unwrap();
        assert_ne!(git(repo, &["rev-parse", "HEAD"]).unwrap(), commit);
        assert_eq!(git(&staged_repo, &["rev-parse", "HEAD"]).unwrap(), commit);
        assert_eq!(
            git(&staged_repo, &["remote", "get-url", "origin"]).unwrap(),
            TAP_URL
        );
        for path in [FORMULA_RECIPE, CASK_RECIPE] {
            assert_eq!(
                fs::read_to_string(staged_repo.join(path)).unwrap(),
                "version \"0.1.60\"\n"
            );
        }
    }

    #[test]
    fn launchctl_fields_do_not_match_nested_entries() {
        let details = "gui/501/exangelos.daemon = {\n\tpath = /Users/a/Library/LaunchAgents/exangelos.daemon.plist\n\tprogram = /opt/homebrew/opt/exangelos/bin/exangelos\n\t\tpid = 8\n\tpid = 19\n}";
        assert_eq!(launchctl_field(details, "pid"), Some("19"));
        assert_eq!(
            launchctl_field(details, "path"),
            Some("/Users/a/Library/LaunchAgents/exangelos.daemon.plist")
        );
    }
}
