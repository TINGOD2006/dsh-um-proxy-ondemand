#requires -Version 5.1
<#
Task Scheduler bridge for the DSH UM proxy plugin.

Protocol: one JSON request on stdin, one JSON response on stdout. Nothing is
accepted from command-line arguments, so paths with spaces, quotes, ampersands
or non-ASCII characters never pass through a shell or a command line.

Operations:
  inspect  { operation, tasks:[{name,taskPath}] }
  register { operation, mode:"create"|"update", marker, task:{...} }
  remove   { operation, marker, task:{name,taskPath} }

Security invariants enforced here as well as in lib/schedules.js:
  * register mode "create" never passes -Force and refuses an existing task;
  * register mode "update" only proceeds when the existing RegistrationInfo
    Description starts with the supplied ownership marker, and only then -Force;
  * remove only unregisters a task whose Description has the marker;
  * tasks are registered for the current interactive user at Limited run level
    (InteractiveToken / LeastPrivilege), with no password and no elevation.

This file is intentionally ASCII-only so Windows PowerShell 5.1 decodes it
correctly regardless of the machine's ANSI code page.
#>

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$utf8 = [System.Text.UTF8Encoding]::new($false)
[Console]::InputEncoding = $utf8
[Console]::OutputEncoding = $utf8
$OutputEncoding = $utf8

function New-ProtocolError {
    param(
        [Parameter(Mandatory = $true)][string]$Code,
        [Parameter(Mandatory = $true)][string]$Message,
        $HResult = $null
    )
    $detail = [ordered]@{ code = $Code; message = $Message }
    if ($null -ne $HResult) { $detail.hresult = $HResult }
    return [ordered]@{ ok = $false; error = $detail }
}

function Convert-ExceptionToResponse {
    param($ErrorRecord, [string]$DefaultCode = 'bridge_error')
    $message = ''
    if ($null -ne $ErrorRecord -and $null -ne $ErrorRecord.Exception) {
        $message = [string]$ErrorRecord.Exception.Message
        if ($null -ne $ErrorRecord.Exception.InnerException -and -not [string]::IsNullOrWhiteSpace($ErrorRecord.Exception.InnerException.Message)) {
            $message = $message + ' :: ' + [string]$ErrorRecord.Exception.InnerException.Message
        }
    }
    if ([string]::IsNullOrWhiteSpace($message) -and $null -ne $ErrorRecord -and $null -ne $ErrorRecord.ErrorDetails) {
        $message = [string]$ErrorRecord.ErrorDetails.Message
    }
    if ([string]::IsNullOrWhiteSpace($message)) { $message = 'Task Scheduler operation failed' }
    $category = ''
    if ($null -ne $ErrorRecord -and $null -ne $ErrorRecord.CategoryInfo) {
        $category = [string]$ErrorRecord.CategoryInfo.Category
    }
    $code = $DefaultCode
    if ($category -in @('PermissionDenied', 'SecurityError') -or $message -match '(?i)access (is )?denied|unauthorized') {
        $code = 'access_denied'
    } elseif ($category -eq 'ResourceExists' -or $message -match '(?i)already exists|0x800700B7') {
        $code = 'already_exists'
    }
    $hresult = $null
    try {
        if ($null -ne $ErrorRecord -and $null -ne $ErrorRecord.Exception) {
            $hresult = $ErrorRecord.Exception.HResult
        }
    } catch {
        $hresult = $null
    }
    return New-ProtocolError -Code $code -Message $message -HResult $hresult
}

function Write-ProtocolResponse {
    param($Response)
    $json = $Response | ConvertTo-Json -Depth 10 -Compress
    [Console]::Out.Write($json)
    [Console]::Out.Flush()
}

function Get-TaskOrNull {
    param([string]$Name, [string]$TaskPath)
    try {
        return Get-ScheduledTask -TaskName $Name -TaskPath $TaskPath -ErrorAction Stop
    } catch {
        $category = [string]$_.CategoryInfo.Category
        $fqid = [string]$_.FullyQualifiedErrorId
        if ($fqid -match 'CommandNotFound' -or $_.Exception -is [System.Management.Automation.CommandNotFoundException]) {
            throw
        }
        if ($category -eq 'ObjectNotFound' -or $fqid -match 'CmdletizationQuery_NotFound' -or $fqid -match 'TaskNotFound') {
            return $null
        }
        throw
    }
}

function Get-TaskDescription {
    param($Task, [string]$Name, [string]$TaskPath)
    $description = ''
    try {
        if ($null -ne $Task -and $null -ne $Task.PSObject.Properties['Description'] -and $null -ne $Task.Description) {
            $description = [string]$Task.Description
        }
    } catch {
        $description = ''
    }
    if ([string]::IsNullOrEmpty($description)) {
        try {
            $xmlText = Export-ScheduledTask -TaskName $Name -TaskPath $TaskPath -ErrorAction Stop
            [xml]$document = $xmlText
            if ($null -ne $document.Task.RegistrationInfo -and $null -ne $document.Task.RegistrationInfo.Description) {
                $description = [string]$document.Task.RegistrationInfo.Description
            }
        } catch {
            # An unowned task with an unreadable XML description is still unowned.
        }
    }
    return $description
}

function Test-OwnedDescription {
    param([string]$Description, [string]$Marker)
    if ([string]::IsNullOrWhiteSpace($Description) -or [string]::IsNullOrWhiteSpace($Marker)) { return $false }
    return $Description.Trim().StartsWith($Marker, [System.StringComparison]::Ordinal)
}

function Format-Duration {
    param($Value)
    if ($null -eq $Value) { return $null }
    if ($Value -is [TimeSpan]) {
        try { return [System.Xml.XmlConvert]::ToString($Value) } catch { return [string]$Value }
    }
    $text = [string]$Value
    if ($text -match '^\d+\.\d{2}:\d{2}:\d{2}$' -or $text -match '^\d{1,2}:\d{2}:\d{2}$') {
        try { return [System.Xml.XmlConvert]::ToString([TimeSpan]::Parse($text)) } catch { return $text }
    }
    return $text
}

function Format-TaskDate {
    param($Value)
    if ($null -eq $Value) { return $null }
    try {
        $date = [datetime]$Value
        if ($date.Year -lt 2000) { return $null }
        return $date.ToString('o', [System.Globalization.CultureInfo]::InvariantCulture)
    } catch {
        return $null
    }
}

function Get-TaskSnapshot {
    param([string]$Name, [string]$TaskPath)
    $task = Get-TaskOrNull -Name $Name -TaskPath $TaskPath
    if ($null -eq $task) {
        return [ordered]@{
            name = $Name
            taskPath = $TaskPath
            exists = $false
            description = ''
            state = ''
            enabled = $false
            actions = @()
            triggers = @()
            settings = $null
            principal = $null
            lastRunAt = $null
            nextRunAt = $null
            lastResult = $null
        }
    }

    $description = Get-TaskDescription -Task $task -Name $Name -TaskPath $TaskPath
    $actions = @()
    foreach ($item in @($task.Actions)) {
        if ($null -eq $item) { continue }
        $actions += [ordered]@{
            execute = [string]$item.Execute
            arguments = [string]$item.Arguments
            workingDirectory = [string]$item.WorkingDirectory
        }
    }

    $triggers = @()
    foreach ($trigger in @($task.Triggers)) {
        if ($null -eq $trigger) { continue }
        $triggerType = ''
        try { $triggerType = [string]$trigger.CimClass.CimClassName } catch { $triggerType = '' }
        $triggerEnabled = $true
        try {
            if ($null -ne $trigger.PSObject.Properties['Enabled'] -and $null -ne $trigger.Enabled) {
                $triggerEnabled = [bool]$trigger.Enabled
            }
        } catch {
            $triggerEnabled = $true
        }
        $startBoundary = $null
        try {
            if ($null -ne $trigger.PSObject.Properties['StartBoundary'] -and $null -ne $trigger.StartBoundary) {
                $startBoundary = [string]$trigger.StartBoundary
            }
        } catch {
            $startBoundary = $null
        }
        $repetition = $null
        try {
            if ($null -ne $trigger.PSObject.Properties['Repetition'] -and $null -ne $trigger.Repetition) {
                $repetition = Format-Duration -Value $trigger.Repetition.Interval
            }
        } catch {
            $repetition = $null
        }
        $triggers += [ordered]@{
            type = $triggerType
            enabled = $triggerEnabled
            repetitionInterval = $repetition
            startBoundary = $startBoundary
        }
    }

    $taskSettings = $task.Settings
    $taskPrincipal = $task.Principal
    $stateText = ''
    try { $stateText = [string]$task.State } catch { $stateText = '' }
    $enabled = ($stateText -ine 'Disabled')
    $settingsObject = [ordered]@{}
    if ($null -ne $taskSettings) {
        try {
            if ($null -ne $taskSettings.PSObject.Properties['Enabled'] -and $taskSettings.Enabled -eq $false) {
                $enabled = $false
            }
        } catch {
            # Keep the state-derived value.
        }
        $settingsObject = [ordered]@{
            multipleInstances = [string]$taskSettings.MultipleInstances
            startWhenAvailable = [bool]$taskSettings.StartWhenAvailable
            disallowStartIfOnBatteries = [bool]$taskSettings.DisallowStartIfOnBatteries
            stopIfGoingOnBatteries = [bool]$taskSettings.StopIfGoingOnBatteries
            runOnlyIfIdle = [bool]$taskSettings.RunOnlyIfIdle
            runOnlyIfNetworkAvailable = [bool]$taskSettings.RunOnlyIfNetworkAvailable
            wakeToRun = [bool]$taskSettings.WakeToRun
            hidden = [bool]$taskSettings.Hidden
            enabled = [bool]$taskSettings.Enabled
            executionTimeLimit = Format-Duration -Value $taskSettings.ExecutionTimeLimit
        }
    }

    $principalObject = $null
    if ($null -ne $taskPrincipal) {
        $logonType = [string]$taskPrincipal.LogonType
        if ($logonType -ieq 'Interactive' -or $logonType -ieq 'InteractiveToken') { $logonType = 'InteractiveToken' }
        $runLevel = [string]$taskPrincipal.RunLevel
        if ($runLevel -ieq 'Limited' -or $runLevel -ieq 'LeastPrivilege') { $runLevel = 'LeastPrivilege' }
        $isCurrentUser = $false
        try {
            $identity = [System.Security.Principal.WindowsIdentity]::GetCurrent()
            $taskUser = [string]$taskPrincipal.UserId
            if ($taskUser -ieq [string]$identity.User.Value -or $taskUser -ieq [string]$identity.Name -or
                $taskUser -ieq ([string]$identity.Name).Split('\')[-1] -or $taskUser -ieq [string]$env:USERNAME) {
                $isCurrentUser = $true
            }
        } catch {
            $isCurrentUser = $false
        }
        $principalObject = [ordered]@{
            userId = [string]$taskPrincipal.UserId
            logonType = $logonType
            runLevel = $runLevel
            isCurrentUser = $isCurrentUser
        }
    }

    $lastRunAt = $null
    $nextRunAt = $null
    $lastResult = $null
    try {
        $info = Get-ScheduledTaskInfo -TaskName $Name -TaskPath $TaskPath -ErrorAction Stop
        $lastRunAt = Format-TaskDate -Value $info.LastRunTime
        $nextRunAt = Format-TaskDate -Value $info.NextRunTime
        if ($null -ne $info.LastTaskResult) { $lastResult = [long]$info.LastTaskResult }
    } catch {
        # Last-run information is optional observability; the task definition is still useful.
    }

    return [ordered]@{
        name = $Name
        taskPath = $TaskPath
        exists = $true
        description = $description
        state = $stateText
        enabled = $enabled
        actions = $actions
        triggers = $triggers
        settings = $settingsObject
        principal = $principalObject
        lastRunAt = $lastRunAt
        nextRunAt = $nextRunAt
        lastResult = $lastResult
    }
}

function Invoke-Inspect {
    param($Request)
    if ($null -eq $Request.tasks) {
        return New-ProtocolError -Code 'invalid_request' -Message 'inspect requires tasks'
    }
    $views = @()
    foreach ($item in @($Request.tasks)) {
        if ($null -eq $item) { continue }
        $name = [string]$item.name
        $taskPath = [string]$item.taskPath
        if ([string]::IsNullOrWhiteSpace($name)) {
            return New-ProtocolError -Code 'invalid_request' -Message 'task name must not be empty'
        }
        if ([string]::IsNullOrWhiteSpace($taskPath)) { $taskPath = '\' }
        $views += Get-TaskSnapshot -Name $name -TaskPath $taskPath
    }
    return [ordered]@{ ok = $true; tasks = $views }
}

function Invoke-Register {
    param($Request)
    $marker = [string]$Request.marker
    $task = $Request.task
    $mode = [string]$Request.mode
    if ($null -eq $task -or [string]::IsNullOrWhiteSpace($marker)) {
        return New-ProtocolError -Code 'invalid_request' -Message 'register requires marker and task'
    }
    $name = [string]$task.name
    $taskPath = [string]$task.taskPath
    if ([string]::IsNullOrWhiteSpace($name) -or [string]::IsNullOrWhiteSpace($taskPath)) {
        return New-ProtocolError -Code 'invalid_request' -Message 'task name and taskPath are required'
    }
    if ($mode -ne 'create' -and $mode -ne 'update') {
        return New-ProtocolError -Code 'invalid_request' -Message 'mode must be create or update'
    }
    if ($null -eq $task.action -or [string]::IsNullOrWhiteSpace([string]$task.action.execute)) {
        return New-ProtocolError -Code 'invalid_request' -Message 'task.action.execute is required'
    }

    $existing = Get-TaskOrNull -Name $name -TaskPath $taskPath
    if ($mode -eq 'create') {
        if ($null -ne $existing) {
            return New-ProtocolError -Code 'already_exists' -Message ('Task already exists: ' + $taskPath + $name)
        }
    } else {
        if ($null -eq $existing) {
            return New-ProtocolError -Code 'not_found' -Message ('Task does not exist: ' + $taskPath + $name)
        }
        $description = Get-TaskDescription -Task $existing -Name $name -TaskPath $taskPath
        if (-not (Test-OwnedDescription -Description $description -Marker $marker)) {
            return New-ProtocolError -Code 'not_owned' -Message 'Refusing to update a task without the plugin ownership marker'
        }
    }

    $startText = [string]$task.startBoundary
    $start = [datetime]::ParseExact(
        $startText,
        'yyyy-MM-ddTHH:mm:ss',
        [System.Globalization.CultureInfo]::InvariantCulture
    )
    $intervalMinutes = [int]$task.intervalMinutes
    $limitMinutes = [int]$task.executionTimeLimitMinutes
    $action = New-ScheduledTaskAction -Execute ([string]$task.action.execute) `
        -Argument ([string]$task.action.arguments) `
        -WorkingDirectory ([string]$task.action.workingDirectory)
    # RepetitionDuration is deliberately omitted: Task Scheduler then repeats indefinitely.
    $trigger = New-ScheduledTaskTrigger -Once -At $start -RepetitionInterval (New-TimeSpan -Minutes $intervalMinutes)
    $settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew `
        -StartWhenAvailable `
        -AllowStartIfOnBatteries `
        -DontStopIfGoingOnBatteries `
        -ExecutionTimeLimit (New-TimeSpan -Minutes $limitMinutes)
    $userId = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
    $principal = New-ScheduledTaskPrincipal -UserId $userId -LogonType Interactive -RunLevel Limited

    if ($mode -eq 'create') {
        $null = Register-ScheduledTask -TaskName $name -TaskPath $taskPath `
            -Action $action -Trigger $trigger -Settings $settings -Principal $principal `
            -Description $marker -ErrorAction Stop
    } else {
        # Only reached after the marker check above.
        $null = Register-ScheduledTask -TaskName $name -TaskPath $taskPath `
            -Action $action -Trigger $trigger -Settings $settings -Principal $principal `
            -Description $marker -Force -ErrorAction Stop
    }
    return [ordered]@{ ok = $true; name = $name; taskPath = $taskPath; mode = $mode }
}

function Invoke-Remove {
    param($Request)
    $marker = [string]$Request.marker
    $task = $Request.task
    if ($null -eq $task -or [string]::IsNullOrWhiteSpace($marker)) {
        return New-ProtocolError -Code 'invalid_request' -Message 'remove requires marker and task'
    }
    $name = [string]$task.name
    $taskPath = [string]$task.taskPath
    if ([string]::IsNullOrWhiteSpace($name) -or [string]::IsNullOrWhiteSpace($taskPath)) {
        return New-ProtocolError -Code 'invalid_request' -Message 'task name and taskPath are required'
    }

    $existing = Get-TaskOrNull -Name $name -TaskPath $taskPath
    if ($null -eq $existing) {
        return [ordered]@{ ok = $true; removed = $false; name = $name; taskPath = $taskPath }
    }
    $description = Get-TaskDescription -Task $existing -Name $name -TaskPath $taskPath
    if (-not (Test-OwnedDescription -Description $description -Marker $marker)) {
        return New-ProtocolError -Code 'not_owned' -Message 'Refusing to remove a task without the plugin ownership marker'
    }
    try {
        $null = Unregister-ScheduledTask -TaskName $name -TaskPath $taskPath -Confirm:$false -ErrorAction Stop
    } catch {
        $category = [string]$_.CategoryInfo.Category
        if ($category -eq 'ObjectNotFound') {
            return [ordered]@{ ok = $true; removed = $false; name = $name; taskPath = $taskPath }
        }
        throw
    }
    return [ordered]@{ ok = $true; removed = $true; name = $name; taskPath = $taskPath }
}

$response = $null
try {
    $raw = [Console]::In.ReadToEnd()
    if ($null -ne $raw) { $raw = $raw.TrimStart([char]0xFEFF) }
    if ([string]::IsNullOrWhiteSpace($raw)) {
        $response = New-ProtocolError -Code 'invalid_request' -Message 'empty JSON request on stdin'
    } else {
        try {
            $request = $raw | ConvertFrom-Json
        } catch {
            $response = New-ProtocolError -Code 'invalid_request' -Message ('invalid JSON request: ' + [string]$_.Exception.Message)
        }
        if ($null -eq $response) {
            if ($null -eq $request -or $null -eq $request.operation) {
                $response = New-ProtocolError -Code 'invalid_request' -Message 'request.operation is required'
            } else {
                switch ([string]$request.operation) {
                    'inspect' { $response = Invoke-Inspect -Request $request }
                    'register' { $response = Invoke-Register -Request $request }
                    'remove' { $response = Invoke-Remove -Request $request }
                    default {
                        $response = New-ProtocolError -Code 'invalid_request' -Message ('unknown operation: ' + [string]$request.operation)
                    }
                }
            }
        }
    }
} catch {
    $response = Convert-ExceptionToResponse -ErrorRecord $_ -DefaultCode 'bridge_error'
}
if ($null -eq $response) {
    $response = New-ProtocolError -Code 'bridge_error' -Message 'Task Scheduler bridge produced no response'
}
Write-ProtocolResponse -Response $response
exit 0
