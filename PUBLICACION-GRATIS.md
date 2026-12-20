# EVENTPASS: piloto gratuito en internet

Esta carpeta contiene una variante de despliegue. La app local original y su base no se modifican.

## Servicios

- **GitHub:** conserva el código fuente.
- **Render Free:** ejecuta el servidor Node y publica la interfaz por HTTPS.
- **Supabase Free:** guarda PostgreSQL y los flyers en Storage.

Render Free puede dormir tras 15 minutos sin tráfico y tardar cerca de un minuto en despertar. Supabase Free puede pausar proyectos inactivos durante una semana; no ofrece los respaldos diarios del plan Pro. Úsalo para probar, con datos que puedas recuperar. No lo uses para operar un evento real.

## Preparación

1. Crea un proyecto gratuito en Supabase y guarda su región y credenciales en un gestor seguro.
2. En Supabase, abre SQL Editor y ejecuta `supabase/schema.sql` completo. Este script crea las tablas, revoca acceso directo a roles públicos y prepara el bucket público de flyers.
3. En Project Settings → Database, usa la conexión de sesión del pooler de Supabase y conserva el usuario y puerto que indique. El servidor valida TLS con el certificado oficial incluido en `supabase/prod-ca-2021.crt`.
4. Crea un servicio web desde el repositorio GitHub en Render y selecciona el blueprint `render.yaml`.
5. En las variables privadas del servicio, completa `DATABASE_URL`, `SUPABASE_URL`, `SUPABASE_SECRET_KEY`, `EVENTPASS_QR_KEY` y `BOOTSTRAP_SECRET`. No pongas estos valores en GitHub ni en el navegador.
6. Antes de transferir datos, detén EVENTPASS local. Elige entre una base vacía de prueba o migrar la actual. Para la migración, usa las rutas exactas de `data/eventpass-local.sqlite` y `data`; la clave QR debe ser la original en Base64. El script valida esa clave y se niega a importar si la base remota ya contiene filas. No migra sesiones, por lo que las cuentas tendrán que iniciar sesión otra vez.
7. Abre el dominio `onrender.com` del servicio. En el primer inicio, crea la cuenta administradora e ingresa el `BOOTSTRAP_SECRET` configurado en Render.

## Migrar la base SQLite

La herramienta se ejecuta desde una copia local de esta carpeta, con Node 24 o superior y dependencias instaladas:

```powershell
$env:EVENTPASS_SQLITE_PATH = 'C:\ruta\a\data\eventpass-local.sqlite'
$env:EVENTPASS_DATA_DIR = 'C:\ruta\a\data'
$env:DATABASE_URL = 'cadena de conexión de Supabase'
$env:SUPABASE_URL = 'https://PROJECT_REF.supabase.co'
$env:SUPABASE_SECRET_KEY = 'clave privada de Supabase'
$env:EVENTPASS_QR_KEY = 'clave original en Base64'
npm run migrate:sqlite
```

La herramienta solo lee la SQLite; nunca borra ni edita los archivos locales. Copia cuentas, eventos, boletas, escaneos, auditoría y contactos. Los archivos de flyers se copian a Storage. No imprime registros personales ni claves.

## Límites y recuperación

El plan gratuito no tiene garantías de disponibilidad ni respaldos diarios. Mantén la carpeta local completa como respaldo hasta comprobar cada dato en internet: SQLite, sus archivos WAL si el servidor estaba abierto, `qr-key.bin` y `event-flyers`. Si falla la prueba, conserva el servicio remoto y vuelve a usar la copia local; no ejecutes la migración de nuevo sobre una base remota que tenga datos.

El inicio de sesión conserva el usuario y hash `scrypt` actuales. El secreto `EVENTPASS_QR_KEY` debe corresponder a la clave de la SQLite que se migra; la herramienta comprueba el hash de los QR cifrados antes de cargar flyers o datos.
