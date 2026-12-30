// Install SearXNG (free, open-source, self-hosted metasearch) for the agent's web fallback.
// Windows, macOS and Linux. Needs git and Python 3.11+. No account or API key.
//   node scripts/searxng-setup.js [python]     (npm run searxng:setup)
// It is installed outside the project (see scripts/local-tools.js): Windows limits paths to 260 characters.
const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");
const tools = require("./local-tools");

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { stdio: "inherit", ...opts });
  if (r.error) throw new Error(`${cmd} could not run: ${r.error.message}`);
  if (r.status) throw new Error(`${cmd} ${args.join(" ")} failed (exit ${r.status})`);
}

function setup(python = tools.win ? "python" : "python3") {
  const { home, src, python: venvPy } = tools.searxng();
  if (!tools.which("git")) throw new Error("git is required for SearXNG. Install it from https://git-scm.com/downloads and try again.");
  fs.mkdirSync(home, { recursive: true });
  if (!fs.existsSync(path.join(src, "searx"))) {
    run("git", ["clone", "--depth", "1", "--no-checkout", "https://github.com/searxng/searxng.git", src]);
    run("git", ["-C", src, "config", "core.longpaths", "true"]);
    // Only the Python package is needed; some unused templates have names Windows cannot store.
    run("git", ["-C", src, "sparse-checkout", "set", "--no-cone", "/searx/", "/requirements*.txt", "/setup.py", "/pyproject.toml"]);
    run("git", ["-C", src, "checkout"]);
  }
  if (!fs.existsSync(venvPy)) run(python, ["-m", "venv", path.join(home, "venv")]);
  run(venvPy, ["-m", "pip", "install", "-q", "-U", "pip", "setuptools", "wheel"]);
  run(venvPy, ["-m", "pip", "install", "-q", "-r", path.join(src, "requirements.txt")]);
  if (tools.win) {
    // SearXNG imports the Unix-only pwd module (only for Valkey error messages): a tiny Windows stand-in.
    const site = spawnSync(venvPy, ["-c", "import sysconfig; print(sysconfig.get_paths()['purelib'])"], { encoding: "utf8" }).stdout.trim();
    fs.writeFileSync(path.join(site, "pwd.py"), [
      '"""Windows stand-in for the Unix pwd module: SearXNG only uses it in Valkey error messages."""',
      "import getpass", "from collections import namedtuple",
      'struct_passwd = namedtuple("struct_passwd", "pw_name pw_passwd pw_uid pw_gid pw_gecos pw_dir pw_shell")',
      "def getpwuid(uid):", '    return struct_passwd(getpass.getuser(), "x", uid, 0, "", "", "")', ""].join("\n"));
  }
  return home;
}

module.exports = { setup };
if (require.main === module) {
  try { console.log("SearXNG installed in " + setup(process.argv[2]) + ". npm run dev starts it automatically."); }
  catch (e) { console.error(e.message); process.exitCode = 1; }
}
