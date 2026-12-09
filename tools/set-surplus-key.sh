#!/bin/bash
# Writes a Surplus key into its private VidForge runtime file WITHOUT the key ever passing through Claude:
# the owner types/pastes it here (hidden input). Usage: set-surplus-key.sh sixth
# Allowed names: the extra keys of surplus-model-keys.cjs (ds1017 third fourth fifth sixth).
# 2026-12-02: added for v11 (OpenRouter image checks -> Surplus on the sixth key).
set -u
name="${1:-}"
case "$name" in ds1017|third|fourth|fifth|sixth) ;; *) echo "usage: $0 {ds1017|third|fourth|fifth|sixth}"; exit 2;; esac
dir=/var/lib/docker/volumes/aufsetzen-apps_vidforge-data/_data/runtime
file="$dir/surplus-$name-key"
[ -d "$dir" ] || { echo "runtime folder missing: $dir"; exit 1; }
read -r -s -p "Surplus key for '$name' (input hidden): " key; echo
key="$(printf %s "$key" | tr -d '[:space:]')"
if ! printf %s "$key" | grep -Eq '^inf_[A-Za-z0-9]{16,128}$'; then echo "not saved: the key must look like inf_ followed by 16-128 letters/digits"; exit 1; fi
if [ -e "$file" ]; then cp -p "$file" "$file.before-$(date -u +%Y%m%dT%H%M%SZ)"; fi
umask 077
tmp="$(mktemp "$dir/.surplus-$name-key.XXXXXX")"
printf %s "$key" > "$tmp"
chown 10001:10001 "$tmp" && chmod 600 "$tmp" && mv -f "$tmp" "$file"
unset key
echo "saved: $file ($(stat -c '%a %u:%g %s bytes' "$file")); VidForge reads it within 5 s, no restart needed"
