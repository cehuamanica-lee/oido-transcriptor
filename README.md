# Oído — transcriptor de audio en español (MP3 / WAV)

Transcribe en tu propio equipo con Whisper. No necesita cuenta, claves ni ningún servicio de IA: el audio no se sube a ningún sitio.
Incluye los modos **Rápido** (estándar) y **Preciso**, separación de hablantes y exportación a TXT, DOCX, PDF, SRT, VTT, CSV y JSON.

## Usarlo en la computadora (sin internet)
1. Descarga `Oido-completo.zip` desde **Releases** y descomprime la carpeta completa.
2. **Windows:** doble clic en `Iniciar-Windows.bat`. **Mac / Linux:** abre `iniciar.command` (necesita Python 3).
3. Se abre el navegador en http://localhost:8765/. Deja la ventana negra abierta mientras lo usas.

No abras `index.html` con doble clic: el navegador bloquea los modelos así.
Se recomienda Chrome o Edge.

## Usarlo como página web
https://cehuamanica-lee.github.io/oido-transcriptor/

## Límites conocidos
Probado con voces sintéticas en Chrome: error de palabras de alrededor de 11 % (Rápido) y 8–9 % (Preciso).
Sin probar: voces reales, teléfonos, Safari, Firefox y audios de varias horas.
Las funciones de resumen y traducción solo existen en la versión alojada en claude.ai.

## Componentes de terceros
- Whisper (OpenAI), licencia MIT; conversión ONNX de [sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx).
- [ONNX Runtime Web](https://github.com/microsoft/onnxruntime) (Microsoft), licencia MIT.
- CAM++ de [3D-Speaker](https://github.com/modelscope/3D-Speaker), licencia Apache 2.0.
