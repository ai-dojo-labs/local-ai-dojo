<#
.SYNOPSIS
  Caps NVIDIA GPU power limits to prevent overheating during long training runs,
  and optionally installs a SYSTEM startup task so the cap persists across reboots.

.USAGE
  Run once from an Administrator PowerShell:
    powershell -ExecutionPolicy Bypass -File "E:\AI-training center\scripts\set-gpu-power-cap.ps1" -InstallStartupTask
#>
param(
    [int]$Rtx3060Watts = 120,
    [int]$Rtx2080Watts = 165,
    [switch]$InstallStartupTask
)

$ErrorActionPreference = "Stop"

$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole(
    [Security.Principal.WindowsBuiltInRole]::Administrator
)
if (-not $isAdmin) {
    Write-Error "Administrator privileges are required for nvidia-smi -pl. Right-click PowerShell -> Run as Administrator and re-run this script."
    exit 1
}

# Match GPUs by name (index order can change across reboots)
$gpus = & nvidia-smi --query-gpu=index,name,power.min_limit,power.max_limit --format=csv,noheader,nounits
foreach ($line in $gpus) {
    $parts = $line -split "," | ForEach-Object { $_.Trim() }
    if ($parts.Count -lt 4) { continue }
    $idx = $parts[0]
    $name = $parts[1]
    $minW = [math]::Ceiling([double]$parts[2])
    $maxW = [math]::Floor([double]$parts[3])

    $target = $null
    if ($name -match "3060") { $target = $Rtx3060Watts }
    elseif ($name -match "2080") { $target = $Rtx2080Watts }

    if ($null -ne $target) {
        $clamped = [math]::Max($minW, [math]::Min($maxW, $target))
        Write-Host "Setting GPU $idx ($name) power limit to ${clamped}W (range ${minW}W-${maxW}W)..."
        & nvidia-smi -i $idx -pl $clamped
        if ($LASTEXITCODE -ne 0) {
            Write-Warning "nvidia-smi -i $idx -pl $clamped exited with code $LASTEXITCODE"
        }
    }
}

if ($InstallStartupTask) {
    $scriptPath = $MyInvocation.MyCommand.Path
    $action = New-ScheduledTaskAction -Execute "powershell.exe" -Argument "-NoProfile -ExecutionPolicy Bypass -File `"$scriptPath`" -Rtx3060Watts $Rtx3060Watts -Rtx2080Watts $Rtx2080Watts"
    $trigger = New-ScheduledTaskTrigger -AtStartup
    $principal = New-ScheduledTaskPrincipal -UserId "SYSTEM" -LogonType ServiceAccount -RunLevel Highest
    $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
    Register-ScheduledTask -TaskName "GpuPowerCap" -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null
    Write-Host "Installed startup scheduled task 'GpuPowerCap' (runs as SYSTEM on every boot)."
}

Write-Host "`nCurrent GPU status:"
& nvidia-smi --query-gpu=index,name,temperature.gpu,power.draw,power.limit,fan.speed --format=csv
