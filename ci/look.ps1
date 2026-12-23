# What is on this throwaway machine when the app window cannot be reached.
Get-CimInstance Win32_Process | Where-Object { $_.Name -match 'breadee|webview2' } | ForEach-Object { $t = "$($_.ProcessId) $($_.Name) $($_.CommandLine)"; $t.Substring(0, [Math]::Min(500, $t.Length)) }
Get-ChildItem 'C:/Program Files (x86)/Microsoft/EdgeWebView/Application' -ErrorAction SilentlyContinue | ForEach-Object Name
Get-WinEvent -FilterHashtable @{ LogName = 'Application'; Level = 1, 2 } -MaxEvents 5 -ErrorAction SilentlyContinue | ForEach-Object Message
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
$b = [Windows.Forms.SystemInformation]::VirtualScreen; $m = New-Object Drawing.Bitmap $b.Width, $b.Height
[Drawing.Graphics]::FromImage($m).CopyFromScreen($b.Location, [Drawing.Point]::Empty, $b.Size); $m.Save("$pwd/rehearsal/screen.png")
