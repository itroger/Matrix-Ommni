#!/usr/bin/env bash
# SwiftPM's Xcode build database stores absolute checkout paths. After a
# checkout is moved or renamed, incremental builds report every old object as
# "Stale file ... is located outside of the allowed root paths". Drop only the
# build outputs (keeping dependency checkouts) when the checkout path changes.

matrix_clean_stale_swift_build() {
  local package_dir="$1"
  local build_dir="$package_dir/.build"
  mkdir -p "$build_dir"
  local marker="$build_dir/.matrix-checkout-root"
  local previous=""
  [[ -f "$marker" ]] && previous="$(<"$marker")"
  [[ "$previous" == "$package_dir" ]] && return 0
  if [[ -d "$build_dir/out" || -f "$build_dir/manifest.pif" ]]; then
    echo "Cleaning Swift build outputs from previous checkout path..."
    rm -rf "$build_dir/out" "$build_dir/manifest.pif" "$build_dir/release" "$build_dir/debug"
  fi
  printf '%s\n' "$package_dir" >"$marker"
}
