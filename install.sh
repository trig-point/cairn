#!/bin/sh
set -eu
umask 077
cli_only=
for arg do [ "$arg" != --cli-only ] || cli_only=yes; done
if [ "$cli_only" = yes ]; then
  (
    [ "$(uname -s)" = Darwin ] || { echo '--cli-only requires macOS.' >&2; exit 1; }
    [ "$1" = --cli-only ] || { echo 'Put --cli-only first.' >&2; exit 1; }
    shift
    seen=' '
    while [ "$#" -gt 0 ]; do
      case "$1" in --ref|--downloads) ;; *) echo 'Use --cli-only with --ref or --downloads only.' >&2; exit 1 ;; esac
      case "$seen" in *" $1 "*) echo "Duplicate $1." >&2; exit 1 ;; esac
      case "${2-}" in ''|--*) echo "$1 requires a value." >&2; exit 1 ;; esac
      seen="$seen$1 "
      shift 2
    done
    record="${XDG_STATE_HOME:-${HOME-}/.local/state}/cairn/install-record.json"
    case "$record" in /*) ;; *) echo 'Cairn state location must be absolute.' >&2; exit 1 ;; esac
    if [ -e "$record" ] || [ -L "$record" ]; then echo 'Cairn is already installed.' >&2; exit 1; fi
  ) || exit 1
fi
[ "$(uname -s)" = Darwin ] || { echo 'Use install.ps1 on Windows.' >&2; exit 1; }
case "${HOME-}" in /*) ;; *) echo 'HOME must be absolute.' >&2; exit 1 ;; esac
case "$(uname -m)" in
  arm64) arch=arm64; checksum=c9e1dbc748b33ed2d14f42445191ecaf14c56259c7a9a26d0042c49ec2b66428 ;;
  x86_64) arch=x64; checksum=efcc2b0db6f94bf53eddb038fe2b370277a042bd29e4f19b8f8e23598795b819 ;;
  *) echo 'This Mac CPU is unsupported.' >&2; exit 1 ;;
esac
bundle_error() {
  case "$1" in
    *'Operation not permitted'*|*'Permission denied'*|*EPERM*|*EACCES*)
      echo 'macOS denied access to the Cairn bundle; allow your terminal in Privacy & Security > Files and Folders, or move the folder to your home folder.' >&2 ;;
    *) echo 'Cannot read the Cairn bundle; extract the whole ZIP and rerun.' >&2 ;;
  esac
  exit 1
}
source_dir=$(LC_ALL=C; export LC_ALL; CDPATH='' cd -- "$(dirname -- "$0")" 2>&1 && pwd -P) || bundle_error "$source_dir"
tools="$HOME/.local/share/cairn/tools"
node_dir="$tools/node-v22.23.4"
# The bootstrap records whether these were here first; by the time Node runs, this script has made both.
found() { if [ -e "$1" ] || [ -L "$1" ]; then echo yes; else echo no; fi; }
root_found=$(found "$HOME/.local/share/cairn")
tools_found=$(found "$tools")
mkdir -p "$tools"
lock="$tools/bootstrap.lock"
refuse_lock() { echo "Cannot take bootstrap lock: $lock" >&2; exit 1; }
mkdir -p "$lock"
if [ -e "$lock/pid" ]; then
  owner=$(cat "$lock/pid" 2>/dev/null) || refuse_lock
  case "$owner" in ''|*[!0-9]*|0) refuse_lock ;; esac
fi
if ! shlock -f "$lock/pid" -p "$$"; then
  owner=$(cat "$lock/pid" 2>/dev/null) || refuse_lock
  case "$owner" in ''|*[!0-9]*|0) refuse_lock ;; esac
  kill -0 "$owner" 2>/dev/null && refuse_lock
  # shlock compares whole-second creation times before reclaiming a lock from a dead owner.
  sleep 1
  shlock -f "$lock/pid" -p "$$" || refuse_lock
fi
stage=
bundle_stage=
cleanup() {
  [ -z "$stage" ] || rm -rf -- "$stage"
  [ -z "$bundle_stage" ] || rm -rf -- "$bundle_stage"
  if [ "$(cat "$lock/pid" 2>/dev/null)" = "$$" ]; then
    rm "$lock/pid"
  fi
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP
bundle_stage=$(mktemp -d "$tools/.bootstrap-XXXXXXXX")
directory=$(LC_ALL=C; export LC_ALL; CDPATH='' cd -- "$source_dir/scripts" 2>&1 && pwd -P) || bundle_error "$directory"
[ "$directory" = "$source_dir/scripts" ] || bundle_error ''
[ -f "$source_dir/scripts/bootstrap-copy-files.txt" ] && [ ! -L "$source_dir/scripts/bootstrap-copy-files.txt" ] || bundle_error ''
files=$(LC_ALL=C cat "$source_dir/scripts/bootstrap-copy-files.txt" 2>&1) || bundle_error "$files"
[ -n "$files" ] || bundle_error ''
while IFS= read -r file; do
  case "$file" in
    scripts/*.mts|scripts/bootstrap-source-commit.txt|scripts/bootstrap-downloads-url.txt|packages/*/src/*.ts) ;;
    *) bundle_error '' ;;
  esac
  case "/$file/" in */../*|*/./*|*//*) bundle_error '' ;; esac
  directory=$(LC_ALL=C; export LC_ALL; CDPATH='' cd -- "$source_dir/$(dirname -- "$file")" 2>&1 && pwd -P) || bundle_error "$directory"
  [ "$directory" = "$source_dir/$(dirname -- "$file")" ] || bundle_error ''
  [ -f "$source_dir/$file" ] && [ ! -L "$source_dir/$file" ] || bundle_error ''
  mkdir -p "$bundle_stage/$(dirname -- "$file")"
  error=$(LC_ALL=C cp "$source_dir/$file" "$bundle_stage/$file" 2>&1) || bundle_error "$error"
  [ -f "$bundle_stage/$file" ] || bundle_error ''
  error=$(LC_ALL=C cmp "$source_dir/$file" "$bundle_stage/$file" 2>&1) || bundle_error "$error"
done <<EOF
$files
EOF
[ -f "$bundle_stage/scripts/bootstrap-tools.mts" ] || bundle_error ''
if [ -f "$bundle_stage/scripts/bootstrap-source-commit.txt" ]; then
  commit=$(cat "$bundle_stage/scripts/bootstrap-source-commit.txt")
  if [ "$commit" = '$Format:%H$' ] && [ -e "$source_dir/.git" ] && xcode-select -p >/dev/null 2>&1; then
    if commit=$(LC_ALL=C git -C "$source_dir" rev-parse HEAD 2>&1); then
      printf '%s\n' "$commit" > "$bundle_stage/scripts/bootstrap-source-commit.txt"
    else
      case "$commit" in *'Operation not permitted'*|*'Permission denied'*|*EPERM*|*EACCES*) bundle_error "$commit" ;; esac
    fi
  fi
fi
caller_dir=$PWD
cd "$bundle_stage"
if [ ! -e "$node_dir" ] && [ ! -L "$node_dir" ]; then
  stage=$(mktemp -d "$tools/.node-XXXXXXXX")
  archive="node-v22.23.4-darwin-$arch.tar.gz"
  curl --fail --location --silent --show-error --connect-timeout 20 --max-time 300 \
    "https://nodejs.org/dist/v22.23.4/$archive" --output "$stage/$archive"
  printf '%s  %s\n' "$checksum" "$stage/$archive" | shasum -a 256 -c -
  tar -xzf "$stage/$archive" -C "$stage"
  [ "$("$stage/node-v22.23.4-darwin-$arch/bin/node" --version)" = v22.23.4 ]
  mv "$stage/node-v22.23.4-darwin-$arch" "$node_dir"
fi
[ ! -L "$node_dir" ] && [ -x "$node_dir/bin/node" ] || { echo "Conflicting Node folder: $node_dir" >&2; exit 1; }
[ "$("$node_dir/bin/node" --version)" = v22.23.4 ] || { echo "Wrong Node version in $node_dir" >&2; exit 1; }
PATH="$node_dir/bin:$PATH"; export PATH
CAIRN_BOOTSTRAP_CALLER_DIR=$caller_dir CAIRN_BOOTSTRAP_ROOT_FOUND=$root_found CAIRN_BOOTSTRAP_TOOLS_FOUND=$tools_found "$node_dir/bin/node" "$bundle_stage/scripts/bootstrap-tools.mts" "$@"
