"""Build Aqua System on Apple Silicon (mac/win) or Windows x64 (win)."""
from pathlib import Path
import argparse
import hashlib
import json
import plistlib
import re
import shutil
import subprocess
import tarfile
import zipfile

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
LOCK = json.loads((HERE / "runtime-lock.json").read_text(encoding="utf-8"))
PACKAGE = json.loads((HERE / "package.json").read_bytes())
PRODUCT = "Aqua System"
SOURCES = ("index.html style.css field.webp app.js survey.js server.py decision.py replay.py "
           "model_hub.py rover_link.py rdk_agent.py rdk_bootstrap.py rdk_channel.py rdk_connect.py "
           "sim_rover.py sim_motion.py").split()


def version_number(value):
    # Windows file versions store each component in an unsigned 16-bit word.
    if (not re.fullmatch(r"(?:0|[1-9][0-9]{0,4})(?:\.(?:0|[1-9][0-9]{0,4})){2}", value)
            or any(int(part) > 65535 for part in value.split("."))):
        raise argparse.ArgumentTypeError("Expected X.Y.Z with each component between 0 and 65535")
    return value


def run(*args):
    subprocess.run(args, check=True)


def verified(cache, name):
    path = cache / name
    record = LOCK[name]
    if not path.exists():
        path.parent.mkdir(exist_ok=True, parents=True)
        run("curl", "-fsSL", "--retry", "2", "--proto", "=https",
            record["url"], "-o", path.with_suffix(".part"))
        path.with_suffix(".part").replace(path)
    with path.open("rb") as stream:
        if hashlib.file_digest(stream, "sha256").hexdigest() != record["sha256"]:
            raise ValueError(f"Checksum mismatch: {path}")
    return path


def python_runtime(cache, resources, platform):
    mac = platform == "mac"
    with tarfile.open(verified(cache, "python-" + platform + ".tar.gz")) as runtime:
        def needed(item):
            name = item.name
            if not name.startswith("python/") or not item.isfile():
                return False
            if any(part in name.split("/") for part in
                   ("site-packages", "__pycache__", "include", "test", "idlelib", "ensurepip",
                    "tkinter", "turtledemo", "Scripts", "Tools", "pkgconfig", "share")):
                return False
            if name.startswith("python/bin/"):
                return name == "python/bin/python3.13"
            if mac and name.startswith("python/lib/"):
                return name.startswith("python/lib/python3.13/") or name.endswith("/libpython3.13.dylib")
            return not name.endswith((".pyc", ".pdb"))
        runtime.extractall(resources, members=filter(needed, runtime), filter="data")
    site = resources / "python" / ("lib/python3.13" if mac else "Lib") / "site-packages"
    for name in LOCK:
        if name.startswith(platform + "/"):
            with zipfile.ZipFile(verified(cache, name)) as wheel:
                wheel.extractall(site)
    if mac:
        shutil.copyfile(site/"certifi/cacert.pem", resources/"app/desktop/cacert.pem")


def application(resources, platform, version):
    app = resources / "app"
    (app/"desktop").mkdir(parents=True)
    (resources/"default_app.asar").unlink()
    for filename in SOURCES:
        shutil.copyfile(ROOT/filename, app/filename)
    shutil.copyfile(HERE/"main.cjs", app/"main.cjs")
    (app/"package.json").write_text(json.dumps({**PACKAGE, "version": version}), encoding="utf-8")
    shutil.copyfile(HERE/"service.py", app/"desktop/service.py")
    if platform == "mac":
        shutil.copy(ROOT/"rdk_askpass", app)
        run("/usr/bin/swiftc", "-O", "-target", "arm64-apple-macosx13.0",
            "-module-cache-path", resources.parents[3].parent/"swift-cache",
            ROOT/"rdk_auth.swift", "-o", app/"aqua-rdk-auth")
    else:
        shutil.copyfile(HERE/"win_rdk.py", app/"desktop/win_rdk.py")
    html = (app/"index.html").read_text(encoding="utf-8").replace('<html lang="zh-CN">', f'<html lang="zh-CN" data-desktop="{platform}">')
    html = html.replace("Mac 连上", "电脑连上").replace("Mac 另开", "电脑另开")
    html = html.replace("若本机还未开启无线联调，请在 Mac 的 Aqua-System 目录激活项目虚拟环境，启动平台。",
                        "应用已内置无线服务。等最近收包时间持续更新后，在任务中心下发任务。")
    html = html.replace("在浏览器中演练与回放", "在本机演练与回放")
    html = html.replace(
        '<details class="nav-guide" id="rdkGuide">',
        '<p class="mission-note">新电脑可从「文件」导入小车配对文件（' +
        ('⌘⇧O' if platform == 'mac' else 'Ctrl + Shift + O') +
        '）。</p><details class="nav-guide" id="rdkGuide">')
    (app/"index.html").write_text(html, encoding="utf-8")
    if platform == "win":
        js = (app/"app.js").read_text(encoding="utf-8").replace("Mac 弹窗", "Windows 弹窗").replace(
            "Mac 登录弹窗勾选「记住密码」", "Windows 登录弹窗勾选保存").replace(
                "这台 Mac 的钥匙串", "这台电脑的 Windows 凭据管理器")
        (app/"app.js").write_text(js, encoding="utf-8")
    with (app/"style.css").open("a", encoding="utf-8") as css:
        css.write("\n" + (HERE/"desktop.css").read_text(encoding="utf-8"))


def build_mac(cache, out, version):
    folder = out / "mac"
    folder.mkdir()
    run("/usr/bin/ditto", "-x", "-k", verified(cache, "electron-darwin-arm64.verified.zip"), folder)
    app = folder / (PRODUCT + ".app")
    (folder/"Electron.app").rename(app)
    contents = app / "Contents"
    resources = contents / "Resources"
    for file in ("LICENSE", "LICENSES.chromium.html", "version"):
        shutil.move(folder/file, resources/file)
    (contents/"MacOS/Electron").rename(contents/"MacOS"/PRODUCT)
    plist = contents / "Info.plist"
    info = plistlib.loads(plist.read_bytes())
    info.update(CFBundleDisplayName=PRODUCT, CFBundleName=PRODUCT, CFBundleExecutable=PRODUCT,
                CFBundleIdentifier="org.aquasystem.desktop", CFBundleIconFile="Aqua.icns",
                CFBundleShortVersionString=version, CFBundleVersion=version,
                LSApplicationCategoryType="public.app-category.productivity")
    info.pop("ElectronAsarIntegrity", None)
    plist.write_bytes(plistlib.dumps(info))
    shutil.copyfile(HERE/"Aqua.icns", resources/"Aqua.icns")
    (resources/"electron.icns").unlink(missing_ok=True)
    for helper in (contents/"Frameworks").glob("Electron Helper*.app"):
        ip = helper/"Contents/Info.plist"
        props = plistlib.loads(ip.read_bytes())
        old = helper.stem
        new = old.replace("Electron", PRODUCT, 1)
        (helper/"Contents/MacOS"/old).rename(helper/"Contents/MacOS"/new)
        props.update(CFBundleExecutable=new, CFBundleName=new, CFBundleDisplayName=new,
                     CFBundleIdentifier=props["CFBundleIdentifier"].replace("com.github.Electron",info["CFBundleIdentifier"]))
        ip.write_bytes(plistlib.dumps(props))
        helper.rename(helper.with_name(new + ".app"))
    application(resources, "mac", version)
    python_runtime(cache, resources, "mac")
    run("/usr/bin/codesign", "--force", "--deep", "--sign", "-", app)
    run("/usr/bin/codesign", "--verify", "--deep", "--strict", app)
    run("/usr/bin/ditto", "-c", "-k", "--keepParent", app, out/"Aqua-System-macOS-arm64.zip")


def build_windows(cache, out, version):
    folder = out / PRODUCT
    folder.mkdir()
    with zipfile.ZipFile(verified(cache, "electron-win32-x64.verified.zip")) as archive:
        archive.extractall(folder)
    exe = folder / (PRODUCT + ".exe")
    (folder/"electron.exe").rename(exe)
    tool = out / "tools"
    tool.mkdir()
    for name in LOCK:
        if name.endswith(".tgz"):
            package = name.rsplit("-", 1)[0]
            with tarfile.open(verified(cache, name)) as archive:
                archive.extractall(tool/"node_modules", filter="data")
            (tool/"node_modules/package").rename(tool/"node_modules"/package)
    script = shutil.copy(HERE/"brand-windows.mjs", tool)
    run("node", script, exe, HERE/"Aqua.ico", version)
    application(folder/"resources", "win", version)
    python_runtime(cache, folder/"resources", "win")
    shutil.make_archive(str(out/"Aqua-System-Windows-x64"), "zip", out, PRODUCT)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--cache", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--target", choices=("mac","win","both"), default="both")
    parser.add_argument("--version", type=version_number, default=PACKAGE["version"])
    args = parser.parse_args()
    args.out.mkdir(parents=True, exist_ok=True)
    if args.target in ("mac","both"):
        build_mac(args.cache.resolve(), args.out.resolve(), args.version)
    if args.target in ("win","both"):
        build_windows(args.cache.resolve(), args.out.resolve(), args.version)
