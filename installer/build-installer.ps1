$ErrorActionPreference = "Stop"

$Root = Split-Path -Parent $PSScriptRoot
$DistDir = Join-Path $Root "dist"
$IconPath = Join-Path $PSScriptRoot "cs-gift.ico"
$CsSource = Join-Path $PSScriptRoot "CsGiftInstaller.cs"
$OutExe = Join-Path $DistDir "CS-GIFT-Setup.exe"

if (-not (Test-Path $DistDir)) {
  New-Item -ItemType Directory -Path $DistDir | Out-Null
}

# 1. Generate crisp multi-resolution CS GIFT .ico (16, 32, 48, 256 PNG frames) using System.Drawing
Add-Type -AssemblyName System.Drawing

function New-CsGiftPngBytes([int]$Size) {
  $bmp = New-Object System.Drawing.Bitmap($Size, $Size, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
  $g.Clear([System.Drawing.Color]::Transparent)

  $s = $Size / 40.0
  $g.ScaleTransform($s, $s)

  $path = New-Object System.Drawing.Drawing2D.GraphicsPath
  $d = 21.0
  $path.AddArc(1.5, 1.5, $d, $d, 180, 90)
  $path.AddArc(38.5 - $d, 1.5, $d, $d, 270, 90)
  $path.AddArc(38.5 - $d, 38.5 - $d, $d, $d, 0, 90)
  $path.AddArc(1.5, 38.5 - $d, $d, $d, 90, 90)
  $path.CloseFigure()

  $forest = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(29, 91, 67))
  $g.FillPath($forest, $path)

  $goldBorder = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(200, 229, 193, 133), 1.35)
  $inner = New-Object System.Drawing.Drawing2D.GraphicsPath
  $di = 15.0
  $inner.AddArc(4.3, 4.3, $di, $di, 180, 90)
  $inner.AddArc(35.7 - $di, 4.3, $di, $di, 270, 90)
  $inner.AddArc(35.7 - $di, 35.7 - $di, $di, $di, 0, 90)
  $inner.AddArc(4.3, 35.7 - $di, $di, $di, 90, 90)
  $inner.CloseFigure()
  $g.DrawPath($goldBorder, $inner)

  $darkForest = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(22, 70, 51))
  $creamPen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(252, 249, 242), 2.1)
  $creamPen.LineJoin = [System.Drawing.Drawing2D.LineJoin]::Round
  $g.FillRectangle($darkForest, 9.5, 15.8, 21.0, 4.6)
  $g.DrawRectangle($creamPen, 9.5, 15.8, 21.0, 4.6)
  $g.DrawRectangle($creamPen, 11.5, 20.4, 17.0, 10.2)

  $goldPen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(229, 193, 133), 2.2)
  $goldPen.StartCap = [System.Drawing.Drawing2D.LineCap]::Round
  $goldPen.EndCap = [System.Drawing.Drawing2D.LineCap]::Round
  $g.DrawLine($goldPen, 20.0, 15.8, 20.0, 30.6)
  $g.DrawEllipse($goldPen, 13.0, 10.2, 6.8, 5.4)
  $g.DrawEllipse($goldPen, 20.2, 10.2, 6.8, 5.4)

  $ms = New-Object System.IO.MemoryStream
  $bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
  $bytes = $ms.ToArray()
  $ms.Dispose()
  $g.Dispose()
  $bmp.Dispose()
  return ,$bytes
}

$sizes = @(16, 32, 48, 256)
$frames = @()
foreach ($sz in $sizes) {
  $frames += ,(New-CsGiftPngBytes $sz)
}

$icoStream = New-Object System.IO.MemoryStream
$bw = New-Object System.IO.BinaryWriter($icoStream)
$bw.Write([uint16]0)
$bw.Write([uint16]1)
$bw.Write([uint16]$sizes.Count)

$offset = 6 + (16 * $sizes.Count)
for ($i = 0; $i -lt $sizes.Count; $i++) {
  $sz = $sizes[$i]
  $data = $frames[$i]
  $wByte = if ($sz -ge 256) { [byte]0 } else { [byte]$sz }
  $bw.Write($wByte)
  $bw.Write($wByte)
  $bw.Write([byte]0)
  $bw.Write([byte]0)
  $bw.Write([uint16]1)
  $bw.Write([uint16]32)
  $bw.Write([uint32]$data.Length)
  $bw.Write([uint32]$offset)
  $offset += $data.Length
}
for ($i = 0; $i -lt $sizes.Count; $i++) {
  $bw.Write($frames[$i])
}
$bw.Flush()
[System.IO.File]::WriteAllBytes($IconPath, $icoStream.ToArray())
$bw.Dispose()
$icoStream.Dispose()

# 2. Compile self-contained native Windows GUI executable (zero CMD window, runs on all Windows 10/11 PCs)
$csc = Join-Path $env:WINDIR "Microsoft.NET\Framework64\v4.0.30319\csc.exe"
if (-not (Test-Path $csc)) {
  $csc = Join-Path $env:WINDIR "Microsoft.NET\Framework\v4.0.30319\csc.exe"
}
if (-not (Test-Path $csc)) {
  throw "Windows .NET C# compiler not found at $csc"
}

& $csc `
  /nologo `
  /target:winexe `
  /optimize+ `
  /platform:anycpu `
  "/out:$OutExe" `
  "/win32icon:$IconPath" `
  /reference:System.dll `
  /reference:System.Core.dll `
  /reference:System.Drawing.dll `
  /reference:System.Windows.Forms.dll `
  /reference:System.IO.Compression.dll `
  /reference:System.IO.Compression.FileSystem.dll `
  "$CsSource"

if ($LASTEXITCODE -ne 0) {
  throw "Compilation of CS-GIFT-Setup.exe failed with exit code $LASTEXITCODE"
}

$info = Get-Item $OutExe
Write-Host ("Built thin installer: {0} ({1:N1} KB)" -f $info.FullName, ($info.Length / 1KB))
