#!/bin/sh
# Installs the rig's camera on a MaixCAM and starts it; it then starts at every boot.
# Run from this folder on the rig's computer:  sh install.sh root@<maixcam address>
# (the MaixCAM's USB address is usually 10.149.121.1 or 10.149.122.1).
set -e
target="${1:?usage: sh install.sh root@<maixcam address>}"
dir="$(dirname "$0")"
scp "$dir/main.py" "$target:/root/lamp_eye.py"
scp "$dir/S99lampeye" "$target:/etc/init.d/S99lampeye"
ssh "$target" 'chmod +x /etc/init.d/S99lampeye && /etc/init.d/S99lampeye restart'
echo "Installed. The camera answers at http://${target#*@}:8080/state and the live view is http://${target#*@}:8000"
