# Servidor local de Oido (solo este equipo). No requiere instalar nada en Windows.
param([int]$Puerto = 8765, [switch]$SinNavegador)
$raiz = [IO.Path]::GetFullPath($PSScriptRoot)
$tipos = @{ '.html'='text/html; charset=utf-8'; '.js'='text/javascript; charset=utf-8'; '.json'='application/json'; '.bin'='application/octet-stream' }
$srv = New-Object Net.HttpListener
$srv.Prefixes.Add("http://localhost:$Puerto/")
try { $srv.Start() } catch { Write-Host "No se pudo abrir el puerto $Puerto. Si Oido ya esta abierto, entra a http://localhost:$Puerto/"; exit 1 }
Write-Host "Oido esta funcionando en http://localhost:$Puerto/"
Write-Host "Deja esta ventana abierta mientras lo usas. Para salir, cierrala."
if (-not $SinNavegador) { Start-Process "http://localhost:$Puerto/" }
while ($srv.IsListening) {
  $ctx = $srv.GetContext()
  try {
    $ruta = [Uri]::UnescapeDataString($ctx.Request.Url.AbsolutePath).TrimStart('/')
    if ($ruta -eq '') { $ruta = 'index.html' }
    $archivo = [IO.Path]::GetFullPath((Join-Path $raiz $ruta))
    $res = $ctx.Response
    if ($archivo.StartsWith($raiz + [IO.Path]::DirectorySeparatorChar) -and (Test-Path -LiteralPath $archivo -PathType Leaf)) {
      $ext = [IO.Path]::GetExtension($archivo).ToLower()
      if ($tipos.ContainsKey($ext)) { $res.ContentType = $tipos[$ext] }
      $f = [IO.File]::OpenRead($archivo)
      try { $res.ContentLength64 = $f.Length; if ($ctx.Request.HttpMethod -ne 'HEAD') { $f.CopyTo($res.OutputStream) } } finally { $f.Close() }
    } else { $res.StatusCode = 404 }
    $res.Close()
  } catch { try { $ctx.Response.Abort() } catch {} }
}
