#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Сборка seqrChat.apk без Gradle: aapt2 + javac + d8 + zipalign + apksigner.

Пример:
  python build_apk.py --sdk "%LOCALAPPDATA%\\Android\\Sdk" --jdk "C:\\Program Files\\Eclipse Adoptium\\jdk-17"
Можно также задать ANDROID_SDK_ROOT/ANDROID_HOME и JAVA_HOME.

Результат по умолчанию: ../dist-android/seqrChat.apk
"""
import argparse
import os
import shutil
import subprocess
import sys
import tempfile
import zipfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent


def run_tool(exe, args, env, capture=False, check=True):
    exe = str(exe)
    args = [str(a) for a in args]
    if os.name == "nt" and exe.lower().endswith((".bat", ".cmd")):
        comspec = os.environ.get("COMSPEC", "cmd.exe")
        line = subprocess.list2cmdline([exe] + args)
        cmd = [comspec, "/d", "/c", line]
    else:
        cmd = [exe] + args
    print("> " + " ".join(args[:6]) + (" ..." if len(args) > 6 else ""), flush=True)
    p = subprocess.run(cmd, env=env, stdout=subprocess.PIPE if capture else None,
                       stderr=subprocess.STDOUT if capture else None, text=True, errors="replace")
    if capture and p.stdout:
        print(p.stdout, flush=True)
    if check and p.returncode != 0:
        raise RuntimeError("Команда завершилась с кодом %d: %s" % (p.returncode, exe))
    return p


def version_key(path):
    parts = []
    for x in path.name.split("."):
        parts.append(int(x) if x.isdigit() else 0)
    return tuple(parts)


def pick_build_tools(sdk):
    root = sdk / "build-tools"
    if not root.exists():
        raise RuntimeError("Не найдена папка %s — установите build-tools через sdkmanager" % root)
    dirs = [p for p in root.iterdir() if p.is_dir() and ((p / "aapt2.exe").exists() or (p / "aapt2").exists())]
    if not dirs:
        raise RuntimeError("В %s нет aapt2" % root)
    return sorted(dirs, key=version_key, reverse=True)[0]


def pick_platform(sdk):
    root = sdk / "platforms"
    if not root.exists():
        raise RuntimeError("Не найдена папка %s — установите platforms;android-34 через sdkmanager" % root)
    dirs = [p for p in root.iterdir() if (p / "android.jar").exists()]
    if not dirs:
        raise RuntimeError("В %s нет android.jar" % root)
    return sorted(dirs, key=version_key, reverse=True)[0]


def main():
    ap = argparse.ArgumentParser(description="Сборка seqrChat.apk")
    ap.add_argument("--sdk", default=os.environ.get("ANDROID_SDK_ROOT") or os.environ.get("ANDROID_HOME") or "")
    ap.add_argument("--jdk", default=os.environ.get("JAVA_HOME", ""))
    ap.add_argument("--output", default=str(ROOT / "dist-android" / "seqrChat.apk"))
    ap.add_argument("--keystore", default=str(HERE / "debug.keystore"))
    ap.add_argument("--keep-temp", action="store_true")
    args = ap.parse_args()

    if not args.sdk:
        print("Укажите --sdk или переменную ANDROID_SDK_ROOT", file=sys.stderr)
        return 2
    sdk = Path(args.sdk)
    if not args.jdk:
        print("Укажите --jdk или переменную JAVA_HOME", file=sys.stderr)
        return 2
    jdk = Path(args.jdk)

    bt = pick_build_tools(sdk)
    plat = pick_platform(sdk)
    android_jar = plat / "android.jar"
    aapt2 = bt / ("aapt2.exe" if os.name == "nt" else "aapt2")
    zipalign = bt / ("zipalign.exe" if os.name == "nt" else "zipalign")
    apksigner = bt / ("apksigner.bat" if os.name == "nt" else "apksigner")
    d8 = bt / ("d8.bat" if os.name == "nt" else "d8")
    javac = jdk / "bin" / ("javac.exe" if os.name == "nt" else "javac")
    keytool = jdk / "bin" / ("keytool.exe" if os.name == "nt" else "keytool")
    for tool in (aapt2, zipalign, apksigner, d8, javac, keytool):
        if not Path(tool).exists():
            raise RuntimeError("Не найден инструмент: %s" % tool)

    env = os.environ.copy()
    env["JAVA_HOME"] = str(jdk)
    env["PATH"] = str(jdk / "bin") + os.pathsep + env.get("PATH", "")

    tmp = Path(tempfile.mkdtemp(prefix="seqrchat_android_"))
    print("build-tools:", bt.name, "| platform:", plat.name, "| temp:", tmp)
    ok = False
    try:
        res_zip = tmp / "compiled_res.zip"
        run_tool(aapt2, ["compile", "--dir", str(HERE / "res"), "-o", str(res_zip)], env)

        # В APK упаковывается веб-интерфейс: встроенный LocalServer отдаёт его из assets/static.
        assets_dir = tmp / "assets"
        shutil.copytree(ROOT / "static", assets_dir / "static")

        gen = tmp / "gen"
        gen.mkdir()
        base_apk = tmp / "base-unsigned.apk"
        run_tool(aapt2, [
            "link", "-o", str(base_apk), "-I", str(android_jar),
            "--manifest", str(HERE / "AndroidManifest.xml"),
            "-R", str(res_zip), "-A", str(assets_dir),
            "--java", str(gen), "--auto-add-overlay",
        ], env)

        classes = tmp / "classes"
        classes.mkdir()
        sources = [str(p) for p in (HERE / "src").rglob("*.java")]
        sources += [str(p) for p in gen.rglob("*.java")]
        run_tool(javac, [
            "-encoding", "UTF-8", "-source", "8", "-target", "8", "-Xlint:-options",
            "-bootclasspath", str(android_jar), "-d", str(classes),
        ] + sources, env)

        dex_dir = tmp / "dex"
        dex_dir.mkdir()
        class_files = [str(p) for p in classes.rglob("*.class")]
        run_tool(d8, ["--lib", str(android_jar), "--min-api", "24", "--output", str(dex_dir)] + class_files, env)

        dex_file = dex_dir / "classes.dex"
        if not dex_file.exists():
            raise RuntimeError("d8 не создал classes.dex")
        with_dex = tmp / "with-dex.apk"
        shutil.copyfile(base_apk, with_dex)
        with zipfile.ZipFile(with_dex, "a", zipfile.ZIP_DEFLATED) as zf:
            zf.write(dex_file, "classes.dex")

        # Android 11+ требует, чтобы resources.arsc лежал без сжатия
        with zipfile.ZipFile(with_dex) as zf:
            infos = zf.infolist()
            arsc = next((i for i in infos if i.filename == "resources.arsc"), None)
            need_repack = arsc is not None and arsc.compress_type != zipfile.ZIP_STORED
            data = {i.filename: zf.read(i.filename) for i in infos} if need_repack else None
        if need_repack:
            repacked = tmp / "repacked.apk"
            with zipfile.ZipFile(repacked, "w") as zf:
                for name, blob in data.items():
                    comp = zipfile.ZIP_STORED if name == "resources.arsc" else zipfile.ZIP_DEFLATED
                    zf.writestr(name, blob, compress_type=comp)
            print("resources.arsc перепакован без сжатия")
            with_dex = repacked

        aligned = tmp / "aligned.apk"
        run_tool(zipalign, ["-f", "-p", "4", str(with_dex), str(aligned)], env)

        keystore = Path(args.keystore)
        if not keystore.exists():
            print("Генерирую debug-keystore:", keystore)
            run_tool(keytool, [
                "-genkeypair", "-keystore", str(keystore), "-storepass", "android",
                "-keypass", "android", "-alias", "androiddebugkey", "-keyalg", "RSA",
                "-keysize", "2048", "-validity", "10000",
                "-dname", "CN=seqrChat, OU=Android, O=seqrChat, C=RU",
            ], env)

        out = Path(args.output)
        out.parent.mkdir(parents=True, exist_ok=True)
        if out.exists():
            out.unlink()
        run_tool(apksigner, [
            "sign", "--ks", str(keystore), "--ks-pass", "pass:android",
            "--key-pass", "pass:android", "--ks-key-alias", "androiddebugkey",
            "--out", str(out), str(aligned),
        ], env)
        run_tool(apksigner, ["verify", "--verbose", str(out)], env, capture=True)
        print("ГОТОВО:", out, "(%d байт)" % out.stat().st_size)
        ok = True
        return 0
    finally:
        if args.keep_temp or not ok:
            print("Временная папка сохранена:", tmp)
        else:
            shutil.rmtree(tmp, ignore_errors=True)


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as exc:
        print("ОШИБКА СБОРКИ:", exc, file=sys.stderr)
        sys.exit(1)
