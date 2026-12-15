# Daily database backup

Install on the VM (once):

```sh
sudo install -m 755 legion-backup.sh /usr/local/bin/legion-backup.sh
sudo install -m 644 legion-backup.service legion-backup.timer /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now legion-backup.timer
```

Copies go to `/var/lib/legion/backups/legion-YYYYMMDD.db` (readable by the `legion` user only), kept 14 days. To restore: stop `legion-cloud`, copy a backup over `/var/lib/legion/legion.db`, start it again.
