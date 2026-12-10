#!/bin/sh
# Install the built dashboard into its root-owned Debian location.
set -eu
cd "$(dirname "$0")/.."
test -s dist/server.js
sudo install -d -m 0755 /opt/pz-console/app
sudo rsync -a --exclude=__pycache__ --exclude='*.pyc' --chown=root:root --chmod=D755,F644 package.json dist public deploy /opt/pz-console/app/
sudo install -m 0644 deploy/pz-console.service deploy/zomboid@.service deploy/pz-console-update.service /etc/systemd/system/
sudo install -m 0644 deploy/update.py /opt/pz-console/updater.py
# A clean checkout can identify its source. An rsync staging directory uses Local build.
commit=$(git rev-parse --verify HEAD 2>/dev/null || true)
if [ -n "$commit" ] && [ -z "$(git status --porcelain --untracked-files=no)" ]; then
    version=$(node -e 'console.log(JSON.stringify({ commit: process.argv[1], builtAt: new Date().toISOString() }))' "$commit")
else
    version='{}'
fi
printf '%s\n' "$version" | sudo tee /opt/pz-console/app/version.json >/dev/null
sudo /usr/bin/python3 -I /opt/pz-console/app/deploy/register.py --refresh-permissions
sudo systemctl daemon-reload
