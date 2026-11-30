#!/usr/bin/env bash
# CI install-verify：在全新 DSH_HOME 里走真实安装路径（npm pack tgz → dsh plugin add → 列表核验）
# 方案 §6.1 install-verify job；断点 F7（非交互）由 DSH_HOME 预创建解决
set -euo pipefail

: "${DSH_HOME:?DSH_HOME must be set by the workflow}"
: "${DSH_CHECKOUT:?DSH_CHECKOUT must be set by the workflow}"

VERSION="$(node -p "require('./package.json').version")"
NAME="$(node -p "require('./package.json').name")"
TGZ="${NAME}-${VERSION}.tgz"

echo "::group::Preflight"
test -d "$DSH_CHECKOUT" || { echo "DSH_CHECKOUT missing: $DSH_CHECKOUT"; exit 1; }
mkdir -p "$DSH_HOME"
echo "DSH_HOME=$DSH_HOME  DSH_CHECKOUT=$DSH_CHECKOUT  pkg=$NAME@$VERSION"
echo "::endgroup::"

echo "::group::Pack"
npm pack
test -f "$TGZ" || { echo "expected tarball $TGZ not found"; exit 1; }
echo "::endgroup::"

echo "::group::dsh plugin add"
# 必须绝对路径：相对路径会被 pnpm 当作 registry 包名拉远端（CI 实测 404）
dsh plugin --profile web add "$PWD/$TGZ"
echo "::endgroup::"

echo "::group::Verify"
# --profile 是全局选项，必须放在子命令前（add 同款语序；放后面 commander 不识别）
dsh plugin --profile web list 2>&1 | tee /tmp/plugin-list.txt
grep -q "$NAME" /tmp/plugin-list.txt || { echo "plugin $NAME not listed after add"; exit 1; }
INSTALLED="$(find "$DSH_HOME" -type d -path "*node_modules/$NAME" -print -quit)"
test -n "$INSTALLED" || { echo "installed dir for $NAME not found under DSH_HOME"; exit 1; }
# 嵌套宿主依赖检查（铁律 15：peer 传递依赖漏声明会在真实 npm 安装路径暴露）
if [ -d "$INSTALLED/node_modules/@deepseek-ai" ]; then
  echo "FAIL: nested @deepseek-ai deps found at $INSTALLED/node_modules/@deepseek-ai"
  find "$INSTALLED/node_modules/@deepseek-ai" -maxdepth 1 -mindepth 1
  exit 1
fi
echo "install-verify OK: $NAME@$VERSION installed at $INSTALLED, no nested host deps"
echo "::endgroup::"
