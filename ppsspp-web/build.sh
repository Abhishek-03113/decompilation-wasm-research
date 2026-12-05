#!/bin/sh
# Builds PPSSPP for the browser and copies the result into public/build/.
#
#   sh build.sh [classic|core|all] [work-dir]   (default: classic, work dir ./.work)
#     classic  PPSSPP's SDL frontend with its own menus  -> public/build/PPSSPPSDL.{js,wasm,data}
#     core     PPSSPP's libretro core + core/host.c       -> public/build/ppsspp-core.{js,wasm,data}
#              (played from public/play.html through public/core/runtime.js)
#   WASM_PROFILE=ON sh build.sh     keep C++ function names for Chrome DevTools profiles
#   WASM_DEBUG=ON sh build.sh       runtime assertions and stack checks (slow)
#
# Needs git, cmake, ninja, python3 and bun (to serve it). Downloads the Emscripten SDK (~1 GB) into the work dir.
# Takes about 30-40 minutes on 4 cores the first time; later runs are incremental.
set -eu

HERE=$(cd "$(dirname "$0")" && pwd)
TARGET=classic
case "${1:-}" in classic|core|all) TARGET=$1; shift ;; esac
WORK=${1:-$HERE/.work}
PPSSPP_COMMIT=7710606
SDL_TAG=release-3.4.2   # the version Emscripten's sdl3 port expects
mkdir -p "$WORK"
cd "$WORK"

# 1. Emscripten
if [ ! -d emsdk ]; then
  git clone --depth 1 https://github.com/emscripten-core/emsdk.git
  (cd emsdk && ./emsdk install latest && ./emsdk activate latest)
fi
# emsdk_env.sh can only find itself under sh/dash when sourced from inside its own folder.
cd "$WORK/emsdk" && . ./emsdk_env.sh >/dev/null && cd "$WORK"
command -v emcmake >/dev/null || { echo "emsdk_env.sh did not set up Emscripten" >&2; exit 1; }

# 2. SDL3 from git. Emscripten's port would download a release archive instead; this also works
#    behind proxies that block archive downloads.
[ -d SDL ] || git clone --depth 1 -b "$SDL_TAG" https://github.com/libsdl-org/SDL.git SDL
export EMCC_LOCAL_PORTS="sdl3=$WORK/SDL"

# 3. PPSSPP at a known commit, plus the submodules the build uses, plus our patches.
if [ ! -d ppsspp ]; then
  git clone https://github.com/hrydgard/ppsspp.git
  cd ppsspp
  git checkout -q "$PPSSPP_COMMIT"
  for m in ext/glslang ext/SPIRV-Cross ext/rapidjson ext/zstd ext/cpu_features ext/rcheevos \
           ext/libchdr ext/lua ext/freetype ext/nanosvg ext/armips ext/miniupnp ext/discord-rpc \
           ext/aemu_postoffice ext/OpenXR-SDK; do
    git submodule update --init --depth 1 "$m"
  done
  (cd ext/armips && git submodule update --init --depth 1)
  cd ..
fi
# The libretro core's helpers (file streams, VFS); only the core target uses them.
[ -f ppsspp/libretro/libretro-common/include/libretro.h ] || (cd ppsspp && git submodule update --init --depth 1 libretro/libretro-common)
# (Re)apply our patches whenever they change, so a `git pull` here reaches an existing work dir.
PATCH_SUM=$(cat "$HERE/patches/ppsspp-wasm.patch" "$HERE/patches/libretro-wasm.patch" "$HERE/patches/adhoc-web.patch" "$HERE/patches/aemu_postoffice-wasm.patch" | cksum)
if [ "$(cat ppsspp/.web-patches 2>/dev/null)" != "$PATCH_SUM" ]; then
  echo "Applying patches/"
  (cd ppsspp && git checkout -q -- . && git apply "$HERE/patches/ppsspp-wasm.patch" && git apply "$HERE/patches/libretro-wasm.patch" && git apply "$HERE/patches/adhoc-web.patch")
  (cd ppsspp/ext/aemu_postoffice && git checkout -q -- . && rm -f client/sock_impl_web.c && git apply "$HERE/patches/aemu_postoffice-wasm.patch")
  echo "$PATCH_SUM" > ppsspp/.web-patches
fi

# 4. Configure and build for WebAssembly. Both targets share the patched tree and these options.
cd ppsspp
COMMON="-G Ninja -Wno-dev -DCMAKE_BUILD_TYPE=Release -DX86=OFF -DX86_64=OFF \
  -DHEADLESS=OFF -DHEADLESS_CROSS:BOOL=OFF -DUSING_GLES2=ON \
  -DUSE_DISCORD=OFF -DUSE_MINIUPNPC=OFF -DUSE_SYSTEM_LIBPNG=OFF -DUSE_FFMPEG=ON \
  -DUSE_NO_MMAP=ON -DUSE_CCACHE=OFF -DUNITTEST=OFF -DATLAS_TOOL=OFF \
  -DWASM_DEBUG=${WASM_DEBUG:-OFF} -DWASM_PROFILE=${WASM_PROFILE:-OFF}"
mkdir -p "$HERE/public/build"

if [ "$TARGET" = classic ] || [ "$TARGET" = all ]; then
  # PPSSPP's SDL frontend, with its own menus (index.html).
  emcmake cmake -B build-web $COMMON
  ninja -C build-web PPSSPPSDL
  cp build-web/PPSSPPSDL.js build-web/PPSSPPSDL.wasm build-web/PPSSPPSDL.data "$HERE/public/build/"
fi

if [ "$TARGET" = core ] || [ "$TARGET" = all ]; then
  # PPSSPP's libretro core linked with our host shim (play.html). Its assets (compat.ini, fonts,
  # shaders) are preloaded at /system/PPSSPP, the system directory the shim reports.
  emcmake cmake -B build-core $COMMON -DLIBRETRO=ON -DWEB_CORE_HOST="$HERE/core/host.c"
  rm -rf build-core/assets && cp -r assets build-core/assets
  ninja -C build-core ppsspp-core
  cp build-core/libretro/ppsspp-core.js build-core/libretro/ppsspp-core.wasm build-core/libretro/ppsspp-core.data "$HERE/public/build/"
fi
echo "Done ($TARGET). Start the server with: cd $HERE && bun install && bun start"
