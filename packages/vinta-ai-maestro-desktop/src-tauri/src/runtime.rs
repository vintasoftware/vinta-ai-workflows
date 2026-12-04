//! Which Node and which maestro the app runs.
//!
//! Released builds carry both inside the bundle (`runtime/`, staged by
//! `scripts/stage-runtime.mjs`): a Node 22 binary and maestro's built `dist/`
//! with its production `node_modules`. Run jobs a `ui` starts are launched with
//! that `ui`'s own `process.execPath`, so they stay on the bundled runtime.
//! A machine's `node` from `PATH` is used only by a debug build, against this
//! workspace's maestro source, so the app can be developed without staging.

use std::path::{Path, PathBuf};

use crate::env::ResolvedEnv;

/// Points the app at another Node or maestro CLI. For development and the smoke test.
pub const NODE_ENV: &str = "VINTA_AI_MAESTRO_DESKTOP_NODE";
pub const CLI_ENV: &str = "VINTA_AI_MAESTRO_DESKTOP_CLI";

/// What maestro's `ui` reads the installer's path from (`src/authoring/install.ts`).
pub const WORKFLOWS_CLI_ENV: &str = "VINTA_AI_WORKFLOWS_CLI";
/// The installer's file name, at the top of its runtime folder and of this repo.
pub const WORKFLOWS_SCRIPT: &str = "vinta-ai-workflows.mjs";

#[derive(Clone, Debug)]
pub struct Runtime {
    pub node: PathBuf,
    /// Flags for `node` before the script (a `.ts` source needs type stripping).
    pub node_args: Vec<String>,
    pub cli: PathBuf,
    /// `bundled`, `override` or `workspace`. Shown in the app's settings.
    pub source: &'static str,
    /// The `vinta-ai-workflows` CLI beside maestro, which a project's page runs to install the
    /// bootstrap skills (maestro SPEC §21.6). Each `ui` gets it as `VINTA_AI_WORKFLOWS_CLI`.
    pub workflows_cli: Option<PathBuf>,
}

impl Runtime {
    fn for_cli(node: PathBuf, cli: PathBuf, source: &'static str) -> Runtime {
        let node_args = if cli.extension().is_some_and(|ext| ext == "ts") {
            vec!["--experimental-transform-types".into(), "--disable-warning=ExperimentalWarning".into()]
        } else {
            Vec::new()
        };
        Runtime { node, node_args, cli, source, workflows_cli: None }
    }

    fn with_workflows_cli(mut self, path: PathBuf) -> Runtime {
        self.workflows_cli = path.is_file().then_some(path);
        self
    }
}

pub fn locate(resource_dir: Option<&Path>, env: &ResolvedEnv) -> Result<Runtime, String> {
    if let (Ok(node), Ok(cli)) = (std::env::var(NODE_ENV), std::env::var(CLI_ENV)) {
        let runtime = Runtime::for_cli(node.into(), cli.into(), "override");
        // An overridden maestro has no installer beside it unless one is named too.
        return Ok(match std::env::var_os(WORKFLOWS_CLI_ENV) {
            Some(path) => runtime.with_workflows_cli(path.into()),
            None => runtime,
        });
    }
    if let Some(dir) = resource_dir {
        let runtime = dir.join("runtime");
        let node = runtime.join("node").join(if cfg!(windows) { "node.exe" } else { "bin/node" });
        let cli = runtime.join("maestro").join("dist").join("cli").join("bin.js");
        if node.is_file() && cli.is_file() {
            let workflows = runtime.join("vinta-ai-workflows").join(WORKFLOWS_SCRIPT);
            return Ok(Runtime::for_cli(node, cli, "bundled").with_workflows_cli(workflows));
        }
    }
    if cfg!(debug_assertions) {
        let cli = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../vinta-ai-maestro/src/cli/bin.ts");
        if let (Some(node), true) = (env.which("node"), cli.is_file()) {
            let workflows = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../..").join(WORKFLOWS_SCRIPT);
            return Ok(Runtime::for_cli(node, cli, "workspace").with_workflows_cli(workflows));
        }
    }
    Err("this build carries no maestro runtime: run `pnpm run stage` before bundling".into())
}
