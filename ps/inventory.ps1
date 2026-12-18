# Emits one JSON document: templates (catalog), lab copies with their snapshots, and capacity.
# Read-only. Uses the portal's own settings (config.json) and credentials (data\*.cred.xml).
. (Join-Path $PSScriptRoot 'common.ps1')
Connect-Lab
$svm = $Cfg.ontap.svm

$vols = @(if (Test-Ontap) { Get-NcVol -Name 'lab_*' -Vserver $svm })
$vapps = @{}; $usedGB = @{}
foreach ($a in @(Get-LabContainers | Where-Object { $_.Name -like 'lab_*' })) {
    $vms = @($a | Get-VM)
    $gw = $vms | Where-Object { $_.Name -like '*gateway*' } | Select-Object -First 1
    $ip = $null
    if ($gw -and $gw.Guest.IPAddress) { $ip = @($gw.Guest.IPAddress | Where-Object { $_ -match '^\d+\.\d+\.\d+\.\d+$' })[0] }
    $list = @($vms | Sort-Object Name | ForEach-Object {
        @{ name = $_.Name; power = "$($_.PowerState)"; os = "$($_.Guest.OSFullName)"; cpu = $_.NumCpu; memGB = [math]::Round($_.MemoryGB, 1)
           ip = @($_.Guest.IPAddress | Where-Object { $_ -match '^\d+\.\d+\.\d+\.\d+$' }) -join ', ' }
    })
    # a resource pool (standalone host) has no status of its own: Started while any of its VMs is on
    $status = if (-not (Test-Standalone)) { "$($a.Status)" }
              elseif (@($vms | Where-Object PowerState -eq 'PoweredOn').Count) { 'Started' } else { 'Stopped' }
    $vapps[$a.Name] = @{ status = $status; gatewayIp = $ip; vmCount = $vms.Count; vms = $list }
    $usedGB[$a.Name] = [math]::Round(($vms | Measure-Object UsedSpaceGB -Sum).Sum, 1)
}

$templates = @(); $instances = @()
foreach ($v in $vols) {
    $parent = $v.VolumeCloneAttributes.VolumeCloneParentAttributes
    $item = @{ name = $v.Name; sizeGB = [math]::Round($v.TotalSize / 1GB, 1); usedPct = $v.Used; vapp = $vapps[$v.Name] }
    if ($parent.Name) {
        $item.parent = $parent.Name
        $item.baseSnapshot = $parent.SnapshotName
        # the clone's own snapshots: the inherited base ("original") plus portal snapshots (vlab_*)
        $item.snapshots = @(Get-NcSnapshot -Volume $v.Name -Vserver $svm | Where-Object { $_.Name -like 'vlab_*' -or $_.Name -eq $parent.SnapshotName } |
            ForEach-Object {
                $when = $null
                if ($_.AccessTimeDT) { $when = $_.AccessTimeDT.ToUniversalTime().ToString('o') }
                elseif ($_.AccessTime) {
                    # depending on the NetApp.ONTAP version this is an ISO date string or Unix seconds
                    $t = "$($_.AccessTime)"
                    $when = if ($t -match '^\d+$') { [DateTimeOffset]::FromUnixTimeSeconds([int64]$t).UtcDateTime.ToString('o') }
                            else { ([DateTimeOffset]::Parse($t)).UtcDateTime.ToString('o') }
                }
                @{ name = $_.Name; created = $when; comment = "$($_.Comment)"; sizeMB = [math]::Round([double]$_.Total / 1024) }
            })
        $instances += $item
    } else {
        $item.hasMaster = [bool](Get-NcSnapshot -Volume $v.Name -Vserver $svm -SnapName master -ErrorAction SilentlyContinue)
        $templates += $item
    }
}
# without ONTAP a lab is its vApp (or resource pool); the portal keeps the built ones and lists no catalog
if (-not (Test-Ontap)) {
    $templates = @($vapps.Keys | Sort-Object | ForEach-Object { @{ name = $_; sizeGB = $usedGB[$_]; vapp = $vapps[$_] } })
}

$hosts = @(Get-LabHosts)
$aggrs = foreach ($n in @($vols.Aggregate | Sort-Object -Unique)) { Get-NcAggr $n }
$diskTotalGB = ($aggrs | Measure-Object TotalSize -Sum).Sum / 1GB
$diskFreeGB = ($aggrs | Measure-Object Available -Sum).Sum / 1GB
if (-not (Test-Ontap)) {   # lab storage is the local datastore
    $ds = @(Get-LabHosts | Get-Datastore | Where-Object { -not $Cfg.vcenter.vmDatastore -or $_.Name -eq $Cfg.vcenter.vmDatastore } | Sort-Object Id -Unique)
    $diskTotalGB = ($ds | Measure-Object CapacityGB -Sum).Sum
    $diskFreeGB = ($ds | Measure-Object FreeSpaceGB -Sum).Sum
}
$capacity = @{
    cpuUsedMhz  = ($hosts | Measure-Object CpuUsageMhz -Sum).Sum
    cpuTotalMhz = ($hosts | Measure-Object CpuTotalMhz -Sum).Sum
    memUsedGB   = [math]::Round(($hosts | Measure-Object MemoryUsageGB -Sum).Sum, 1)
    memTotalGB  = [math]::Round(($hosts | Measure-Object MemoryTotalGB -Sum).Sum, 1)
    diskTotalGB = [math]::Round($diskTotalGB)
    diskFreeGB  = [math]::Round($diskFreeGB)
}
[pscustomobject]@{ templates = $templates; instances = $instances; capacity = $capacity } | ConvertTo-Json -Depth 8 -Compress
