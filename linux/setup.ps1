<#
    Helper for install.sh, run inside the portal container (the host needs no PowerShell or Node).
    Values arrive on stdin, one per line, so no password is ever a command-line argument.

      -Action config   stdin: answers as key=value lines      -> writes /portal/config.json, prints what it holds
      -Action cred     stdin: name, user, password            -> writes /portal/data/<name>.cred.xml
      -Action credok   stdin: name                            -> 'ok' if that saved login can be read here
      -Action test                                            -> tries vCenter and ONTAP with the saved logins
#>
param([Parameter(Mandatory)][ValidateSet('config', 'cred', 'credok', 'test')][string]$Action)
$ErrorActionPreference = 'Stop'; $WarningPreference = 'SilentlyContinue'; $ProgressPreference = 'SilentlyContinue'
$CfgPath = '/portal/config.json'; $DataDir = '/portal/data'

switch ($Action) {
    'config' {
        $s = @{}
        while ($null -ne ($line = [Console]::In.ReadLine())) { $i = $line.IndexOf('='); if ($i -gt 0) { $s[$line.Substring(0, $i)] = $line.Substring($i + 1) } }
        $old = if ((Test-Path $CfgPath) -and (Get-Item $CfgPath).Length) { Get-Content $CfgPath -Raw | ConvertFrom-Json } else { $null }
        if ($old -and $old.vcenter -and $old.vcenter.server) { $cfg = $old }   # reinstall, or a config.json copied from Windows
        else {
            if (-not $s.Count) { 'port='; return }   # nothing configured yet and no answers: install.sh asks, then calls again
            foreach ($k in 'vcenter', 'cluster', 'ontapCluster', 'svm', 'datastore') { if (-not $s.$k) { throw "Setting '$k' is empty." } }
            $cfg = [pscustomobject][ordered]@{
                port = [int]$s.port; inventoryIntervalSec = 60; maxConcurrentJobs = 2; secureCookies = $false
                site    = [pscustomobject][ordered]@{ name = $(if ($s.siteName) { $s.siteName } else { 'vLab Portal' }) }
                vcenter = [pscustomobject][ordered]@{ server = $s.vcenter; cluster = $s.cluster; vswitch = $s.vswitch; wanPortgroup = $s.wanPortgroup; vlanBase = [int]$s.vlanBase }
                ontap   = [pscustomobject][ordered]@{ cluster = $s.ontapCluster; svm = $s.svm; datastore = $s.datastore; junctionRoot = '' }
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
        "vcenter=$($cfg.vcenter.server)"
        "ontap=$($cfg.ontap.cluster)"
        "guacamole=$($cfg.guacamole.url)"
    }
    'cred' {
        $name = [Console]::In.ReadLine(); $user = [Console]::In.ReadLine(); $pw = [Console]::In.ReadLine()
        if ($name -notin 'vcenter', 'ontap') { throw "Unknown credential '$name'." }
        if (-not $user -or -not $pw) { throw "No credentials entered for $name." }
        $file = Join-Path $DataDir "$name.cred.xml"
        [pscredential]::new($user, (ConvertTo-SecureString $pw -AsPlainText -Force)) | Export-Clixml $file
        chmod 600 $file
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
            $null = Connect-VIServer -Server $cfg.vcenter.server -Credential (Import-Clixml (Join-Path $DataDir 'vcenter.cred.xml'))
            $cl = Get-Cluster -Name $cfg.vcenter.cluster
            "    vCenter OK: cluster $($cl.Name), $(@($cl | Get-VMHost).Count) host(s)"
        } catch { $ok = $false; "    ! vCenter test failed: $($_.Exception.Message)" }
        try {
            Import-Module NetApp.ONTAP
            $null = Connect-NcController $cfg.ontap.cluster -Vserver $cfg.ontap.svm -Credential (Import-Clixml (Join-Path $DataDir 'ontap.cred.xml'))
            "    ONTAP OK: $(@(Get-NcVol -Name 'lab_*' -Vserver $cfg.ontap.svm).Count) lab volume(s) on SVM $($cfg.ontap.svm)"
        } catch { $ok = $false; "    ! ONTAP test failed: $($_.Exception.Message)" }
        if (-not $ok) { exit 1 }
    }
}
