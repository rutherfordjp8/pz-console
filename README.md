# Project Zomboid Build 42 server console

The console runs on Debian independently of the Zomboid services. It provides systemd status and controls, a journal, staged server and sandbox settings, and a per-instance Workshop explorer. Setup leaves every game process as it was. Run the disposable tests before migrating `um450-test`.

## Install or update the dashboard

Replace `192.168.1.50` in these examples with the Debian host's LAN address. The supplied units assume the game runs under `patrick`.

On Debian, install the build and runtime tools and create the dedicated dashboard account once.

```sh
sudo apt update
sudo apt install nodejs npm python3 sudo rsync
node --version  # Node 20 or newer
id pz-console >/dev/null 2>&1 || sudo useradd --system --user-group --no-create-home --shell /usr/sbin/nologin pz-console
sudo install -d -m 0755 /etc/pz-console
sudo test -e /etc/pz-console/instances.json || printf '[]\n' | sudo tee /etc/pz-console/instances.json >/dev/null
```

From the Mac, send source to a dedicated staging directory. The subshell switches to the project directory for rsync and preserves your current directory.

```sh
ssh patrick@192.168.1.50 'mkdir -p ~/pz-console-src'
(
  cd "$HOME/Documents/projects/pz-console" &&
  rsync -av package.json package-lock.json tsconfig.json src public deploy test \
    patrick@192.168.1.50:pz-console-src/
)
ssh -t patrick@192.168.1.50
```

On Debian, build as Patrick and publish the build into the root-owned service directory. Repeat these steps for dashboard updates, followed by `sudo systemctl restart pz-console.service`. Restarting the dashboard expires browser sessions. The game services have their own systemd units and cgroups.

```sh
cd ~/pz-console-src
npm ci
npm test
sh deploy/publish-local.sh
sudo systemd-analyze verify /etc/systemd/system/pz-console.service /etc/systemd/system/zomboid@.service
```

Create the dashboard credential once. Use a unique password of at least 12 characters. The file stores a salted scrypt hash.

```sh
read -r -s -p 'Dashboard password: ' pz_dashboard_password
printf '\n'
printf '%s\n' "$pz_dashboard_password" | node deploy/password.mjs |
  sudo sh -c 'umask 077; cat > /etc/pz-console/dashboard.env'
unset pz_dashboard_password
sudo grep -q '^PZ_PASSWORD_HASH=.' /etc/pz-console/dashboard.env
sudo systemctl enable --now pz-console.service
```

On the Mac, open an SSH tunnel, then browse to [http://127.0.0.1:8080](http://127.0.0.1:8080) and sign in as `admin`. Set `PZ_USERNAME` in `dashboard.env` if you want a different username.

```sh
ssh -N -o ExitOnForwardFailure=yes -L 8080:127.0.0.1:8080 patrick@192.168.1.50
```

### Updates from a public GitHub repository

To bootstrap GitHub updates on an already configured Debian host, publish once from a clone. Use a branch whose writers you trust to publish server code.

```sh
sudo apt install git
git clone https://github.com/rutherfordjp8/pz-console.git ~/pz-console-github
cd ~/pz-console-github &&
  npm ci &&
  npm test &&
  sh deploy/publish-local.sh &&
  sudo /usr/bin/python3 -I /opt/pz-console/updater.py configure rutherfordjp8/pz-console --branch main &&
  sudo systemctl restart pz-console.service
```

For a fork, use its clone URL and repository name.

Open **Updates**, choose **Check GitHub**, and install the update when ready. Each pushed commit has a unique revision. The dashboard displays the first 12 characters of the running commit and links to the latest checked commit. A build from a clean checkout is stamped with its commit. A build copied with rsync appears as **Local build** until a GitHub update is installed.

The update service clones the configured branch with a separate build account, builds and tests it, and switches the application to the finished release. It restarts the dashboard and reverts to the previous application if the dashboard fails its startup check. Sign in again after the dashboard restarts. Game instances continue running with the launcher they started with. Sudo rules, systemd units, and the root updater itself are refreshed through the manual publish steps above. Credentials, instance registration, and game files stay on Debian.

Use `sudo journalctl -u pz-console-update.service -n 80 --no-pager` for build or update errors.

### Enable LAN browser access

Publish the current build first. On Debian, enable HTTPS on the UM450's LAN address and restart the dashboard.

```sh
sudo apt install openssl iproute2
sudo /usr/bin/python3 -I /opt/pz-console/app/deploy/enable-lan.py 192.168.1.50
sudo systemctl restart pz-console.service
```

The helper detects the subnet from Debian's assigned address. The HTTPS listener binds to that address and accepts clients from that subnet. Its default port is 8443. Keep that port off your router’s port-forwarding list. The original loopback listener stays available for SSH tunnels. Use a DHCP reservation if the UM450's address can change.

Copy the dashboard's public CA certificate over SSH and trust it for the dashboard address on your Mac. Run these on the Mac.

```sh
scp patrick@192.168.1.50:/etc/pz-console/lan-ca.crt "$HOME/Downloads/pz-console-lan-ca.crt"
security add-trusted-cert -r trustRoot -p ssl -s 192.168.1.50 \
  -k "$HOME/Library/Keychains/login.keychain-db" "$HOME/Downloads/pz-console-lan-ca.crt"
```

Open [https://192.168.1.50:8443](https://192.168.1.50:8443) from the LAN and sign in with your existing dashboard login. On other devices, install the same public CA certificate in the browser or device's trust store. If the HTTPS certificate expires or the server's IP address changes, run the Debian helper again with the current IP and restart the dashboard. The helper reuses the same CA. If you used the Mac trust command above for a previous IP, run it again with the current IP.

To disable LAN access, move `/etc/pz-console/lan.env` out of the way and restart the dashboard. If HTTPS fails to start, inspect `sudo journalctl -u pz-console.service -b -n 30 --no-pager`.

## Run Zomboid console commands

Select a running instance and open **Game console**. Type a command and use the suggestions, or send `help` to see the commands supported by your installed game. **Check mod updates** sends `checkModsNeedUpdate`. Watch the live output for the result. A command like `servermsg "Restart in 10 minutes"` accepts arguments using the usual game-console syntax.

The console attaches to the instance's standard input and displays its game output. Use the dashboard's **Stop** and **Restart** controls to shut the instance down. Console access needs a game launch using the updated systemd unit. After a dashboard update, schedule one explicit restart for each already running game instance you want to control. [Build 42 console commands](https://pineriver.net/support/project-zomboid/console-commands)

If **Ready to join** appears while the command console is unavailable, the game may still be running the launcher it loaded before the update. Use **Restart now** when ready. If the console is still unavailable after the game returns to **Ready to join**, check the unit and socket on Debian.

```sh
systemctl cat zomboid@um450-test.service
ls -l /run/zomboid-um450-test/console.sock
sudo journalctl -u zomboid@um450-test.service -b -n 50 --no-pager
```

## Create a server from the dashboard

Choose **New server** and enter a unique server name, two unused ports, and a password for the new world's in-game `admin` account. Creation copies `/home/patrick/pzserver` into `/var/lib/pz-servers/<name>/install` and creates a separate `data` directory. Disk use is roughly one additional dedicated server installation per instance. The copy excludes the Workshop cache and leaves the existing world alone. The new instance appears as **Stopped**. Click **Start** to initialize the fresh world.

The supervisor supplies the initial password when the game prompts for it on the first boot and clears the private credential file once the game reports ready. The root-owned provisioning command accepts a name and ports under fixed paths. It copies the installation as Patrick and registers the new systemd unit without starting it. Publishing the dashboard refreshes the exact sudo rules for existing instances and adds the provisioning command.

## Cancel a launch and diagnose a stall

Select **Cancel startup** while the instance is **Starting**. This interrupts the launch, so a hung server can be stopped before it is ready. Stopping a **Running** server still requests a save and clean quit. You can queue settings and mod changes while an instance starts. Edits saved after the launch read its config stay queued for the next start or restart. If the game journal stops at UPnP discovery, queue **Automatic router port mapping (UPnP)** off, cancel startup, and explicitly start again.

In **Operations → Game console**, expand **Dashboard activity** for timestamped start, stop, restart, cancel, and creation requests and results for the selected instance. The dashboard keeps the current and previous log under `/var/log/pz-console/` across dashboard restarts. For an existing stuck launch, the supervisor version loaded when that launch began determines how it responds to cancellation. The updated supervisor applies on the following start.

If the desktop or dashboard becomes unresponsive, check the game journal and the kernel for out-of-memory kills or storage errors once SSH is available. After a reboot, use `-b -1` in place of `-b` to inspect the previous boot if journald retained it.

```sh
sudo tail -n 80 /var/log/pz-console/activity.log
sudo journalctl -u zomboid@um450-test.service -b -n 100 --no-pager
sudo journalctl -k -b --no-pager | grep -Ei 'out of memory|oom-kill|killed process|I/O error'
free -h
```

### RakNet port conflict

If the game reports `Connection Startup Failed. Code: 5` after `Initialising RakNet`, check which process is using one of the game's configured UDP ports. Run these on Debian. The example listener filter uses the default ports.

```sh
grep -E '^(DefaultPort|UDPPort)=' "$HOME/Zomboid/Server/um450-test.ini"
sudo ss -H -lunp '( sport = :16261 or sport = :16262 )'
tmux list-sessions
```

Substitute the configured ports if they differ. If an old tmux server owns the listeners, attach to that console, run `save`, wait for it to finish, and run `quit`. If another game service owns them, identify it before changing any ports. Keep the configured ports and registered ports in sync. Once both game ports are free, explicitly start `um450-test` again. [RakNet startup result codes](https://github.com/facebookarchive/RakNet/blob/master/Source/RakNetTypes.h)

## Maintenance, backups, and test restores

- **Back up now** archives one instance's world, player accounts, configs, and the mod lists in its INI. If the instance is running, confirm the clean shutdown. It stays stopped after the backup.
- **Schedule maintenance** supports recurring backups and one-time restarts. The optional empty-server check requires a fresh player count. Restart countdowns broadcast a message in-game. A scheduled backup brings an originally running instance back up, applying any queued configuration on that launch. An interrupted dashboard job is marked failed so it can be checked before retrying.
- An existing world gets a cold backup before the launcher applies queued mod changes, starts with Workshop items that Steam may update, or starts against a changed Steam build ID where available. Archives are private under the instance's `.pz-console/backups` directory. Keep space for archives and copy important backups off the host.
- **Restore to test server** verifies the archive checksum and creates a new stopped instance with its own installation, ports, and data. It keeps the backed-up player accounts and resets public listing, automatic port mapping, and RCON access for the copy. Test the restored map and a known player before planning any live replacement. The archive contains the mod configuration. Steam supplies the available Workshop files when the test world starts.

In **Server mods**, **Preview mod changes** compares the queued configuration with the last successful start, or the current files when no start is recorded. Missing dependency notices use the locally available mod metadata. **Settings** explains each editable option, displays named preset values, shows a diff before saving, and keeps up to 30 edits that can be restored. Shutoff windows show the separate saved cutoff day when available. [Build 42 sandbox settings](https://pindrop.gg/project-zomboid/sandbox-settings)

**Operations → Game console** shows **Ready to join** after the startup marker and highlights relevant Workshop, version, Lua checksum, and startup errors from the journal.

In **Players**, refresh the current roster, send announcements, kick or ban players, manage the allowlist, and use **Change permissions** to assign a built-in game role. Choose **Player** to remove elevated access. [Build 42 access levels](https://loafhosts.com/guides/project-zomboid-access-levels/)

**Allow online user** uses the game's command for an online player. **Create account** registers a user with a password. The dashboard records the signed-in account and the action. Check **Game console** for the game's response. These controls and the empty-server check require a launch with the console-enabled systemd unit.

## Monitor resources and check for host sleep

Open **Resources** for host CPU and load, available memory, swap, disk space, uptime, and per-instance CPU, memory, and task counts. Samples refresh about every five seconds. Instance CPU is expressed per logical core, so a multithreaded server can exceed 100%. Stopped instances show no measurements. If a running unit lacks measurements after a dashboard update, accounting will be enabled on its next game launch.

If Debian suspends and then wakes while the dashboard is running, **Resources** shows the last observed resume and the dashboard records it in `/var/log/pz-console/activity.log`. While the entire host is asleep or offline, the browser can only mark the readings stale. A running Zomboid instance may also pause world time when no one is connected. In **Settings**, check **Pause when empty** if the machine remains reachable and only the game world seems paused.

On Debian, look for a suspend and resume pair and check whether the machine rebooted.

```sh
uptime
sudo journalctl --list-boots
sudo journalctl -b -u systemd-logind.service -u systemd-suspend.service -u systemd-hibernate.service --no-pager
sudo journalctl -k -b --no-pager | grep -Ei 'PM: suspend|PM: hibernation|out of memory|oom-kill|killed process|I/O error'
```

For an always-on UM450, optionally install the included host-wide systemd sleep policy. This disables suspend and hibernation for the machine. Dashboard updates leave the sleep policy alone.

```sh
sudo install -D -m 0644 /opt/pz-console/app/deploy/60-pz-console-awake.conf \
  /etc/systemd/sleep.conf.d/60-pz-console-awake.conf
systemd-analyze cat-config systemd/sleep.conf
```

To restore Debian's previous sleep policy, remove that drop-in. [Debian sleep configuration](https://wiki.debian.org/Suspend#Disabling_the_ability_to_suspend_and_hibernate_the_system)

## Register disposable instances first

You can also register a manually initialized installation from Debian. The helper reads each generated INI and rejects name, port, and directory collisions. Each instance requires its own physical installation tree and data directory. Separate installations give Steam separate Workshop caches and allow safe per-instance cache deletion. Avoid symlinked caches, hard-linked clones, and shared bind mounts. Run Zomboid as Patrick, who already owns the installed server and live data.

While logged in as Patrick on Debian, make two independent copies of the current **installation**. Exclude the Workshop cache and leave the live data directory alone. Confirm sufficient disk and RAM for two game JVMs and the existing server. If needed, reduce the disposable copies’ `-Xmx` in `ProjectZomboid64.json` before starting them.

```sh
for name in pz-scratch-a pz-scratch-b; do
  install -d "$HOME/$name-install" "$HOME/$name-data/Server"
  rsync -a --exclude='/steamapps/workshop/' "$HOME/pzserver/" "$HOME/$name-install/"
done

cat > "$HOME/pz-scratch-a-data/Server/pz-scratch-a.ini" <<'INI'
DefaultPort=17261
UDPPort=17262
Public=false
Open=false
INI
cat > "$HOME/pz-scratch-b-data/Server/pz-scratch-b.ini" <<'INI'
DefaultPort=17361
UDPPort=17362
Public=false
Open=false
INI
ss -lntu
```

Confirm the ports are free. Initialize each scratch instance interactively so you can enter its game administrator password without putting it in a command line. Wait for the `SERVER STARTED` marker, enter `save`, wait for the save to finish, enter `quit`, and wait for the process to exit. Repeat for `pz-scratch-b`.

```sh
name=pz-scratch-a
(cd "$HOME/$name-install" && ./start-server.sh -servername "$name" "-cachedir=$HOME/$name-data")
```

Check that the launch log reports Build 42, the expected data directory, the correct two ports, and a world under the scratch directory. The generated INI should contain `WorkshopItems`, `Mods`, and `Map`. Once both interactive boots are complete, register each stopped instance.

```sh
for name in pz-scratch-a pz-scratch-b; do
  sudo /usr/bin/python3 /opt/pz-console/app/deploy/register.py \
    "$name" "$HOME/$name-data" "$HOME/$name-install"
done
```

Use the same initialization and registration procedure for future instances. If RCON is enabled in an INI, the registry reserves its port too. The dashboard grants exact sudo commands for each registered unit only. Port changes require a coordinated registry and INI update by the operator while the instance is stopped. Leave RCON disabled unless you use it separately.

### Debian acceptance test

1. Start both scratch units from the dashboard. Each should move from **starting** to **running** after its own `SERVER STARTED` journal line. Compare their service PIDs and ports.

   ```sh
   systemctl show -p Id -p ActiveState -p MainPID -p InvocationID \
     zomboid@pz-scratch-a.service zomboid@pz-scratch-b.service
   sudo journalctl -u zomboid@pz-scratch-a.service -b -n 100 --no-pager
   ```

2. Restart scratch A from the dashboard. Verify its journal shows game save and shutdown before a new launch. Its invocation ID should change and scratch B’s PID and invocation ID should stay the same. Stop A and confirm B is still running. Then restart the dashboard with `sudo systemctl restart pz-console.service`, sign in again, and confirm B’s game PID and invocation ID are unchanged.
3. On scratch A, choose a small Build 42-tagged mod suitable for a disposable world. Use **Install only** and confirm the UI shows a pending change. A dashboard save should leave the on-disk INI and process untouched. Explicitly start A. Check the journal for the item’s Steam download and the game’s ready marker. Verify the ID is in `WorkshopItems` and files exist under `steamapps/workshop/content/108600/<item-id>` in A’s installation.
4. Reopen the item and compare its discovered IDs and any dependencies with the downloaded `mod.info` for this exact build. Enable the chosen IDs and explicitly restart. Verify the generated `Mods` value uses one literal leading backslash per ID and semicolon separators, and verify the mod loads in the game or journal. Check that **Last successful start** reflects the config the game was started with. Review journal warnings separately for any mod that failed to load.
5. Remove the mod from A, accept the world warning, and restart explicitly. Verify the item and its selected IDs have left the INI, and that the map and other mod order are intact. To test cache isolation, install the same item on B first, then stop A and choose **Clear local cache** on the item. A’s cached item directory should be gone and B’s cached item should remain. Steam may subsequently clean up or redownload files according to its own manifest.
6. To exercise **failed**, stop a scratch unit and temporarily give its INI a mismatched `UDPPort`. Start it and check **Recent errors** for the expected port validation message. Restore its registered port before starting again.

The console uses the dedicated game server’s startup downloads. Workshop compatibility comes from Steam’s author tags and is shown as **Unknown** when no Build 42 tag is available. Featured shows Steam’s weekly trending items. Popular lets you choose the time period. Other sorts, category and build tags, search, and pagination use the public Steam browse page. The public Steam response format can change. Configured items remain manageable from their IDs and cached metadata if Steam lookup fails. Install and enable validate the item against Steam before staging.

Settings edits are stored under the instance’s data directory in `.pz-console/pending.json`. On the next launch the console backs up the changed files under `.pz-console` and atomically replaces each file. Pending edits clear once the game reports ready. The editor preserves unedited text, comments, unknown keys and ordering in the files it reads. The game may perform its own normalization during a launch or shutdown. Dependencies and maps may need game-specific setup. The panel preserves the existing `Map` order and leaves custom map insertion to the operator.

### Workshop selection and load order

In **Server mods**, use **Up** and **Down**, then **Save load order**. This saves the `Mods` order for the next start or restart. **Load order at last successful start** shows the `Mods` sequence the dashboard supplied for that launch. The game can resolve dependencies as it loads. The dashboard keeps map order separate. A green check marks mods enabled in the running configuration. A Workshop item gets a check when one of its identified in-game mods is enabled there.

**Suggest load order** reads `require`, `loadModAfter`, and `loadModBefore` from the available Build 42 mod metadata. It uses the downloaded Workshop items and local mods to reorder the current draft. The notes call out missing requirements, incompatible mods, unreadable metadata, and cycles. Author instructions that appear only in a Workshop description still need manual review. [Build 42 mod.info fields](https://github.com/JBD-Mods/awesome-project-zomboid-build42-resources/blob/main/Examples/mod.info)

New Workshop items have detected in-game mods checked by default. **Queue download and enable** downloads the item and enables the checked IDs on the next start. **Queue download only** leaves its in-game IDs disabled. For a configured item, the checkboxes reflect the saved enablement state. Check or uncheck the IDs and use **Save enabled mods**. Confirm before disabling mods on an existing world. Removal and cache deletion are separate actions.

## Migrate `um450-test`

Proceed only after the disposable acceptance tests pass against your installed Build 42 release. Set a maintenance window. Before stopping the tmux game, inspect its console, note the running build and ports, and record an existing character, account and in-world landmark to verify after migration.

1. Start a preliminary backup while the old process is still running. Use it as a fallback snapshot only, since saves may be changing. These backups contain private game data and credentials.

   ```sh
   install -d -m 0700 "$HOME/pz-backups"
   umask 077
   rsync -a "$HOME/Zomboid/" "$HOME/pz-backups/um450-preflight/"
   ```

2. Attach to the tmux console with `tmux attach -t zomboid`. Enter `save`, wait for the save to finish, and enter `quit`. Confirm the process exited and its ports are free. Take a separate, consistent backup while it is stopped.

   ```sh
   umask 077
   pz_backup="$HOME/pz-backups/um450-test-$(date +%Y%m%d-%H%M%S).tar.gz"
   tar -C "$HOME" -czf "$pz_backup" Zomboid
   gzip -t "$pz_backup"
   tar -tzf "$pz_backup" | grep -E 'Server/um450-test|Saves/Multiplayer/um450-test|db/um450-test'
   ```

3. Register the existing name and directories in place. This leaves the world, player database, and configuration at their current paths. Registration does not start the service.

   ```sh
   sudo /usr/bin/python3 /opt/pz-console/app/deploy/register.py \
     um450-test /home/patrick/Zomboid /home/patrick/pzserver
   sudo systemctl start zomboid@um450-test.service
   sudo journalctl -fu zomboid@um450-test.service
   ```

4. Check that the build, ports, save path, and Workshop state match the old server. Connect with the existing player account and verify the same character and landmark. Confirm the dashboard shows **running**. If you want it to start at boot after verification, run `sudo systemctl enable zomboid@um450-test.service`.

To roll back, run `sudo systemctl disable --now zomboid@um450-test.service` and then `sudo systemctl mask zomboid@um450-test.service`. Confirm its process has exited. If the systemd launch or tests changed the save and you need the pre-migration state, move the current `~/Zomboid` aside before extracting the offline archive into `$HOME`. Restore only after deciding which post-migration progress can be discarded. Run `./start-server.sh -servername um450-test` from `~/pzserver` in the original tmux session. Keep the service masked while tmux owns the installation. To return to systemd, shut down tmux cleanly before running `sudo systemctl unmask zomboid@um450-test.service` and starting the unit.

## Update the game separately

Keep dashboard updates and SteamCMD updates separate. To update a game installation, explicitly stop its unit and confirm save and shutdown. In **Maintenance**, create a backup, or run the following on Debian as Patrick before running SteamCMD.

```sh
/usr/bin/python3 -I /opt/pz-console/app/deploy/pz-instance.py backup um450-test
```

Use your existing SteamCMD command for app `380870` with the intended branch and that instance’s install path. Test the new build on disposable data first. Game upgrades can change the save format. Start the game explicitly after the update and review its journal before admitting players.

[Debian Node.js package](https://packages.debian.org/trixie/web/nodejs) · [Build 42 hosting and cache paths](https://projectzom.com/hosting-a-server.html) · [Build 42 Workshop behavior](https://zomboid.ecstasyevrima.com/guides/build-42-mods-not-loading) · [Project Zomboid Workshop](https://steamcommunity.com/workshop/browse/?appid=108600)
