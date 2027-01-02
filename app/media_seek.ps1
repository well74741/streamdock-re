# M18 console: fast-forward / rewind the currently playing media by seeking in the
# Windows media session (SMTC).
# Usage: powershell -NoProfile -ExecutionPolicy Bypass -File media_seek.ps1 -Delta 15
# Prints one ASCII line:
#   M18SEEK|OK|<app>|<from mm:ss>|<to mm:ss>
#   M18SEEK|ERR|<NO_SESSION|NO_TIMELINE|REJECTED|EXCEPTION>|<app or detail>
param([int]$Delta = 15)

$ErrorActionPreference = 'Stop'
function Out-Result([string]$s) { [Console]::Out.WriteLine("M18SEEK|" + $s) }

try {
  Add-Type -AssemblyName System.Runtime.WindowsRuntime
  $asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
      $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and
      $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1' })[0]
  function Await-Op($op, [Type]$resultType) {
    $t = $asTaskGeneric.MakeGenericMethod($resultType).Invoke($null, @($op))
    if (-not $t.Wait(4000)) { return $null }
    return $t.Result
  }
  $null = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager, Windows.Media.Control, ContentType = WindowsRuntime]
  $mgr = Await-Op ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager]::RequestAsync()) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager])
  if ($null -eq $mgr) { Out-Result "ERR|NO_SESSION"; exit 0 }

  $best = $null; $bestApp = ""; $bestScore = -1
  foreach ($s in @($mgr.GetSessions())) {
    $app = ""; $status = ""; $end = [TimeSpan]::Zero
    try { $app = [string]$s.SourceAppUserModelId } catch { }
    if ($app -match 'M18Console') { continue }
    try { $status = [string]$s.GetPlaybackInfo().PlaybackStatus } catch { }
    try { $end = $s.GetTimelineProperties().EndTime } catch { }
    $score = 0
    if ($status -eq 'Playing') { $score += 4 }
    if ($end -gt [TimeSpan]::Zero) { $score += 2 }
    if ($score -gt $bestScore) { $bestScore = $score; $best = $s; $bestApp = $app }
  }
  if ($null -eq $best) { Out-Result "ERR|NO_SESSION"; exit 0 }

  $tl = $best.GetTimelineProperties()
  $pos = $tl.Position; $end = $tl.EndTime
  if ($end -le [TimeSpan]::Zero) { Out-Result ("ERR|NO_TIMELINE|" + $bestApp); exit 0 }
  $target = $pos + [TimeSpan]::FromSeconds($Delta)
  if ($target -lt [TimeSpan]::Zero) { $target = [TimeSpan]::Zero }
  if ($target -gt $end) { $target = $end }
  $ok = [bool](Await-Op ($best.TryChangePlaybackPositionAsync($target.Ticks)) ([bool]))
  if ($ok) {
    $from = "{0:00}:{1:00}" -f [int][Math]::Floor($pos.TotalMinutes), $pos.Seconds
    $to = "{0:00}:{1:00}" -f [int][Math]::Floor($target.TotalMinutes), $target.Seconds
    Out-Result ("OK|{0}|{1}|{2}" -f $bestApp, $from, $to)
  } else {
    Out-Result ("ERR|REJECTED|" + $bestApp)
  }
} catch {
  $msg = [string]$_.Exception.Message
  $msg = ($msg -replace '[^A-Za-z0-9 ._:\-]', '').Trim()
  Out-Result ("ERR|EXCEPTION|" + $msg)
}
exit 0
