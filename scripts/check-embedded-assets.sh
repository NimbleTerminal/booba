#!/bin/sh
set -eu

changes=$(git status --porcelain --untracked-files=all -- serve/static/booba serve/static/ntwebterm serve/static/ghostty-web)
if [ -n "$changes" ]; then
  printf '%s\n' "$changes"
  echo 'Embedded assets differ from HEAD; review and commit regenerated assets.' >&2
  exit 1
fi
