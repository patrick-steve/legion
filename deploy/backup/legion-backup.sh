#!/bin/sh
# Daily copy of Legion Cloud's database, kept 14 days. VACUUM INTO makes a
# consistent copy while Legion Cloud keeps running.
set -eu
DIR=/var/lib/legion/backups
mkdir -p "$DIR"
chmod 700 "$DIR"
OUT="$DIR/legion-$(date -u +%Y%m%d).db"
rm -f "$OUT"
node -e 'const { DatabaseSync } = require("node:sqlite"); new DatabaseSync(process.argv[1]).exec(`VACUUM INTO '"'"'${process.argv[2]}'"'"'`)' /var/lib/legion/legion.db "$OUT"
chmod 600 "$OUT"
find "$DIR" -name 'legion-*.db' -mtime +14 -delete
echo "backup written: $OUT ($(stat -c %s "$OUT") bytes)"
