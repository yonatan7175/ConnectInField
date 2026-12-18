#!/usr/bin/env python3
"""Builds the installable offline app into dist/.

    python3 tools/build.py            -> dist/  (open it from any https host, or localhost)
    python3 tools/build.py --zip      -> also sheteh-app-<version>.zip next to dist/

What it does:
  1. Starts from index.html and follows every file the app loads: the stylesheet, the module
     scripts, their imports, and the worker and audio worklet (new URL('...', import.meta.url)).
     Test pages, tools and recordings are not part of the app and are left out.
  2. Copies those files to dist/, plus the manifest and icons from pwa/.
  3. Writes dist/sw.js (the service worker) with the exact list of files and a version, which is
     a hash of their contents: the same code always gives the same version, so phones are only
     offered an update when something really changed.
  4. Adds to dist/index.html what turns the page into an installable app: the manifest, the
     icons, and pwa/register.js. The source index.html is not changed, so ./serve.sh keeps
     serving fresh code without any caching.
Fails if a file the app loads is missing.
"""
import hashlib, json, os, re, shutil, sys, zipfile

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DIST = os.path.join(ROOT, "dist")
PWA_FILES = ["pwa/register.js", "pwa/icon-192.png", "pwa/icon-512.png",
             "pwa/icon-maskable-512.png", "pwa/apple-touch-icon.png"]

HTML_REF = re.compile(r'<(?:link|script)\b[^>]*?\b(?:href|src)="([^"#:]+)"')
JS_REFS = [
    re.compile(r'''\bimport\s+(?:[^'";]*?\sfrom\s+)?['"]([^'"]+)['"]'''),  # import x from '…' / import '…'
    re.compile(r'''\bexport\s+[^'";]*?\sfrom\s+['"]([^'"]+)['"]'''),       # export … from '…'
    re.compile(r'''\bimport\(\s*['"]([^'"]+)['"]\s*\)'''),                 # import('…')
    re.compile(r'''new\s+URL\(\s*['"]([^'"]+)['"]\s*,\s*import\.meta\.url'''),
]


def strip_comments(js):
    # Good enough for this code base: drops // and /* */ comments so that examples in comments
    # are not taken for imports. Strings containing // are kept by requiring no quote before it.
    js = re.sub(r"/\*.*?\*/", "", js, flags=re.S)
    return re.sub(r"(?m)^\s*//.*$|(?<=[;{})\s])//[^'\"\n]*$", "", js)


def collect():
    """Every file the app loads, as paths relative to the project root."""
    seen, todo = set(), ["index.html"]
    while todo:
        rel = os.path.normpath(todo.pop())
        if rel in seen:
            continue
        path = os.path.join(ROOT, rel)
        if not os.path.isfile(path):
            sys.exit(f"build: {rel} is loaded by the app but does not exist")
        seen.add(rel)
        base = os.path.dirname(rel)
        if rel.endswith(".html"):
            refs = HTML_REF.findall(open(path, encoding="utf-8").read())
        elif rel.endswith(".js"):
            src = strip_comments(open(path, encoding="utf-8").read())
            refs = [m for rx in JS_REFS for m in rx.findall(src)]
        elif rel.endswith(".css"):
            refs = [u for u in re.findall(r"url\(['\"]?([^'\")]+)['\"]?\)", open(path).read())
                    if not u.startswith(("data:", "http"))]
        else:
            refs = []
        for r in refs:
            if r.startswith(("http:", "https:", "//", "data:", "blob:")):
                continue
            todo.append(r.lstrip("/") if r.startswith("/") else os.path.join(base, r))
    return sorted(seen)


def main():
    files = collect() + PWA_FILES
    for f in PWA_FILES:
        if not os.path.isfile(os.path.join(ROOT, f)):
            sys.exit(f"build: {f} is missing (icons: python3 tools/make_icons.py)")

    h = hashlib.sha256()
    for f in files + ["pwa/manifest.webmanifest", "pwa/sw.js"]:
        h.update(f.encode() + b"\0" + open(os.path.join(ROOT, f), "rb").read())
    version = h.hexdigest()[:8]

    shutil.rmtree(DIST, ignore_errors=True)
    for f in files:
        os.makedirs(os.path.join(DIST, os.path.dirname(f)), exist_ok=True)
        shutil.copy2(os.path.join(ROOT, f), os.path.join(DIST, f))
    shutil.copy2(os.path.join(ROOT, "pwa/manifest.webmanifest"), os.path.join(DIST, "manifest.webmanifest"))

    # index.html: installable-app tags in <head>, the registration script before </body>
    page = open(os.path.join(DIST, "index.html"), encoding="utf-8").read()
    head = "\n".join([
        f'<meta name="sheteh-version" content="{version}">',
        '<link rel="manifest" href="manifest.webmanifest">',
        '<meta name="theme-color" content="#0b0f14">',
        '<link rel="icon" type="image/png" sizes="192x192" href="pwa/icon-192.png">',
        '<link rel="apple-touch-icon" href="pwa/apple-touch-icon.png">',
        '<meta name="apple-mobile-web-app-capable" content="yes">',
        '<meta name="mobile-web-app-capable" content="yes">',
        '<meta name="apple-mobile-web-app-title" content="Sheteh">',
        '<meta name="apple-mobile-web-app-status-bar-style" content="black">',
    ])
    assert page.count("</head>") == 1 and page.count("</body>") == 1
    page = page.replace("</head>", head + "\n</head>").replace(
        "</body>", '<script src="pwa/register.js"></script>\n</body>')
    open(os.path.join(DIST, "index.html"), "w", encoding="utf-8").write(page)

    # service worker: everything above, './' first (that is what the installed app opens)
    assets = ["./"] + [f for f in files if f != "index.html"] + ["index.html", "manifest.webmanifest"]
    sw = open(os.path.join(ROOT, "pwa/sw.js"), encoding="utf-8").read()
    assert "'__VERSION__'" in sw and "__ASSETS__" in sw
    sw = sw.replace("'__VERSION__'", json.dumps(version)).replace("__ASSETS__", json.dumps(assets, indent=2))
    open(os.path.join(DIST, "sw.js"), "w", encoding="utf-8").write(sw)

    size = sum(os.path.getsize(os.path.join(dp, f)) for dp, _, fs in os.walk(DIST) for f in fs)
    print(f"built dist/  version {version}  {len(assets)} files  {size / 1024:.0f} KB")

    if "--zip" in sys.argv:
        zpath = os.path.join(ROOT, f"sheteh-app-{version}.zip")
        with zipfile.ZipFile(zpath, "w", zipfile.ZIP_DEFLATED) as z:
            for dp, _, fs in os.walk(DIST):
                for f in fs:
                    full = os.path.join(dp, f)
                    z.write(full, os.path.relpath(full, DIST))
        print("wrote", os.path.relpath(zpath, ROOT))

    if os.environ.get("GITHUB_OUTPUT"):  # lets the CI name the downloadable file by version
        with open(os.environ["GITHUB_OUTPUT"], "a") as out:
            out.write(f"version={version}\n")


if __name__ == "__main__":
    main()
