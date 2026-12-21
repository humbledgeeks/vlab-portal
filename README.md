# vLab Portal (vLab 2.0)

A self-contained, multi-user portal for **instant lab copies on VMware vSphere and NetApp ONTAP**.

**New users:** start with the [user guide](docs/user-guide.md).

An admin keeps a catalog of lab templates. Users get their own copy of a template in seconds: a FlexClone volume, a fresh set of VLANs and a new vApp. They can start, stop, snapshot, restore and remove that copy, and open its desktop in the browser.

vLab 2.0 is the successor to [madlabber/vlab](https://github.com/madlabber/vlab) (vlab 1.x). It **does not need vlab 1.x**: it has its own engine, settings and credentials.
* **Brownfield** (vlab 1.x already installed): the installer imports vlab 1.x's settings, saved credentials, descriptions and diagrams once. Existing templates and lab copies appear automatically, and vlab 1.x is left untouched.
* **Greenfield** (new site): the installer asks for vCenter and ONTAP settings and credentials, the same way vlab 1.x's installer did.

**Author:** Sean Hatfield ([madlabber](https://github.com/madlabber)), creator of vlab and [LabBuilder](https://github.com/madlabber/LabBuilder). **Contributor:** Allen ([humbledgeeks](https://github.com/humbledgeeks)).

---

## Contents
1. [What you get](#what-you-get)
2. [How it works](#how-it-works)
3. [Requirements](#requirements)
4. [Step 1 – Remote desktop host (Guacamole)](#step-1--remote-desktop-host-guacamole)
5. [Step 2 – Install the portal](#step-2--install-the-portal)
   * [Brownfield (vlab 1.x installed)](#brownfield-vlab-1x-installed)
   * [Greenfield (new site)](#greenfield-new-site)
   * [Linux (container)](#linux-container)
   * [Moving a Windows install to Linux](#moving-a-windows-install-to-linux)
6. [Step 3 – First sign-in and adding users](#step-3--first-sign-in-and-adding-users)
7. [Using the portal](#using-the-portal)
8. [Lab snapshots and restore](#lab-snapshots-and-restore)
9. [Rename and split clone (admins)](#rename-and-split-clone-admins)
10. [Lab templates](#lab-templates)
11. [Building labs with LabBuilder (Linux)](#building-labs-with-labbuilder-linux)
12. [Lab lifetime and extensions](#lab-lifetime-and-extensions)
13. [Retiring vlab 1.x (brownfield)](#retiring-vlab-1x-brownfield)
14. [Configuration reference](#configuration-reference)
15. [Update, backup, uninstall](#update-backup-uninstall)
16. [Security notes](#security-notes)
17. [Troubleshooting](#troubleshooting)
18. [Known limitations](#known-limitations)
19. [Credits](#credits)

---

## What you get

| | vlab 1.x | vLab Portal 2.0 |
|---|---|---|
| Sign-in | none: anyone who can reach the portal can provision or destroy | local accounts, admin and user roles, forced password change, lockout after 5 failed attempts |
| Who sees what | everyone sees everything | admins grant catalog labs per user; users see and control only their own copies |
| Quotas | none | per-user maximum number of labs (copies and builds together); users' labs [expire after 30 days](#lab-lifetime-and-extensions) |
| New labs from scratch | none | on Linux, [LabBuilder blueprints](#building-labs-with-labbuilder-linux) built from the portal, and custom labs put together by an admin |
| **Snapshots** | none for users | **users can snapshot their copy, restore to any snapshot, or reset it to exactly how it was deployed** |
| Engine | PowerShell scripts called with URL text (command injection) | own engine: one fixed action per request, validated names, `-File` with arguments |
| Long jobs | browser waits on the script | job queue with a live log; one job per lab at a time |
| Status | each page runs PowerShell | inventory refreshed in the background every 60 s |
| Remote desktop | Myrtille on IIS; shared password shown on the Admin page | Apache Guacamole with one-time encrypted tickets; the RDP password never reaches the browser |
| History | none | job history plus an audit log of every sign-in and change |
| Clean-up | port groups of destroyed labs are left behind, and VLANs can collide | destroy removes port groups on every host; provisioning removes stale ones and picks VLANs that are free on every host |
| Runtime | system Node 18 (end of life), nodemon, IIS, WinRM | private Node 24 LTS in `.\runtime`; no IIS, no WinRM |

## How it works

```mermaid
flowchart LR
  B[Browser] -- HTTP :8090 --> P[vLab Portal<br/>Node 24 + SQLite<br/>Windows Server]
  B -- one-time ticket :8085 --> G[Apache Guacamole<br/>guacd + web<br/>Linux host]
  P -- ps\engine.ps1<br/>PowerCLI --> V[vCenter / ESXi]
  P -- ps\engine.ps1<br/>NetApp.ONTAP --> O[ONTAP SVM<br/>FlexClone + SnapRestore]
  G -- RDP :3389 --> GW[lab gateway WAN IP<br/>NAT to jumphost]
```

* **Catalog**: ONTAP volumes named `lab_*` that are *not* clones (lab templates).
* **Lab copy**: a FlexClone of a template named `lab_<template>_<n>`, with its own vApp and VLAN-backed port groups.
* **Engine**: `ps\engine.ps1` (provision, start, stop, power off, destroy, snapshots, template actions) and `ps\inventory.ps1` (read-only status). It uses the VCF.PowerCLI and NetApp.ONTAP PowerShell modules.
* **Portal data**: users, grants, lab owners, jobs and the audit log are in `data\portal.db` (SQLite). Everything about the labs themselves lives in vCenter and ONTAP.
* **Connect**: sends Guacamole a signed, encrypted, 5-minute ticket for one user and one RDP target, the lab gateway's WAN IP on port 3389.

## Requirements

**Portal server (Windows)**
* Windows Server 2019, 2022 or 2025, with Windows PowerShell 5.1. A domain-joined server is fine.
* A Windows account that is a local administrator. The portal runs as this account, and its saved credentials are encrypted for this account only.
* Internet access during install to `nodejs.org`, `registry.npmjs.org` and `www.powershellgallery.com` (the last only if the modules aren't installed).
* About 300 MB of disk space and 1 GB RAM.

**Portal server (Linux, as a container)**: an alternative to the Windows server
* RHEL, Rocky or Alma 9+ with `podman` and `git`. Tested on RHEL 9.9. The same host can run Guacamole.
* A normal (non-root) account. The portal runs as a rootless container under it.
* Internet access during install to `registry.access.redhat.com`, `packages.microsoft.com`, `www.powershellgallery.com` and `registry.npmjs.org`.
* About 2 GB of disk space for the image. Nothing else is installed on the host.

**vSphere**
* vCenter with a cluster of ESXi hosts and either a **standard vSwitch** present on every host in it or a **distributed switch** the hosts are on.
* A port group for lab gateways' WAN side (for example `VM Network`).
* A vCenter account allowed to create vApps, port groups and DRS rules, and to register, reconfigure, power and unregister VMs.

**ONTAP**
* An SVM exporting an **NFS datastore** that is mounted on those hosts. Lab volumes are junctioned under it as `/<datastore>/lab_*`.
* **FlexClone** and **SnapRestore** licences (both are part of ONTAP One). SnapRestore is used for lab restore.
* An ONTAP account allowed to create, clone, mount, snapshot, restore and delete volumes on that SVM.

**Remote desktop (optional, recommended)**
* Any Linux host with Podman (RHEL, Rocky or Alma 9+) or Docker (Ubuntu, Debian, …), 2 GB RAM.
* Each lab gateway forwards TCP 3389 on its WAN IP to the lab jumphost. LabBuilder pfSense gateways do this with the "RDP to Jumphost" NAT rule.

**Network ports**

| From | To | Port | Why |
|---|---|---|---|
| Users' browsers | portal server | 8090/tcp | portal |
| Users' browsers | Guacamole host | 8085/tcp | remote desktop |
| Portal server | vCenter, ONTAP management | 443/tcp | engine |
| Guacamole host | lab gateway WAN IPs | 3389/tcp | RDP to jumphosts |

## Step 1 – Remote desktop host (Guacamole)

Optional, but do it first so the portal installer can take the URL and key. You can also add them later by re-running the installer.

On the Linux host, as a normal user:

```bash
git clone https://github.com/humbledgeeks/vlab-portal.git vlab-portal
cd vlab-portal/guacamole
./install-guacamole.sh            # optional: a port other than 8085, e.g. ./install-guacamole.sh 9085
```

When it finishes it prints:

```
 Guacamole URL : http://10.0.0.5:8085/guacamole
 JSON key      : 3f9c…(32 hex characters)
```

If the script asks for them, also run its two `sudo` lines:

```bash
sudo firewall-cmd --permanent --add-port=8085/tcp && sudo firewall-cmd --reload   # open the port
sudo loginctl enable-linger $USER                                                # Podman: keep running after logout and at boot
```

The script runs Guacamole 1.6.0 with **only** encrypted-JSON login, so there is no Guacamole user database and no default `guacadmin` account. The key is kept in `~/guacamole/guacamole.env` (mode 600).

## Step 2 – Install the portal

Sign in to the Windows server as the account that should run the portal, then:

```powershell
git clone https://github.com/humbledgeeks/vlab-portal.git C:\vlab-portal          # or download the ZIP and extract it to C:\vlab-portal
```

Use a path **without spaces**. Then open **Windows PowerShell as Administrator**:

```powershell
cd C:\vlab-portal
Set-ExecutionPolicy -Scope Process Bypass -Force
.\install.ps1 -GuacamoleUrl http://<guac-host>:8085/guacamole -GuacamoleKey <32-hex-key>
```

Leave out the two Guacamole parameters if you skipped Step 1.

The installer works out which case applies by itself:

| Found | Mode | What happens |
|---|---|---|
| `C:\vlab\settings.cfg` (vlab 1.x) | **brownfield** | imports settings, credentials, descriptions and diagrams |
| nothing | **greenfield** | asks for settings and credentials |
| an earlier vLab Portal `config.json` | **reinstall** | keeps settings, credentials and users; updates the runtime and task |

Options: `-LegacyVlabRoot D:\vlab` if vlab 1.x is somewhere else, `-Greenfield` to ignore an existing vlab 1.x, `-Port 8091` for a different port.

### Brownfield (vlab 1.x installed)

Run the installer **as the account that runs vlab 1.x**, so it can read vlab's saved credentials. It then:

1. Reads `C:\vlab\settings.cfg` and shows the values it imported:

   | vlab 1.x key | becomes (config.json) |
   |---|---|
   | `sitename` | `site.name` |
   | `vCenter`, `VICluster`, `vswitch`, `VIPortgroup`, `vlanbase` | `vcenter.server`, `.cluster`, `.vswitch`, `.wanPortgroup`, `.vlanBase` |
   | `cluster_mgmt`, `vserver`, `VIDatastore` | `ontap.cluster`, `.svm`, `.datastore` |
   | `newID`, `autostart` | `labs.firstId`, `labs.autostart` |
   | `rdpdomain`, `rdpuser`, `rdppassword` | `rdp.domain`, `.user`, `.password` |
2. Copies `vicred.clixml` and `nccred.clixml` into `data\`. If another Windows account saved them, it asks for the credentials instead.
3. Copies `cmdb\descriptions.tbl`, `cmdb\*.jpg|png` and `cmdb\*.conf` into `catalog\`. After that, `.conf` files are also read straight from `C:\vlab\cmdb` (`legacyCmdbDir`), so one added there later is used too.
4. Tests the vCenter and ONTAP connections and reports how many lab volumes it sees.
5. Installs Node.js 24, opens the firewall, and asks for your Windows password to register the boot task.

Existing lab copies appear in the portal as **unassigned**; give them to users under **My labs**. vlab 1.x is not changed and keeps working, so both can run side by side while you switch over.

### Greenfield (new site)

The installer asks for:

| Setting | Example | Meaning |
|---|---|---|
| Portal name | `Acme Lab Portal` | shown in the browser |
| vCenter server | `vcsa.lab.local` | |
| vSphere cluster | `Lab-Cluster` | where lab VMs run |
| Switch type | `standard` | `standard` or `distributed` (LabBuilder's `vswitch_type`) |
| vSwitch | `vSwitch0` | lab port groups are created on it: on every host of the cluster for a standard vSwitch, once for a distributed switch |
| WAN port group | `VM Network` | lab gateways' outside network |
| VLAN base | `1000` | lab VLANs are allocated above this; your physical switch ports must trunk the range |
| ONTAP cluster address | `10.0.0.30` | cluster management LIF |
| SVM | `svm_labs` | holds the lab volumes |
| NFS datastore | `LABs` | lab volumes are junctioned at `/LABs/lab_*`, and that path is mounted in vSphere as this datastore |
| First copy number | `1000` | copies are named `lab_x_1001`, `lab_x_1002`, … |
| Autostart | `false` | power copies on right after provisioning |
| RDP domain, user, password | `lab`, `administrator`, … | default jumphost login for **Connect**; override per lab with a `.conf` file (see [Lab templates](#lab-templates)) |

It then installs **VCF.PowerCLI** and **NetApp.ONTAP** if they're missing (a few minutes), asks for the **vCenter** and **ONTAP** credentials, tests both connections, and finishes as for brownfield.

For an unattended install, pass `-SettingsFile settings.json`, containing the keys `siteName, vcenter, cluster, vswitch, wanPortgroup, vlanBase, ontapCluster, svm, datastore, firstId, autostart, rdpDomain, rdpUser, rdpPassword`. Credentials are still prompted for, unless `data\*.cred.xml` already exist.

Next, add lab templates (see [Lab templates](#lab-templates)). The catalog stays empty until at least one `lab_*` volume exists.

### Linux (container)

The portal also runs on a Linux host as a rootless Podman container, next to Guacamole. The image holds Node 24, PowerShell 7, VCF.PowerCLI and NetApp.ONTAP, so nothing is installed on the host itself. The engine and the portal are the same code as on Windows.

As the account that will own the portal (not root), in a path **without spaces**:

```bash
git clone https://github.com/humbledgeeks/vlab-portal.git ~/vlab-portal
cd ~/vlab-portal
./install.sh
```

The installer:

1. builds the image (several minutes the first time, seconds after that);
2. asks for the settings in the [greenfield](#greenfield-new-site) table, or keeps an existing `config.json`;
3. asks for the vCenter and ONTAP logins and tests both connections;
4. finds Guacamole on the same host (Step 1) and sets up the **Connect** button by itself. For a Guacamole on another host it asks for the URL and key, or pass `--guacamole-url` and `--guacamole-key`;
5. installs and starts the `vlab-portal` service, which also starts at boot.

If it prints them, run its two `sudo` lines:

```bash
sudo firewall-cmd --permanent --add-port=8090/tcp && sudo firewall-cmd --reload   # open the port
sudo loginctl enable-linger $USER                                                # keep running after logout and at boot
```

**With LabBuilder on the same host**, the installer can take the settings from LabBuilder's main vars file, so you don't enter them twice:

```bash
./install.sh --labbuilder-vars ~/LabBuilder/vars/main.yml
```

It shows what it found (vCenter, cluster, vSwitch, WAN port group, VLAN start, ONTAP cluster, SVM and `ontap_vol_labs` as the datastore) and asks before using it. It then offers to copy the vCenter and ONTAP logins from that file (and from `secrets.yml` next to it) and asks only for what LabBuilder doesn't hold: the portal's name, the lab numbering and the RDP login. This needs a vSphere-style vars file; without a `vcenter_address` it asks the questions as usual. LabBuilder's own `setup.sh` passes this option for you.

With this option the portal also **gets missing diagrams from LabBuilder**. A template that has no picture in `catalog/`, and whose name is a LabBuilder blueprint (`inventories/<name>.yml`), gets the one LabBuilder draws with `make diagram <name>`, within a minute or two of the template appearing. A picture you uploaded is never replaced; to get LabBuilder's again, delete yours from `catalog/`. One that came from LabBuilder is drawn again when VMs are added to the blueprint, removed or change type; LabBuilder's own `diagrams/` stays as it is. To run it by hand: `linux/diagrams.sh`. Its log: `journalctl --user-unit vlab-portal-diagrams`.

It also turns on **Blueprints**, so labs can be built from the portal (see [Building labs with LabBuilder](#building-labs-with-labbuilder-linux)).

Options: `--port 8091` for a different port, `--labbuilder-vars FILE`, `--skip-credentials`, `--skip-service`. Re-running `./install.sh` is safe: it keeps settings, logins and users.

What differs from Windows:

| | Windows | Linux |
|---|---|---|
| Runs as | scheduled task "vLab Portal" | `systemctl --user status vlab-portal` |
| Server log | `logs\portal.log` | `journalctl --user -u vlab-portal -f` |
| Update | `.\update.ps1` | `./update.sh` |
| Uninstall | `.\uninstall.ps1 -RemoveData` | `./uninstall.sh --remove-data` |
| Saved vCenter and ONTAP logins | encrypted for the Windows account | **not encrypted**: PowerShell can't do that on Linux. They are protected by file permissions only (`data/` is mode 700, the files 600) |
| vlab 1.x import (brownfield) | yes | no; put any `<lab>.conf` files in `catalog/` |
| Diagram and `.conf` file names | any case | must match the template name exactly, including case |

### Moving a Windows install to Linux

The portal's state is `config.json`, the `catalog\` folder and the database in `data\`. The saved logins can't be moved, because Windows encrypted them for its own account; the Linux installer asks for them again.

1. **On Windows**, stop the portal and disable its task, so that only one portal ever runs against the labs:
   ```powershell
   Stop-ScheduledTask -TaskName 'vLab Portal'; Disable-ScheduledTask -TaskName 'vLab Portal'
   Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.ExecutablePath -like 'C:\vlab-portal\runtime\*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
   ```
2. **Copy to the Linux host**: `config.json`, everything in `catalog\`, and `data\portal.db` together with `data\portal.db-wal` (the latest changes may still be in the `-wal` file). Leave `data\*.cred.xml` behind.
3. **On Linux**, clone the repo as above, then put `config.json` in the clone's folder, the catalog files in `catalog/` and the database files in `data/`.
4. Run `./install.sh`. It keeps the settings, asks for the two logins and starts the portal.
5. Sign in with your existing account. Users, permissions, lab ownership and history come across.

To go back: `systemctl --user stop vlab-portal` on Linux, then `Enable-ScheduledTask` and `Start-ScheduledTask -TaskName 'vLab Portal'` on Windows. Anything done in the Linux portal in between is not in the Windows database.

## Step 3 – First sign-in and adding users

1. Open `C:\vlab-portal\data\initial-admin-password.txt`. It is created when the portal first starts.
2. Browse to `http://<server>:8090` and sign in as **admin** with that password. You'll be asked to choose a new one (10+ characters). Then delete the file.
3. Go to **Users → New user** and set:
   * **Role**: *User* (only their own labs) or *Admin* (everything).
   * **Max labs**: how many labs they may hold at once, copies and builds together (5 unless you change it; admins have no limit).
   * **Catalog labs this user can launch**: tick the templates they may copy.
   * **May build labs from blueprints**, and which ones (only with [LabBuilder](#building-labs-with-labbuilder-linux)).
4. The portal shows a **one-time password** once. Give it to the user; they must change it at first sign-in. **Reset password** issues a new one, and **Disable** blocks sign-in and ends their sessions immediately.

## Using the portal

**Users**
* **Catalog → Provision** clones the template. The job page shows the live log, and the copy is usually ready within a minute. The copy's VMs are named after it, like a built lab's: the template's `lab_gateway` becomes `lab_1001_gateway` in copy `lab_1001`.
* **My labs**:
  * **Start** powers on the copy.
  * **Connect** opens the jumphost desktop in a new tab. It appears once the lab is running and the gateway has an IP.
  * **Shut down** shuts down the guest OSes; **Power off** is a hard stop.
  * **Snapshots** opens the lab page: its VMs (power state, IP, guest OS, vCPU/RAM), snapshots (see the next section), diagram and job history.
  * **Destroy** deletes the copy's VMs, VLANs and volume. You must type the lab name to confirm.
  * **Request more time** (on the lab page) asks an admin to extend a lab that expires (see [Lab lifetime and extensions](#lab-lifetime-and-extensions)).
* **Blueprints → Build** builds a new lab from scratch. The page is there only for users who may build.
* **Dashboard**: your labs, cluster capacity, and **Recent activity** from the last 8 hours (plus any job still running).
* **Activity** shows all your jobs and their logs.

**Admins**, in addition:
* **My labs** (for admins): every copy, with an owner drop-down to reassign copies and a **Manage…** menu (also on each copy's page) with **Rename…** and **Split clone to new template…** (see [Rename and split clone](#rename-and-split-clone-admins)).
* **Catalog → Manage…** on each template:

  | Item | What it does |
  |---|---|
  | Edit description | text on the catalog card (stored in `catalog\descriptions.tbl`) |
  | Upload / Replace diagram | PNG or JPEG (up to 10 MB) shown on the catalog card and on every copy of the template (stored as `catalog\<template>.png` or `.jpg`) |
  | New master snapshot | snapshot `master` of the template (the previous one is kept, renamed `master.<date>`); new copies start from it, existing copies are unaffected |
  | Enable (import) | mounts the template volume if needed, creates its vApp and registers its VMs |
  | Disable | removes the template vApp from vCenter; the volume, snapshots and port groups are kept |
  | Start / Shut down / Power off template | power the template's VMs on or off, e.g. to update the template itself |
* **Catalog → template name** opens the template's page: status, gateway IP, its VMs (power state, IP, guest OS, vCPU/RAM), diagram and job history. While the template is running, **Connect** (on the card and the page) opens its jumphost desktop, e.g. to update the template.
* **Settings**: rename the portal (top-left, browser tab and sign-in page). Takes effect at once; blank goes back to `site.name` from `config.json`.
* **Refresh status** re-reads vCenter and ONTAP now instead of within 60 seconds.
* **Audit log**: every sign-in, failed sign-in, provision, power action, snapshot, restore, rename, split clone, connect and user change, with the source IP.

## Lab snapshots and restore

Every lab copy has a **Snapshots** section on its page.

* **Take snapshot**: saves the copy's whole state (all VM disks and settings) under a name you choose. It's instant, using an ONTAP snapshot of the copy's FlexClone volume.
  * A copy can hold up to **5** snapshots (`labs.maxSnapshotsPerLab`); delete one to make room.
  * Snapshots of a **running** lab are allowed but crash-consistent, like pulling the power plug, and the portal warns about this. Shut down first for a clean snapshot.
* **Restore**:
  1. Powers the copy off.
  2. Rolls its volume back with SnapRestore.
  3. Re-registers the VMs.
  4. Reconnects them to **the copy's own** networks, serial pipes and settings.

  The copy is left powered off. ONTAP deletes any snapshots taken **after** the one you restore, and the portal says so before you confirm.
* **Reset to original**: every copy has a permanent "Original (as deployed)" snapshot, the point it was cloned from. Resetting returns it to exactly how it was deployed. This works for copies made by vlab 1.x too.
* Only that one copy is touched. The template and other users' copies are never affected.

Restoring needs the **SnapRestore** licence (part of ONTAP One).

## Rename and split clone (admins)

Both are on the **Manage…** menu of a lab copy (**My labs** or the copy's page). Only admins see the menu, and the server refuses both actions for anyone else. Each runs as a job with a live log; the job page links to the result when it finishes.

**Rename…** gives a copy a new name everywhere, like vlab 1.x's `rename-vlab.ps1`:
1. Powers the copy off (it stays off) and unregisters its VMs. Their files stay on the volume.
2. Renames its port groups in place, keeping their VLANs. A copy with private vSwitches (trunked templates) gets new vSwitches with the same MTU, security settings and port groups, and the old ones are removed. Distributed switches and port groups are renamed in place.
3. Renames the ONTAP volume, its junction (the datastore folder) and the vApp.
4. Re-registers the VMs, renames them after the copy, and reconnects their NICs and serial pipes to the new names.

The owner, snapshots and **Reset to original** are kept. The portal remembers the copy's earlier names, so restoring a snapshot taken before the rename reconnects that snapshot's old networks too. A rename takes a few minutes.

**Split clone to new template…** makes an independent copy of a lab and publishes it in the **Catalog**. The source copy is not changed.
1. Snapshots the source copy and makes a FlexClone of it under the new name.
2. Checks the split's space estimate against the aggregate's free space, and stops (removing the clone) if it doesn't fit.
3. Splits the clone in ONTAP (`volume clone split`), so it no longer depends on the source or the template. This copies every shared block, so it takes a while for big labs; the job log shows progress.
4. Creates the new template's vApp, its own networks (new VLANs, or private vSwitches for trunked labs), registers and reconnects its VMs, and takes its `master` snapshot.

The new template appears in the Catalog only when the job has finished. It starts with the source's description (with "split from …" added), diagram and RDP login (`.conf`). Grant users access to it on the **Users** page. If the source lab is running, the template is crash-consistent; shut the lab down first for a clean one.

**Names**: `lab_` then letters, digits, dot, dash or underscore. Because networks are matched by name prefix, a new name can't be the start of another lab's name (`lab_demo` when `lab_demo_v2` exists) or start with the name of a lab copy (`lab_x_1001_v2`).

## Lab templates

A template is anything the engine can clone. Labs built with [LabBuilder](https://github.com/madlabber/LabBuilder) and vlab 1.x templates work as they are. By hand, a template is:

1. An ONTAP volume `lab_<name>` on the SVM, junctioned at `/<datastore>/lab_<name>`.
2. The lab's VM folders inside it.
3. A vApp named `lab_<name>` with those VMs. **Enable (import)** creates it.
4. Port groups `lab_<name>_net1`, `_net2`, … for the lab's internal networks. Copies get their own `lab_<name>_<n>_net1`, … on free VLANs.
5. A VM named `gateway` or `lab_<name>_gateway` (without one, a VM whose name contains `gateway`). Its first network card that isn't on a lab network is connected to the WAN port group, and its first IP is used for **Connect**.
6. Optional: a `master` snapshot. Copies are cloned from it; without one, the engine snapshots the template at provision time.
7. Optional: `catalog\lab_<name>.jpg` or `.png` (picture), a line in `catalog\descriptions.tbl` (text) and `lab_<name>.conf` (RDP login, below).

Templates whose internal networks are trunk (VLAN 4095) port groups get private vSwitches per copy, as in vlab 1.x. A template on its own distributed switch (LabBuilder makes one for labs with their own VLANs) gets its own distributed switch per copy, on every host but without uplinks; the copy's keep-together DRS rule keeps its VMs on one host.

On a distributed switch the portal marks what it makes for a copy (`vLab Portal <copy>` as the port group's description and the switch's contact name), and destroy, rename and delete only change port groups and switches marked for that lab, or by LabBuilder (`LabBuilder <lab>`).

**RDP login per lab (`.conf`)**: a file named after a lab, with any of these lines:
```
rdpdomain=lab
rdpuser=administrator
rdppassword=...
```
**Connect** uses the first file it finds, in this order:
1. the lab's own name (`lab_x_1001.conf`, for one copy only), then its template's (`lab_x.conf`, for every copy);
2. in `catalog\` first, then in vlab 1.x's `C:\vlab\cmdb` (`legacyCmdbDir`).

Keys missing from the file fall back to `rdp.*` in `config.json`. A key that is present but blank stays blank, as in vlab 1.x: `rdpdomain=` means a local account, not the default domain. Files are read at each Connect, so no restart is needed.

## Building labs with LabBuilder (Linux)

With [LabBuilder](https://github.com/madlabber/LabBuilder) on the same host and under the same account, the portal can build LabBuilder's blueprints. Turn it on with:

```bash
./install.sh --labbuilder-vars ~/LabBuilder/vars/main.yml
```

### Building

* **Blueprints** lists the `lab_*` blueprints in LabBuilder's `inventories/` and `inventories/priv/`, with their diagram, VMs and memory. Changes there show up by themselves.
* **Build** makes a new lab named `lab_b<number>_<user>_<blueprint>`. Only its owner and admins see it, under **My labs**. It has the same power, **Connect** and **Destroy** buttons as a copy, but no snapshots, rename or split clone.
* Builds run one at a time; others wait in the queue. A small lab takes about an hour. The job page shows the steps; admins also see LabBuilder's full output, which **can contain passwords**.
* If a build fails, the lab stays, marked as incomplete, so you can look at it. It counts towards the owner's limit until it is destroyed.

Admins can build everything. A user needs both **May build labs from blueprints** and the blueprint itself ticked under **Users → Edit**.

The portal refuses a build when:

* the blueprint uses fixed names for its datastore, networks or VMs that another lab would share;
* an ISO or OVA it needs is missing from LabBuilder's `files/`;
* the owner is at their limit;
* the cluster has less free memory than the lab needs (counting builds that wait or run), or less than 10% of the lab storage is free.

Blueprints whose name ends in `_stage2` are not listed: LabBuilder runs those inside the lab they belong to.

### Custom labs (admins)

**Blueprints → New custom lab** makes a blueprint from parts. Every custom lab has a pfSense firewall (`gateway`), a domain controller (`dc01`) and a jump server (`jump01`) that joins the domain and is what **Connect** opens. You can add:

| Part | At most | Versions offered |
|---|---|---|
| Windows server | 10 | Server 2019, 2022, 2025 (evaluation) |
| Linux VM | 10 | AlmaLinux 9, Rocky Linux 9, RHEL 9, RHEL 8 |
| Nested ESXi host | 8 | the ESXi ISOs in LabBuilder's `files/` |
| vCenter | 1 | the vCenter OVAs in `files/` |
| ONTAP simulator (single node) | 4 | the simulator OVAs in `files/` |

The lab has one network (192.168.0.0/24, domain `lab.test`) and, if you want it, a second one (192.168.10.0/24). You choose the blueprint's name when you create it. It is saved as `<name>.yml` in LabBuilder's `inventories/`, next to LabBuilder's own blueprints, so `make` finds it too. (Git shows it there as a new file. If LabBuilder later gets a blueprint of the same name, `git pull` stops until you rename yours.) Ones made by earlier versions are in `inventories/priv/`; they keep working, and move when you save them again.

You can build it again, **Edit** it, rename it (change the name under **Edit**; grants and labs already built go along), **Delete** it and grant it to users. Editing or deleting it doesn't change labs already built, and is refused while one is being built from it. The portal never changes blueprints it didn't make.

### How it works

The portal's container has no access to LabBuilder. It leaves a request in `data/`, and two services on the host act on it:

| Service | Does | Log |
|---|---|---|
| `vlab-portal-builder` | runs LabBuilder's `make prep`, `build` and `post` for one lab at a time | `journalctl --user -u vlab-portal-builder`, and `builds/<build>/full.log` |
| `vlab-portal-blueprints` | keeps the list of blueprints, and saves or deletes custom ones | `journalctl --user -u vlab-portal-blueprints` |

To stop a running build: `systemctl --user stop vlab-portal-builder`. The lab is then marked as incomplete; destroy it in the portal.

## Lab lifetime and extensions

Every lab that belongs to a **user** lasts 30 days, copies and builds alike:

1. **Day 30**: the portal powers the lab off (a hard stop), and it can't be started.
2. **7 days later**: the portal **deletes** it, unless the user has asked for more time and no admin has decided yet.

Labs that belong to an admin, or to nobody, never expire. The expiry date is on the lab's page and in the lab lists. The 7 days count from when the portal noticed the lab had expired, so a portal that was off for weeks doesn't delete labs without warning.

* **More time**: the owner uses **Request more time** on the lab page and gives a reason. Admins see the request on the **Dashboard** and under **My labs**, and **Approve** it for 1 to 365 days or **Decline** it. After approval an expired lab can be started again.
* **Changing the owner** restarts the 30 days for a user, and clears the date for an admin.
* **Updating from a version without expiry**: users' existing labs get 30 days from the first start of the new version. Tell your users beforehand.

Requests, decisions and everything the portal powers off or deletes by itself are in the **Audit log**.

## Retiring vlab 1.x (brownfield)

Once everyone uses the new portal:
1. Stop the vlab 1.x Node.js portal (port 8081). Close its console window or remove whatever starts it.
2. Optional: uninstall **Myrtille** and the IIS role if nothing else uses them.
3. You can keep `C:\vlab` as a fallback or archive it. vLab Portal does not use it after installation.

## Configuration reference

`C:\vlab-portal\config.json`. The installer writes it, and only the installing account, SYSTEM and Administrators can read it. See `config.example.json`.

| Key | Default | Meaning |
|---|---|---|
| `port` | `8090` | HTTP port. If you change it, add a firewall rule and restart |
| `inventoryIntervalSec` | `60` | how often status is re-read from vCenter and ONTAP |
| `maxConcurrentJobs` | `2` | jobs that may run at the same time; each lab runs one at a time |
| `secureCookies` | `false` | `true` when users reach the portal through HTTPS (reverse proxy) |
| `site.name` | `vLab Portal` | portal name in the browser; admins can override it under **Settings** without a restart |
| `vcenter.server`, `.cluster`, `.vswitch`, `.wanPortgroup`, `.vlanBase` | | see the greenfield table |
| `vcenter.vswitchType` | `standard` | `distributed` when `vcenter.vswitch` is a distributed switch |
| `vcenter.vmDatastore` | | Without ONTAP only: the datastore the built labs are on (LabBuilder's `lab_vm_datastore` in its main vars). Leave `ontap.cluster` empty and the portal turns cloning off: no catalog, copies, snapshots, rename or split. Built labs are listed, started, stopped and deleted as usual; deleting one deletes its VMs' files on this datastore. |
| `vcenter.esxiHost` | | A standalone ESXi host with no vCenter: leave `vcenter.server` empty (or the same). Labs then go in resource pools instead of vApps, with no DRS rules, and always on standard switches. The same test as LabBuilder's `post`; the installer copies it from `esxi_hostname` (or `esxi_address`). |
| `ontap.cluster`, `.svm`, `.datastore` | | see the greenfield table |
| `ontap.junctionRoot` | `/<datastore>` | set only if lab volumes are junctioned somewhere else |
| `labs.firstId`, `.autostart` | `1000`, `false` | copy numbering; power on after provisioning |
| `labs.maxSnapshotsPerLab` | `5` | user snapshots per copy (the original is extra) |
| `rdp.domain`, `.user`, `.password` | | default jumphost login for Connect |
| `legacyCmdbDir` | `C:\vlab\cmdb` | vlab 1.x folder also searched for `<lab>.conf` RDP logins; `""` turns this off |
| `guacamole.url`, `.jsonSecretKey` | | empty turns **Connect** off |

Credentials are kept in `data\vcenter.cred.xml` and `data\ontap.cred.xml` (PowerShell `Export-Clixml`, encrypted for the portal account). To change one, delete the file and re-run `.\install.ps1`.

After editing `config.json`, restart the portal:
```powershell
Stop-ScheduledTask 'vLab Portal'; Start-ScheduledTask 'vLab Portal'
```

## Update, backup, uninstall

* **Update**: `cd C:\vlab-portal; .\update.ps1` (elevated). It runs `git pull` and `npm ci`, stops the portal, backs up `data\portal.db` and starts the portal.
* **Backup**: copy `data\` (database and credentials), `catalog\` and `config.json`.
* **Restore a backup** that an update made: stop the portal, delete `portal.db`, `portal.db-wal` and `portal.db-shm` in `data`, copy `portal-<time>.db.bak` to `portal.db` and, if there is one, `portal-<time>.db.bak-wal` to `portal.db-wal`, and start the portal. The `-wal` file holds the latest changes.
* **Move to a new server**: install there, stop the task, copy `data\portal.db`, `data\portal.db-wal` and `catalog\` across, start the task. Credentials must be re-entered on the new server, since they are encrypted per machine and account.
* **Uninstall**: `.\uninstall.ps1` removes the boot task and firewall rule and keeps `data\`. Add `-RemoveData` to delete users and history. Labs, vCenter and ONTAP are untouched.
* **On Linux**: `./update.sh` runs `git pull`, rebuilds the image, backs up `data/portal.db` and restarts the portal. `./uninstall.sh` removes the service and the image and keeps `data/`; add `--remove-data` to delete users and history. Backup is the same three things. Coming from a version without LabBuilder builds, run `./install.sh --labbuilder-vars <file>` after the update to set them up.

## Security notes

* **Accounts and sessions**: passwords are stored as scrypt hashes. Sessions are random 256-bit tokens stored only as hashes, valid for 12 hours. After 5 failed sign-ins a username is locked for 15 minutes from that IP.
* **Requests**: state-changing requests must carry the portal's own header, cookies are `SameSite=Strict`, and a strict Content-Security-Policy applies.
* **Engine**: every action maps to one engine action with validated lab and snapshot names. Destroy and snapshot actions refuse anything that isn't a FlexClone copy, so templates can't be destroyed or rolled back by a user. Rename and split clone are admin-only, checked on the server.
* **HTTP only**: the portal serves plain HTTP. Beyond a trusted lab network, put it behind a TLS reverse proxy and set `secureCookies: true`. Do the same for Guacamole.
* **Stored secrets**: the default jumphost RDP password is stored in `config.json`, which is ACL-protected. The Guacamole JSON key works like a master key for lab desktops, so keep `config.json` and `~/guacamole/guacamole.env` private.
* **Saved logins on Linux**: the vCenter and ONTAP logins in `data/` are not encrypted there (see [Linux (container)](#linux-container)). Treat the host as an admin machine and keep other users off the portal's account.
* **LabBuilder builds**: the portal's container has no access to LabBuilder's files. It can read the build logs, though, and LabBuilder's output can contain passwords. Delete old folders in `builds/` you no longer need. The services on the host accept only a blueprint and a lab name, or a custom lab made of known parts, and check both again themselves. A blueprint can run commands on the host, so only people you trust should be able to change files in LabBuilder's `inventories/`.

## Troubleshooting

| Symptom | Cause / fix |
|---|---|
| Task *Ready* with last result `0x1`; nothing on port 8090 | broken task command line. Re-run `.\install.ps1`. Also check the folder path has no spaces |
| Page doesn't load from another PC | Windows Firewall: `Get-NetFirewallRule -Name vLabPortal-*` |
| "Reading lab status…" for several minutes, or an admin sees an inventory error | read `logs\portal.log`. Usually vCenter or ONTAP is unreachable or the credentials changed: delete `data\*.cred.xml` and re-run `.\install.ps1` **as the portal account** |
| "Key not valid for use in specified state" | the credential files were saved by another Windows account or on another machine; same fix as above |
| Installer stops at the credentials step, or says "must be trusted for delegation" | you're connected over SSH with a key (or another logon without a password), and Windows can't decrypt saved credentials without one. Run `install.ps1` from an RDP or console session. The installed portal is unaffected, since its boot task stores the password |
| Provision fails with "Template … is not enabled" | the template has no vApp; use **Manage… → Enable (import)** |
| Provision fails with "Port group … already exists … with VMs attached" | a VM somewhere still uses a port group with the new copy's name; find it in vCenter and move or remove it |
| Restore fails "Snapshot … not found" | it was already removed, either deleted or by restoring an older snapshot. Refresh the page |
| A copy's VMs show up outside their vApp in vCenter | run a restore or a provision; the engine moves them back. Destroy also finds them by their folder |
| **Connect** is greyed out | the lab isn't running, its gateway has no IP yet (wait for VMware Tools), or Guacamole isn't configured |
| Connect opens but can't reach the desktop | from the Guacamole host, `nc -vz <gateway-wan-ip> 3389` must work. Check the gateway's NAT rule and the RDP login (`rdp.*` in config.json, or the lab's `.conf`; see [Lab templates](#lab-templates)) |
| Rename or split clone refuses the name | it exists already, is the start of another lab's name, or starts with a lab copy's name (see [Names](#rename-and-split-clone-admins)) |
| **Blueprints** is missing from the menu | for a user: turn on **May build labs from blueprints** under **Users**. For an admin, an empty page means LabBuilder isn't set up: run `./install.sh --labbuilder-vars <file>` |
| A blueprint "can't be built" | an admin sees the reason on its card: a missing file (put it in LabBuilder's `files/` under that exact name) or fixed names |
| A build fails | open its job under **Activity**; an admin sees LabBuilder's full output there. Destroy the incomplete lab and build again |
| Split clone stops with "Not enough space" | the aggregate can't hold the split; free space or choose a smaller lab |
| Deleting a volume or snapshot in ONTAP fails with "has one or more clones" or "busy", after a Destroy | ONTAP keeps destroyed volumes in its **recovery queue** for 12 hours, and they still hold their parent. Wait, or as `set -privilege advanced`: `volume recovery-queue show -vserver <svm>`, then `volume recovery-queue purge -vserver <svm> -volume <name>` for the destroyed copy (purged volumes can't be recovered) |
| Forgot the admin password | another admin can reset it. Otherwise: stop the task, delete `data\portal.db` (users and history are lost; labs and credentials are not), start the task, and use the new `initial-admin-password.txt` |

On Linux the same fixes apply with `./install.sh` in place of `.\install.ps1`, `data/*.cred.xml` for the saved logins, and `journalctl --user -u vlab-portal` for the server log.

Logs: `logs\portal.log` (server), each job's log on **Activity**, and `podman logs guacamole-web` / `podman logs guacd` on the Guacamole host.

## Known limitations

* Building labs needs the Linux version of the portal with LabBuilder on the same host. A running build can't be cancelled from the portal, and a failed one starts over.
* The portal sends no messages. Users see the expiry date only in the portal.
* One vCenter cluster and one ONTAP SVM per installation.
* NFS datastores only. Set `vcenter.vswitchType` and `vcenter.vswitch` to match LabBuilder's `vswitch_type` and `esxi_vswitch`: the installer copies them from LabBuilder only on the first install.
* Status can lag reality by up to `inventoryIntervalSec`. Admins can use **Refresh status**.
* Copy names are reused after a copy is destroyed (`lab_x_1001` again). The engine removes stale port groups with that name first.
* Lab names must be `lab_` followed by a letter or digit. A vlab 1.x lab such as `lab__ThePenthouse` (two underscores) is ignored, along with its `.conf`, until its volume is renamed.
* A destroyed copy stays in ONTAP's volume recovery queue for 12 hours, still using space and holding its template's snapshot (see [Troubleshooting](#troubleshooting)).
* There is no **Delete template** in the portal; a template (including one made by split clone) is removed in vCenter and ONTAP.
* vlab 1.x's "authoring mode" (mount and unmount) is replaced by starting the template itself: edit it, then take a **New master snapshot**.

## Credits

* **Author:** Sean Hatfield ([madlabber](https://github.com/madlabber)). vLab Portal builds on the design of his **vlab**: FlexClone lab copies, the `lab_*` naming and the catalog files. It contains no vlab code, and the engine is a new implementation.
* **Contributor:** Allen ([humbledgeeks](https://github.com/humbledgeeks)).
* Remote desktop by [Apache Guacamole](https://guacamole.apache.org/).
