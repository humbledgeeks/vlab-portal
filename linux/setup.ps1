<#
    Helper for install.sh, run inside the portal container (the host needs no PowerShell or Node).
    Values arrive on stdin, one per line, so no password is ever a command-line argument.

      -Action config   stdin: answers as key=value lines      -> writes /portal/config.json, prints what it holds
      -Action cred     stdin: name, user, password            -> writes /portal/data/<name>.cred.xml
      -Action credok   stdin: name                            -> 'ok' if that saved login can be read here
      -Action test                                            -> tries vCenter and ONTAP with the saved logins
      -Action labbuilder      stdin: a LabBuilder main vars file (and its secrets file, if any)
                                                              -> prints the portal settings it holds, as key=value lines
      -Action labbuildercred  stdin: the same                 -> saves the vCenter and ONTAP logins it holds
#>
param([Parameter(Mandatory)][ValidateSet('config', 'cred', 'credok', 'test', 'labbuilder', 'labbuildercred')][string]$Action)
$ErrorActionPreference = 'Stop'; $WarningPreference = 'SilentlyContinue'; $ProgressPreference = 'SilentlyContinue'
$CfgPath = '/portal/config.json'; $DataDir = '/portal/data'

function Save-Login([string]$name, [string]$user, [string]$pw) {
    $file = Join-Path $DataDir "$name.cred.xml"
    [pscredential]::new($user, (ConvertTo-SecureString $pw -AsPlainText -Force)) | Export-Clixml $file
    chmod 600 $file
}

# LabBuilder's vars files are flat "key: value" YAML. This reads the top-level scalars only (a later
# line wins, so the secrets file overrides the main one) and skips values that are Jinja expressions.
function Read-LabBuilderVars {
    $v = @{}; $seen = @{}
    while ($null -ne ($line = [Console]::In.ReadLine())) {
        if ($line -notmatch '^([A-Za-z_][A-Za-z0-9_]*):\s*(.*)$') { continue }
        $key = $Matches[1]; $val = $Matches[2].Trim(); $seen[$key] = $true
        if ($val -match '^"((?:[^"\\]|\\.)*)"') { $val = $Matches[1] -replace '\\(.)', '$1' }
        elseif ($val -match "^'((?:[^']|'')*)'") { $val = $Matches[1] -replace "''", "'" }
        else { $val = ($val -replace '\s+#.*$', '').Trim() }
        if ($val -and $val -notmatch '\{\{') { $v[$key] = $val }
    }
    # Without a vCenter (no vcenter_address, or it is the ESXi host's: LabBuilder's own test) the portal
    # connects to the ESXi host, with the ESXi login
    if (-not $v['esxi_hostname']) { $v['esxi_hostname'] = $v['esxi_address'] }
    if (-not $v['vcenter_address'] -or $v['vcenter_address'] -eq $v['esxi_hostname']) {
        $v['vcenter_username'] = $v['esxi_username']; $v['vcenter_password'] = $v['esxi_password']
    }
    # LabBuilder itself uses 'admin' when ontap_username is not defined (playbooks/prep.yml)
    if (-not $seen['ontap_username']) { $v['ontap_username'] = 'admin' }
    $v
}

switch ($Action) {
    'config' {
        $s = @{}
        while ($null -ne ($line = [Console]::In.ReadLine())) { $i = $line.IndexOf('='); if ($i -gt 0) { $s[$line.Substring(0, $i)] = $line.Substring($i + 1) } }
        $old = if ((Test-Path $CfgPath) -and (Get-Item $CfgPath).Length) { Get-Content $CfgPath -Raw | ConvertFrom-Json } else { $null }
        if ($old -and $old.vcenter -and ($old.vcenter.server -or $old.vcenter.esxiHost)) { $cfg = $old }   # reinstall, or a config.json copied from Windows
        else {
            if (-not $s.Count) { 'port='; return }   # nothing configured yet and no answers: install.sh asks, then calls again
            # a standalone ESXi host (esxiHost) needs no vCenter or cluster: the same test as LabBuilder's post.yml
            $standalone = -not $s.vcenter -or $s.vcenter -eq $s.esxiHost
            # without ONTAP (no ontapCluster) cloning is off and built labs live on vmDatastore
            $need = @(if ($standalone) { 'esxiHost' } else { 'vcenter', 'cluster' }) + @(if ($s.ontapCluster) { 'svm', 'datastore' } else { 'vmDatastore' })
            foreach ($k in $need) { if (-not $s.$k) { throw "Setting '$k' is empty." } }
            $cfg = [pscustomobject][ordered]@{
                port = [int]$s.port; inventoryIntervalSec = 60; maxConcurrentJobs = 2; secureCookies = $false
                site    = [pscustomobject][ordered]@{ name = $(if ($s.siteName) { $s.siteName } else { 'vLab Portal' }) }
                vcenter = [pscustomobject][ordered]@{ server = "$($s.vcenter)"; esxiHost = "$($s.esxiHost)"; cluster = "$($s.cluster)"; vswitch = $s.vswitch
                                                       vswitchType = $(if ($s.vswitchType -eq 'distributed') { 'distributed' } else { 'standard' })
                                                       wanPortgroup = $s.wanPortgroup; vlanBase = [int]$s.vlanBase; vmDatastore = "$($s.vmDatastore)" }
                ontap   = [pscustomobject][ordered]@{ cluster = "$($s.ontapCluster)"; svm = "$($s.svm)"; datastore = "$($s.datastore)"; junctionRoot = '' }
                labs    = [pscustomobject][ordered]@{ firstId = [int]$s.firstId; autostart = ("$($s.autostart)" -eq 'true'); maxSnapshotsPerLab = 5 }
                rdp     = [pscustomobject][ordered]@{ domain = $s.rdpDomain; user = $s.rdpUser; password = $s.rdpPassword }
                guacamole = [pscustomobject][ordered]@{ url = ''; jsonSecretKey = '' }
            }
        }
        if (-not $cfg.guacamole) { $cfg | Add-Member guacamole ([pscustomobject][ordered]@{ url = ''; jsonSecretKey = '' }) }
        if ($s.guacamoleUrl) { $cfg.guacamole.url = $s.guacamoleUrl }
        if ($s.guacamoleKey) { $cfg.guacamole.jsonSecretKey = $s.guacamoleKey }
        if ($cfg.guacamole.jsonSecretKey -and $cfg.guacamole.jsonSecretKey -notmatch '^[0-9a-fA-F]{32}$') {
            throw 'The Guacamole key must be exactly 32 hex characters (printed by guacamole/install-guacamole.sh).'
        }
        if ($cfg.PSObject.Properties['legacyCmdbDir']) { $cfg.PSObject.Properties.Remove('legacyCmdbDir') }   # a Windows path means nothing here
        $cfg | ConvertTo-Json -Depth 5 | Set-Content $CfgPath -Encoding ascii
        "port=$([int]$cfg.port)"
        $standalone = -not $cfg.vcenter.server -or $cfg.vcenter.server -eq $cfg.vcenter.esxiHost
        "vcenter=$(if ($standalone) { $cfg.vcenter.esxiHost } else { $cfg.vcenter.server })"   # the server the portal connects to
        if ($standalone) { 'standalone=yes' }
        "ontap=$($cfg.ontap.cluster)"
        "guacamole=$($cfg.guacamole.url)"
    }
    'cred' {
        $name = [Console]::In.ReadLine(); $user = [Console]::In.ReadLine(); $pw = [Console]::In.ReadLine()
        if ($name -notin 'vcenter', 'ontap') { throw "Unknown credential '$name'." }
        if (-not $user -or -not $pw) { throw "No credentials entered for $name." }
        Save-Login $name $user $pw
        "saved"
    }
    'credok' {
        $name = [Console]::In.ReadLine()
        # a file copied from Windows was encrypted for that Windows account and can't be read here
        try { if ((Import-Clixml (Join-Path $DataDir "$name.cred.xml")).GetNetworkCredential().Password) { 'ok' } else { 'unreadable' } } catch { 'unreadable' }
    }
    'test' {
        $cfg = Get-Content $CfgPath -Raw | ConvertFrom-Json
        $ok = $true
        try {
            Import-Module VMware.VimAutomation.Core
            $null = Set-PowerCLIConfiguration -Scope Session -InvalidCertificateAction Ignore -ParticipateInCEIP $false -DisplayDeprecationWarnings $false -Confirm:$false
            if (-not $cfg.vcenter.server -or $cfg.vcenter.server -eq $cfg.vcenter.esxiHost) {
                $null = Connect-VIServer -Server $cfg.vcenter.esxiHost -Credential (Import-Clixml (Join-Path $DataDir 'vcenter.cred.xml'))
                "    ESXi host OK: $(@(Get-VMHost).Name), no vCenter (labs go in resource pools)"
            } else {
                $null = Connect-VIServer -Server $cfg.vcenter.server -Credential (Import-Clixml (Join-Path $DataDir 'vcenter.cred.xml'))
                $cl = Get-Cluster -Name $cfg.vcenter.cluster
                "    vCenter OK: cluster $($cl.Name), $(@($cl | Get-VMHost).Count) host(s)"
            }
        } catch { $ok = $false; "    ! vCenter test failed: $($_.Exception.Message)" }
        if (-not $cfg.ontap.cluster) { "    No ONTAP: cloning is off; built labs on datastore $($cfg.vcenter.vmDatastore)" }
        else { try {
            Import-Module NetApp.ONTAP
            $null = Connect-NcController $cfg.ontap.cluster -Vserver $cfg.ontap.svm -Credential (Import-Clixml (Join-Path $DataDir 'ontap.cred.xml'))
            "    ONTAP OK: $(@(Get-NcVol -Name 'lab_*' -Vserver $cfg.ontap.svm).Count) lab volume(s) on SVM $($cfg.ontap.svm)"
        } catch { $ok = $false; "    ! ONTAP test failed: $($_.Exception.Message)" } }
        if (-not $ok) { exit 1 }
    }
    'labbuilder' {
        $v = Read-LabBuilderVars
        # portal setting = LabBuilder variable
        $map = [ordered]@{ vcenter = 'vcenter_address'; esxiHost = 'esxi_hostname'; cluster = 'vcenter_cluster'; vswitch = 'esxi_vswitch'; vswitchType = 'vswitch_type'; wanPortgroup = 'vm_network'
                           vlanBase = 'vlan_start'; ontapCluster = 'ontap_address'; svm = 'ontap_svm_name'; datastore = 'ontap_vol_labs'
                           vmDatastore = 'lab_vm_datastore' }
        if ($v['ontap_address']) { $map.Remove('vmDatastore') }   # with ONTAP each lab has its own datastore
        foreach ($k in $map.Keys) { if ($v[$map[$k]]) { "$k=$($v[$map[$k]])" } }
        "logins=$((@('vcenter', 'ontap') | Where-Object { $v["${_}_username"] -and $v["${_}_password"] }) -join ',')"
    }
    'labbuildercred' {
        $v = Read-LabBuilderVars
        foreach ($name in 'vcenter', 'ontap') {
            if ($v["${name}_username"] -and $v["${name}_password"]) { Save-Login $name $v["${name}_username"] $v["${name}_password"]; "saved=$name" }
        }
    }
}
