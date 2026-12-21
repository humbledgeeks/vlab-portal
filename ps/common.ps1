# Shared helpers for the vLab Portal engine: settings, credentials, connections.
# Dot-source this file. Settings come from ..\config.json; credentials from ..\data\*.cred.xml
# (Export-Clixml: encrypted for the Windows account that runs the portal; on Linux PowerShell can't
# encrypt them, so install.sh keeps the files readable by the portal's account only).
$ErrorActionPreference = 'Stop'
$WarningPreference = 'SilentlyContinue'
$ProgressPreference = 'SilentlyContinue'

$PortalRoot = Split-Path $PSScriptRoot -Parent
$Cfg = Get-Content (Join-Path $PortalRoot 'config.json') -Raw | ConvertFrom-Json
$LabNamePattern = '^lab_[A-Za-z0-9][A-Za-z0-9_.-]{0,60}$'

function Assert-LabName([string]$name) {
    if ($name -notmatch $LabNamePattern) { throw "Invalid lab name '$name'." }
}

function Say([string]$text) { Write-Output $text }   # job log line

function Connect-Lab {
    Import-Module VMware.VimAutomation.Core -WarningAction SilentlyContinue
    Import-Module NetApp.ONTAP -WarningAction SilentlyContinue
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
    $null = Set-PowerCLIConfiguration -Scope Session -InvalidCertificateAction Ignore -ParticipateInCEIP $false `
        -DisplayDeprecationWarnings $false -Confirm:$false
    $vc = Import-Clixml (Join-Path $PortalRoot 'data\vcenter.cred.xml')
    $null = Connect-VIServer -Server (Get-VIServerName) -Credential $vc
    if (Test-Ontap) {
        $nc = Import-Clixml (Join-Path $PortalRoot 'data\ontap.cred.xml')
        $null = Connect-NcController $Cfg.ontap.cluster -Vserver $Cfg.ontap.svm -Credential $nc
    }
}

# Without ONTAP (ontap.cluster empty) there is nothing to clone: the portal lists, starts, stops and
# deletes built labs, whose VMs are on a local datastore (vcenter.vmDatastore, LabBuilder's lab_vm_datastore).
function Test-Ontap { [bool]"$($Cfg.ontap.cluster)" }

# A standalone ESXi host (vcenter.esxiHost) has no vCenter: no cluster, DRS, vApps or distributed switches,
# but it has resource pools. The same test as LabBuilder's post.yml: there is no vCenter address, or the
# vCenter address is the ESXi host's.
function Test-Standalone { -not "$($Cfg.vcenter.server)" -or "$($Cfg.vcenter.server)" -eq "$($Cfg.vcenter.esxiHost)" }
function Get-VIServerName { if (Test-Standalone) { $Cfg.vcenter.esxiHost } else { $Cfg.vcenter.server } }

function Get-LabCluster { Get-Cluster -Name $Cfg.vcenter.cluster }
function Get-LabHosts { if (Test-Standalone) { Get-VMHost } else { Get-LabCluster | Get-VMHost } }
function Get-LabDatacenter { if (Test-Standalone) { Get-Datacenter } else { Get-LabCluster | Get-Datacenter } }

# A lab's VMs are grouped in a container named after the lab: a vApp on vCenter, a resource pool on a
# standalone host (LabBuilder's post does the same).
function Get-LabContainerKind { if (Test-Standalone) { 'resource pool' } else { 'vApp' } }
function Get-LabContainer([string]$name) {
    if (Test-Standalone) { Get-ResourcePool -Name $name -ErrorAction SilentlyContinue } else { Get-VApp -Name $name -ErrorAction SilentlyContinue }
}
function Get-LabContainers { if (Test-Standalone) { Get-ResourcePool | Where-Object { $_.Name -ne 'Resources' } } else { Get-VApp } }
function New-LabContainer([string]$name) {
    if (Test-Standalone) { New-ResourcePool -Location (Get-ResourcePool -Name Resources) -Name $name }
    else { New-VApp -Name $name -Location (Get-LabCluster) }
}
# Removes the container from the inventory; the VMs' files stay. Removing a resource pool would move its
# VMs up to the host's own pool, so they are unregistered first, as removing a vApp does.
function Remove-LabContainer($container) {
    if (Test-Standalone) {
        foreach ($vm in @($container | Get-VM)) { Remove-VM -VM $vm -Confirm:$false }
        Remove-ResourcePool -ResourcePool $container -Confirm:$false
    } else { Remove-VApp -VApp $container -Confirm:$false }
}
function Rename-LabContainer($container, [string]$name) {
    if (Test-Standalone) { Set-ResourcePool -ResourcePool $container -Name $name } else { Set-VApp -VApp $container -Name $name }
}
# Moves $vm into $container. A standalone host can't relocate a VM, but it can move it between its pools.
function Move-IntoLabContainer($container, $vm) {
    if (Test-Standalone) { $container.ExtensionData.MoveIntoResourcePool(@($vm.ExtensionData.MoRef)); return }
    $move = New-Object VMware.Vim.VirtualMachineRelocateSpec
    $move.Pool = $container.ExtensionData.MoRef
    $vm.ExtensionData.RelocateVM($move, [VMware.Vim.VirtualMachineMovePriority]::defaultPriority)
}
function Get-JunctionRoot {
    if ($Cfg.ontap.junctionRoot) { return $Cfg.ontap.junctionRoot.TrimEnd('/') }
    return '/' + $Cfg.ontap.datastore
}

# The cluster host with the most free memory (where new copies are registered).
function Get-TargetHost {
    Get-LabHosts | Where-Object { $_.ConnectionState -eq 'Connected' } |
        Sort-Object { $_.MemoryTotalGB - $_.MemoryUsageGB } | Select-Object -Last 1
}

# Standard port groups named like $prefix* on EVERY host vCenter knows (not only the cluster),
# so leftovers on hosts outside the cluster are found too.
function Get-PortGroupsLike([string]$prefix) {
    foreach ($h in Get-VMHost) {
        $h | Get-VirtualPortGroup -Standard -ErrorAction SilentlyContinue | Where-Object { $_.Name -like "$prefix*" } |
            ForEach-Object { [pscustomobject]@{ Host = $h; PortGroup = $_ } }
    }
}

# vcenter.vswitchType (LabBuilder's vswitch_type): 'standard' puts a copy's port groups on the standard
# vSwitch vcenter.vswitch of every host; 'distributed' makes distributed port groups on the distributed switch
# vcenter.vswitch instead.
function Test-Distributed { -not (Test-Standalone) -and "$($Cfg.vcenter.vswitchType)" -eq 'distributed' }

# Distributed port groups and switches are shared by every host, so they carry a mark naming the lab they
# were made for ("vLab Portal <lab>", or LabBuilder's "LabBuilder <lab>"). Only marked ones are changed or removed.
function Get-VDMark([string]$lab) { "vLab Portal $lab" }
function Test-VDMarked([string]$mark, [string]$lab) { $mark -ceq "vLab Portal $lab" -or $mark -ceq "LabBuilder $lab" }

# Lab $name's distributed networks: its own switches (marked; LabBuilder makes one for labs with their own
# VLANs), and its marked port groups named $name or ${name}_* on other switches.
function Get-LabVDNetworks([string]$name) {
    if (Test-Standalone) { return [pscustomobject]@{ Portgroups = @(); Switches = @() } }   # no distributed switches
    $switches = @(Get-VDSwitch -ErrorAction SilentlyContinue | Where-Object { Test-VDMarked $_.ExtensionData.Config.Contact.Name $name })
    $pgs = @(Get-VDPortgroup -ErrorAction SilentlyContinue | Where-Object {
        ($_.Name -eq $name -or $_.Name -like "${name}_*") -and (Test-VDMarked $_.Notes $name) -and $switches.Id -notcontains $_.VDSwitch.Id })
    [pscustomobject]@{ Portgroups = $pgs; Switches = $switches }
}

# Removes what Get-LabVDNetworks found. vCenter refuses while a VM is still connected.
function Remove-LabVDNetworks($nets) {
    foreach ($pg in $nets.Portgroups) { Remove-VDPortGroup -VDPortGroup $pg -Confirm:$false; Say ":: removed distributed port group $($pg.Name)" }
    foreach ($vds in $nets.Switches) { Remove-VDSwitch -VDSwitch $vds -Confirm:$false; Say ":: removed distributed switch $($vds.Name)" }
}

# A distributed port group set up like LabBuilder's: static binding, VLAN $vlan (4095: trunk of all VLANs),
# MAC changes and forged transmits allowed and MAC learning on (nested hosts and simulators need them).
function New-LabVDPortgroup($vds, [string]$name, [int]$vlan, [string]$lab) {
    $port = New-Object VMware.Vim.VMwareDVSPortSetting
    if ($vlan -eq 4095) {
        $range = New-Object VMware.Vim.NumericRange; $range.Start = 0; $range.End = 4094
        $port.Vlan = New-Object VMware.Vim.VmwareDistributedVirtualSwitchTrunkVlanSpec; $port.Vlan.VlanId = @($range)
    } else {
        $port.Vlan = New-Object VMware.Vim.VmwareDistributedVirtualSwitchVlanIdSpec; $port.Vlan.VlanId = $vlan
    }
    $learn = New-Object VMware.Vim.DVSMacLearningPolicy
    $learn.Enabled = $true; $learn.AllowUnicastFlooding = $true; $learn.Limit = 4096; $learn.LimitPolicy = 'DROP'
    $port.MacManagementPolicy = New-Object VMware.Vim.DVSMacManagementPolicy
    $port.MacManagementPolicy.AllowPromiscuous = $false; $port.MacManagementPolicy.MacChanges = $true
    $port.MacManagementPolicy.ForgedTransmits = $true; $port.MacManagementPolicy.MacLearningPolicy = $learn
    $spec = New-Object VMware.Vim.DVPortgroupConfigSpec
    $spec.Name = $name; $spec.Type = 'earlyBinding'; $spec.NumPorts = 8; $spec.AutoExpand = $true
    $spec.Description = Get-VDMark $lab; $spec.DefaultPortConfig = $port
    $vds.ExtensionData.AddDVPortgroup(@($spec))
}

# The VLAN of a distributed port group: its ID, or 4095 for a trunk.
function Get-VDVlan($pg) {
    $id = $pg.ExtensionData.Config.DefaultPortConfig.Vlan.VlanId
    if ($id -is [int]) { return $id } else { return 4095 }
}

# All VLAN IDs in use on any host's standard vSwitches or any distributed switch (avoid reusing one anywhere).
function Get-UsedVlans {
    $used = @{}
    foreach ($h in Get-VMHost) {
        $h | Get-VirtualPortGroup -Standard -ErrorAction SilentlyContinue | ForEach-Object { $used[[int]$_.VLanId] = $true }
    }
    foreach ($pg in @(if (-not (Test-Standalone)) { Get-VDPortgroup -ErrorAction SilentlyContinue })) {
        $id = $pg.ExtensionData.Config.DefaultPortConfig.Vlan.VlanId
        if ($id -is [int]) { $used[$id] = $true }   # a trunk has ranges instead
    }
    return $used
}

# Connects a network adapter to the network named $name: the distributed port group of that name if there
# is one, else the standard port group.
function Set-LabNic($nic, [string]$name) {
    $dv = @(if (-not (Test-Standalone)) { Get-VDPortgroup -Name $name -ErrorAction SilentlyContinue })
    if ($dv.Count) { $null = $nic | Set-NetworkAdapter -Portgroup $dv[0] -Confirm:$false }
    else { $null = $nic | Set-NetworkAdapter -NetworkName $name -Confirm:$false }
}

# Re-registers every VM found in the lab's folder on the datastore into the lab's vApp or resource pool.
function Register-LabVMs([string]$labName, $vapp, $vmHost) {
    $ds = Get-Datastore -Name $Cfg.ontap.datastore | ForEach-Object { Get-View $_.Id }
    $spec = New-Object VMware.Vim.HostDatastoreBrowserSearchSpec
    $spec.MatchPattern = '*.vmx'
    $browser = Get-View $ds.Browser
    $results = $browser.SearchDatastoreSubFolders("[$($ds.Summary.Name)] $labName", $spec) |
        Where-Object { $_.FolderPath -notmatch '\.snapshot' }
    foreach ($folder in $results) {
        foreach ($file in $folder.File) {
            $vmx = $folder.FolderPath.TrimEnd('/') + '/' + $file.Path
            $vm = New-VM -VMFilePath $vmx -VMHost $vmHost -ResourcePool $vapp
            # New-VM can leave the VM in the cluster's root pool; move it into the vApp explicitly
            Move-IntoLabContainer $vapp $vm
            Say ":: registered $($vm.Name)"
        }
    }
}

# Every VM belonging to a lab: members of its vApp (or resource pool) plus any VM whose files live in the lab's
# folder on the datastore (catches VMs that ended up outside the vApp).
function Get-LabVMs([string]$labName) {
    $byId = @{}
    foreach ($vm in @(Get-LabContainer $labName | Get-VM)) { $byId[$vm.Id] = $vm }
    $prefix = "[$($Cfg.ontap.datastore)] $labName/"
    # StartsWith, not -like: '[datastore]' would be read as a wildcard character set
    foreach ($vm in @(Get-VM | Where-Object { "$($_.ExtensionData.Config.Files.VmPathName)".StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase) })) { $byId[$vm.Id] = $vm }
    return @($byId.Values)
}

# The gateway among a lab's VMs: the one named gateway or <lab>_gateway, as LabBuilder names it. Only without
# one, any VM with gateway in its name: the lab's own name can have that word too, and then every VM has it.
function Select-Gateway($vms) {
    $named = @($vms | Where-Object { $_.Name -match '(^|_)gateway$' })
    if ($named.Count) { return $named }
    return @($vms | Where-Object { $_.Name -like '*gateway*' })
}

# Makes a lab copy's VMs use the copy's own names, networks, serial pipes and uuid policy.
# Idempotent: run after provisioning and again after every restore (a restored .vmx
# may point at the template's networks again).
function Repair-LabCopy([string]$copy, [string]$template) {
    $vapp = Get-LabContainer $copy
    $vms = @(Get-LabVMs $copy)
    $gateways = @(Select-Gateway $vms)
    foreach ($vm in $vms) {
        if ($vm.ExtensionData.ResourcePool.Value -ne $vapp.ExtensionData.MoRef.Value) {
            Move-IntoLabContainer $vapp $vm
            Say ":: moved $($vm.Name) into $(Get-LabContainerKind) $copy"
        }
        # the copy's VMs are named after it, like a built lab's: lab_gateway becomes lab_1001_gateway
        if ($vm.Name -notlike "$copy*" -and $vm.Name -like "$template*") {
            $old = $vm.Name
            $vm = Set-VM -VM $vm -Name ($copy + $old.Substring($template.Length)) -Confirm:$false
            Say ":: renamed $old -> $($vm.Name)"
        }
        $isGateway = $gateways.Id -contains $vm.Id
        $wanDone = $false
        foreach ($nic in @($vm | Get-NetworkAdapter)) {
            $net = $nic.NetworkName
            if ($net -like "$copy*") { continue }                                       # already the copy's network
            if ($net -like "$template*") {
                $target = $copy + $net.Substring($template.Length)
                if ($nic.NetworkName -ne $target) {
                    Set-LabNic $nic $target
                    Say ":: $($vm.Name): $net -> $target"
                }
            } elseif ($isGateway -and -not $wanDone) {
                if ($net -ne $Cfg.vcenter.wanPortgroup) {
                    Set-LabNic $nic $Cfg.vcenter.wanPortgroup
                    Say ":: $($vm.Name): WAN $net -> $($Cfg.vcenter.wanPortgroup)"
                }
                $wanDone = $true
            }
        }
        # serial ports wired as named pipes (e.g. ONTAP simulators) must not collide with the template
        foreach ($dev in @($vm.ExtensionData.Config.Hardware.Device | Where-Object { $_ -is [VMware.Vim.VirtualSerialPort] })) {
            $pipe = $dev.Backing.PipeName
            if ($pipe -and $pipe -like "*$template*" -and $pipe -notlike "*$copy*") {
                $newPipe = $pipe.Replace($template, $copy)
                $change = New-Object VMware.Vim.VirtualDeviceConfigSpec
                $change.Operation = 'edit'; $change.Device = $dev; $change.Device.Backing.PipeName = $newPipe
                $cfgSpec = New-Object VMware.Vim.VirtualMachineConfigSpec; $cfgSpec.DeviceChange = $change
                $vm.ExtensionData.ReconfigVM($cfgSpec)
                Say ":: $($vm.Name): serial pipe $pipe -> $newPipe"
            }
        }
        $null = $vm | New-AdvancedSetting -Name uuid.action -Value keep -Confirm:$false -Force -WarningAction SilentlyContinue
    }
    # keep a copy's VMs on one host (internal lab networks can be host-local port groups or a switch without uplinks)
    if (Test-Standalone) { return }   # one host, no DRS
    $cluster = Get-LabCluster
    Get-DrsRule -Cluster $cluster -Name $copy -ErrorAction SilentlyContinue | Remove-DrsRule -Confirm:$false
    if ($vms.Count -gt 1) { $null = New-DrsRule -Cluster $cluster -Name $copy -KeepTogether $true -VM (Get-LabVMs $copy) }
}

# Everything a LabBuilder build made for lab $name, found but not changed. Throws when something does not
# look like it belongs to this lab alone, so a lab is either deleted whole or not touched.
# Built labs are named lab_b<n>_...; catalog templates and lab copies never get past the first check.
function Get-BuiltLab([string]$name) {
    if ($name -cnotmatch '^lab_b\d+_[A-Za-z0-9_.-]+$') { throw "$name was not built from a blueprint; refusing." }
    $mine = { param($n) $n -eq $name -or (& $own $n) }          # a network can also have just the lab's name
    $own = { param($n) "$n".StartsWith("${name}_", [StringComparison]::OrdinalIgnoreCase) }
    $svm = $Cfg.ontap.svm
    $vols = @(if (Test-Ontap) { Get-NcVol -Vserver $svm })
    if ((Test-Ontap) -and -not $vols.Count) { throw "ONTAP lists no volumes on $svm; refusing." }
    $volume = $vols | Where-Object { $_.Name -eq $name }
    if ($volume.VolumeCloneAttributes.VolumeCloneParentAttributes.Name) { throw "$name is a lab copy, not a built lab; refusing." }
    $copies = @($vols | Where-Object { $_.VolumeCloneAttributes.VolumeCloneParentAttributes.Name -eq $name })
    if ($copies.Count) { throw "$name has copies ($($copies.Name -join ', ')); refusing." }

    $datastore = Get-Datastore | Where-Object { $_.Name -eq $name }
    if ($datastore -and $volume.JunctionPath -and "$($datastore.RemotePath)".TrimEnd('/') -ne $volume.JunctionPath) {
        throw "Datastore $name is $($datastore.RemotePath), not this lab's volume; refusing."
    }
    # the lab's VMs: in its vApp (or resource pool), on its datastore, or named after it
    $vapp = Get-LabContainers | Where-Object { $_.Name -eq $name }
    $inApp = @(if ($vapp) { $vapp | Get-VM | ForEach-Object Id })
    $all = @(Get-VM)
    $path = { param($vm) "$($vm.ExtensionData.Config.Files.VmPathName)" }
    # without ONTAP, LabBuilder puts each VM in a folder named after it on the local datastore
    $local = if (-not (Test-Ontap) -and $Cfg.vcenter.vmDatastore) { "[$($Cfg.vcenter.vmDatastore)] ${name}_" }
    $onLab = { param($p) $p.StartsWith("[$name] ", [StringComparison]::OrdinalIgnoreCase) -or
        $p.StartsWith("[$($Cfg.ontap.datastore)] $name/", [StringComparison]::OrdinalIgnoreCase) -or
        ($local -and $p.StartsWith($local, [StringComparison]::OrdinalIgnoreCase)) }
    $vms = @($all | Where-Object { $inApp -contains $_.Id -or (& $onLab (& $path $_)) -or (& $own $_.Name) })
    foreach ($vm in $vms) {
        if (-not (& $own $vm.Name)) { throw "VM $($vm.Name) is in this lab but is not named after it; move it out first." }
        if (-not (& $onLab (& $path $vm))) { throw "VM $($vm.Name) is stored outside the lab ($(& $path $vm)); refusing." }
    }
    $networks = @(Get-PortGroupsLike $name | Where-Object { & $mine $_.PortGroup.Name })
    $vdNetworks = Get-LabVDNetworks $name
    $others = @($all | Where-Object { $vms.Id -notcontains $_.Id })
    $attached = @($others | Get-NetworkAdapter | Where-Object { & $mine $_.NetworkName })
    if ($attached.Count) { throw "Other VMs use this lab's networks ($(@($attached.Parent.Name | Sort-Object -Unique) -join ', ')); disconnect them first." }

    # ISOs made for this lab alone, in the top folder of the other datastores its hosts see
    $isos = @()
    foreach ($ds in @(Get-LabHosts | Get-Datastore | Where-Object { $_.Name -ne $name -and $_.State -eq 'Available' } | Sort-Object Id -Unique)) {
        $spec = New-Object VMware.Vim.HostDatastoreBrowserSearchSpec
        $spec.MatchPattern = "${name}_*.iso"
        $found = (Get-View $ds.ExtensionData.Browser).SearchDatastore("[$($ds.Name)]", $spec)
        $isos += @($found.File | Where-Object { & $own $_.Path } | ForEach-Object { "[$($ds.Name)] $($_.Path)" })
    }
    $cluster = if (-not (Test-Standalone)) { Get-LabCluster }
    [pscustomobject]@{
        VMs = $vms; VApp = $vapp; Networks = $networks; VDNetworks = $vdNetworks; ISOs = $isos; Datastore = $datastore; Volume = $volume
        Rules = @(if ($cluster) { Get-DrsVMHostRule -Cluster $cluster | Where-Object { $_.Name -eq "${name}_drs" } })
        Groups = @(if ($cluster) { Get-DrsClusterGroup -Cluster $cluster | Where-Object { $_.Name -in "${name}_vms", "${name}_host" } })
    }
}

function Stop-LabVMs([string]$name, [switch]$Hard) {
    $vms = @(Get-LabVMs $name | Where-Object { $_.PowerState -ne 'PoweredOff' })
    if (-not $vms.Count) { Say 'All VMs are already off.'; return }
    if ($Hard) {
        foreach ($vm in $vms) { $null = Stop-VM -VM $vm -Confirm:$false; Say ":: powered off $($vm.Name)" }
        return
    }
    foreach ($vm in $vms) {
        try { $null = Stop-VMGuest -VM $vm -Confirm:$false; Say ":: shutdown requested: $($vm.Name)" }
        catch { Say ":: $($vm.Name): no VMware Tools, powering off"; $null = Stop-VM -VM $vm -Confirm:$false }
    }
}
