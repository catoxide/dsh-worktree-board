# 把 Minecraft 客户端窗口的标题改成实例名。
# 游戏本身不读任何"标题"参数（vanilla 写死 "Minecraft <版本>"），所以这里在窗口出现后
# 直接用 user32 改标题。只改标题栏文字，不注入、不碰进程。
#
#   powershell -File rename-window.ps1 -Title cbr-agent-1 -Match D:\...\run\cbr-agent-1
#
# 找不到窗口（超时）就安静退出，不影响游戏。

param(
    [Parameter(Mandatory = $true)][string]$Title,
    [Parameter(Mandatory = $true)][string]$Match,
    [int]$TimeoutSeconds = 180
)

$ErrorActionPreference = 'SilentlyContinue'

Add-Type -Namespace WtbNative -Name Window -MemberDefinition @'
[DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
public static extern bool SetWindowTextW(IntPtr hWnd, string lpString);
'@

$deadline = (Get-Date).AddSeconds($TimeoutSeconds)
while ((Get-Date) -lt $deadline) {
    # 只找命令行里带着这个实例 run 目录的 java 进程：多个客户端同时开也不会改错窗口
    $candidates = Get-CimInstance Win32_Process -Filter "Name='java.exe' OR Name='javaw.exe'" |
        Where-Object {
            $_.CommandLine -and
            $_.CommandLine.IndexOf($Match, [System.StringComparison]::OrdinalIgnoreCase) -ge 0
        }

    foreach ($candidate in $candidates) {
        $process = Get-Process -Id $candidate.ProcessId -ErrorAction SilentlyContinue
        if ($null -eq $process) { continue }
        $handle = $process.MainWindowHandle
        if ($handle -and $handle -ne [IntPtr]::Zero) {
            [WtbNative.Window]::SetWindowTextW($handle, $Title) | Out-Null
            exit 0
        }
    }

    Start-Sleep -Milliseconds 1500
}

exit 1
