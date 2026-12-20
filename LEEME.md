# EVENTPASS — local y piloto en línea

La publicación gratuita y su base Supabase se preparan en [PUBLICACION-GRATIS.md](PUBLICACION-GRATIS.md). `server.mjs` es el servidor en línea y `server.local.mjs` conserva el servidor SQLite para probar en este equipo. `npm start` usa la versión en línea y requiere variables privadas; para uso local, ejecuta `iniciar-local.ps1`.
# EVENTPASS Local — guía rápida

## Abrir

Requiere Node.js 24.24 o posterior (usa el módulo SQLite incluido en Node). En Windows, ejecuta `iniciar-local.ps1` y abre [http://localhost:4173](http://localhost:4173). Deja abierta la ventana del servidor mientras lo uses.

También puedes abrir PowerShell en esta carpeta y ejecutar:

```powershell
node server.local.mjs
```

La base se crea automáticamente en `data/eventpass-local.sqlite`. Los datos permanecen en este equipo entre reinicios. Para cerrar, presiona Ctrl+C en la ventana del servidor.

## Primer inicio y usuarios

Al abrirlo por primera vez, EVENTPASS pedirá crear la cuenta principal de administrador. Usa una contraseña de al menos 10 caracteres y guárdala: desde **Usuarios** podrás crear y administrar las cuentas del equipo. Si el servidor se reinicia, inicia sesión con tu usuario y contraseña; las cuentas y los eventos se conservan en la base local.

- **Administrador:** todos los permisos, incluida la gestión de usuarios y el borrado de eventos y boletas.
- **Organizador:** puede organizar, finalizar y consultar eventos, finanzas, análisis y contactos; no puede borrar eventos ni boletas.
- **Operador de entradas:** puede ver eventos, emitir entradas y escanear; no accede a Finanzas, Análisis ni Bases de datos.
- **Taquillero:** solo ve el escáner y la lista de eventos para validar entradas.

Los permisos se revisan en el servidor además de ocultarse en la interfaz. Las contraseñas y sesiones se guardan protegidas; la sesión vence tras 8 horas o al cerrar sesión y se mantiene al recargar o reiniciar el servidor local.

En **Usuarios**, el administrador puede entrar temporalmente como otra cuenta y volver a la suya desde la franja superior. No se muestran contraseñas guardadas; se puede generar una nueva clave temporal y compartirla una sola vez.

## Probar el flujo

1. Crea un evento y, si quieres, elige una foto JPG/PNG/WebP de hasta 5 MB como flyer. El formato recomendado es 1080 × 1920 px (9:16); las vistas conservan la imagen completa sin recortarla.
2. En el panel del evento verás boletas vendidas, cortesías, ingresos, pendientes, capacidad disponible y el resumen por promotor.
3. Registra cada entrada como **Venta** o **Cortesía**. En ventas escribe el valor en pesos; los puntos de miles se agregan mientras escribes (por ejemplo, `20000` se muestra como `20.000`). El campo empieza vacío. Las cortesías se guardan automáticamente con valor cero. Al emitir cada entrada aparece su QR. Desde ese panel o desde el botón “Ver QR” de la tabla puedes descargar la boleta como imagen PNG, compartirla desde el celular si el navegador ofrece esa opción, o copiar el código.
4. Abre **Control de acceso**, selecciona el evento y pulsa **Activar cámara**. La primera lectura permite el ingreso y suena agudo; una entrada inválida, ya escaneada, eliminada o de otro evento muestra el motivo en rojo y suena grave. Si no puedes usar la cámara, despliega el ingreso manual del código.
5. Consulta **Finanzas** para ver las ventas reunidas por evento, y **Análisis** para comparar asistencias, cortesías, pendientes y ausencias. Las cifras se actualizan al emitir entradas, validar QRs o finalizar un evento.

## Alcance de esta versión local

Incluye almacenamiento persistente SQLite, panel por evento, registro individual de entradas, carga local de flyer, QR SVG y escáner de cámara con lector incorporado al proyecto. No depende de internet para generar ni leer QR. La interfaz del escáner se dedica a validar entradas y muestra la respuesta en grande; los registros de actividad no aparecen en esa pantalla. El servidor conserva un hash del código para validarlo y una copia cifrada para volver a mostrar su QR. Guarda juntos la base `data/eventpass-local.sqlite`, la clave `data/qr-key.bin` y la carpeta `data/event-flyers` para respaldar entradas y flyers.

El navegador pedirá permiso de cámara solo cuando pulses **Activar cámara**. En el mismo equipo, abre la página mediante `http://localhost:4173`. Para usar la cámara desde otro teléfono conectado a la red, habrá que servir EVENTPASS por HTTPS y habilitar el acceso por la red local.

Las entradas creadas antes de agregar QR aparecen como **QR no disponible**. La versión anterior guardaba solo el hash del código, por lo que el código original no se puede reconstruir. No se reemplaza automáticamente porque eso invalidaría cualquier copia previa de la entrada.

En el panel de cada evento, el administrador u organizador puede finalizarlo. Una confirmación indica cuántas boletas pendientes se cancelarán. Después del cierre, el sistema bloquea nuevas entradas y escaneos; el informe muestra asistencia, ausencias, ventas, cortesías, proporción de asistencia y las listas de quienes ingresaron o faltaron. El cierre conserva el historial y no se puede deshacer. Solo el administrador puede borrar eventos finalizados o eventos que nunca emitieron boletas, y eliminar boletas individuales. Antes de borrar un evento, una vista previa indica cuántos celulares nuevos se guardarán y cuántos ya existen. Se conservan nombres y celulares válidos en **Bases de datos**; los celulares repetidos no se duplican y el nombre existente no se reemplaza. Los registros sin celular no se agregan. Al confirmar se borran el evento, sus boletas y su informe; los contactos guardados permanecen y se pueden descargar en CSV. El organizador puede consultar la base de datos, pero no borrar registros de eventos o boletas.

Es una versión local temprana. Todavía no incluye descarga de boletas como PDF, importación masiva, sincronización entre dispositivos, servicio dedicado del recinto, modo offline PWA ni despliegue público. No uses datos personales reales ni la operes en un evento real. El indicador de ingresos suma los valores registrados de entradas, sin aplicar un proceso de pago.






