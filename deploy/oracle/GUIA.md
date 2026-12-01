# Publicar AllFirstDiscovery gratis en Oracle Cloud

Esta guía deja la plataforma funcionando en internet sin costo mensual. Tendrás un servidor propio de Oracle Cloud (plan «Always Free») con la app, la base de datos, HTTPS, la ingesta diaria de OpenAlex y respaldos automáticos. Se hace una sola vez y toma alrededor de una hora.

Necesitas tener a mano:
- El archivo `allfirstdiscovery.zip`.
- Tu API key gratuita de OpenAlex (https://openalex.org/settings/api).
- Un correo.
- Una tarjeta para verificar la cuenta de Oracle. No se cobra si te mantienes dentro de los recursos gratuitos.

---

## 1. Crear la cuenta de Oracle Cloud

- Entra a https://www.oracle.com/cloud/free/ y crea la cuenta «Free Tier».
- **Elige bien la «Home Region»: no se puede cambiar después** y los recursos gratuitos viven ahí. La más cercana es **Chile Central (Santiago)**. Si más adelante no hay capacidad ARM disponible, también sirven Brazil East (São Paulo) o Brazil Southeast (Vinhedo), pero solo si las eliges al crear la cuenta.
- Los primeros 30 días traen créditos de prueba. Al terminar, la cuenta pasa sola a «Always Free» y no se cobra nada.

## 2. Crear el servidor (instancia)

En la consola: menú ☰ → **Compute → Instances → Create instance**.

- **Name:** `allfirstdiscovery`.
- **Image:** *Change image* → **Canonical Ubuntu 24.04**.
- **Shape:** *Change shape* → **Ampere** → **VM.Standard.A1.Flex**, con **1 OCPU y 6 GB de memoria**.
  - El límite gratuito es de 2 OCPU y 12 GB, pero conviene usar menos. Oracle puede recuperar servidores gratuitos que pasan 7 días con CPU, red y memoria por debajo del 20 %. Con 6 GB, PostgreSQL usa una proporción mayor de la memoria y el servidor no se ve «inactivo».
- **Networking:** deja que cree una red nueva (*Create new virtual cloud network*) con **subred pública**, y marca **Assign a public IPv4 address**.
- **Add SSH keys:** elige **Generate a key pair for me** y pulsa **Save private key**. Guarda ese archivo (`ssh-key-….key`) en un lugar seguro: sin él no podrás entrar al servidor.
- **Boot volume:** marca *Specify a custom boot volume size* y pon **100 GB** (el gratuito permite hasta 200 GB en total).
- Pulsa **Create**. En uno o dos minutos el estado pasa a *Running*. Anota la **Public IP address**.

Si aparece el error **«Out of host capacity»**, no hay máquinas ARM libres en ese momento. Prueba otro *Availability domain* en la misma pantalla o reintenta más tarde; suele liberarse en horas.

## 3. Abrir los puertos web (80 y 443)

En la página de la instancia: haz clic en la **subred** (*Subnet*) → **Security Lists** → la lista por defecto → **Add Ingress Rules**:

- Source CIDR `0.0.0.0/0`, IP Protocol **TCP**, Destination port **80**.
- Otra regla igual con el puerto **443**.

El script del paso 6 abre los mismos puertos dentro de Ubuntu; hacen falta los dos lados.

## 4. Dominio gratis (opcional, pero necesario para HTTPS)

Sin dominio, la app funciona en `http://TU-IP`, pero sin candado de seguridad. Para tener HTTPS gratis:

- Entra a https://www.duckdns.org, inicia sesión (por ejemplo con tu cuenta de Google o GitHub) y crea un subdominio, por ejemplo `allfirstdiscovery`.
- En el campo *current ip* pega la IP pública del servidor y pulsa **update ip**.
- Tu dirección será `allfirstdiscovery.duckdns.org`.

Si más adelante compras un dominio propio (por ejemplo `allfirstdiscovery.cl`), crea un registro **A** que apunte a la IP y cambia `DOMAIN` en el archivo `.env`.

## 5. Subir el proyecto al servidor (desde Windows)

Abre **PowerShell** en la carpeta donde están la clave y el zip.

- Windows exige que la clave sea privada. Ejecuta esto una vez, cambiando el nombre del archivo por el tuyo:

```powershell
icacls .\ssh-key-2026-11-27.key /inheritance:r
icacls .\ssh-key-2026-11-27.key /grant:r "$($env:USERNAME):(R)"
```

- Sube el zip, reemplazando `TU-IP`:

```powershell
scp -i .\ssh-key-2026-11-27.key .\allfirstdiscovery.zip ubuntu@TU-IP:~
```

- Entra al servidor:

```powershell
ssh -i .\ssh-key-2026-11-27.key ubuntu@TU-IP
```

La primera vez pregunta si confías en el servidor: escribe `yes`.

## 6. Instalar todo con un solo comando

Ya dentro del servidor:

```bash
sudo apt-get install -y unzip && unzip allfirstdiscovery.zip && cd allfirstdiscovery
bash deploy/oracle/setup.sh
```

El script te pide tres datos: tu API key de OpenAlex, tu correo y tu dominio (puedes dejarlo vacío). Luego, solo:

- Instala Docker y abre los puertos 80 y 443 en Ubuntu.
- Crea el archivo `.env` con contraseñas generadas al azar.
- Levanta la base de datos, la app y Caddy, que gestiona el HTTPS.
- Programa un respaldo diario de la base de datos que conserva los últimos 7.
- Hace la primera carga de papers de los últimos 3 días. Tarda varios minutos porque son decenas de miles de papers.

Al final muestra la dirección para abrir la plataforma.

## 7. Comprobar que funciona

- Abre `https://allfirstdiscovery.duckdns.org` (o `http://TU-IP`). Debe aparecer el Daily Feed con papers reales y la nota «Datos: OpenAlex» en la barra lateral.
- Si aparece «Modo demostración», la página no encontró el servidor. Revisa los registros:

```bash
cd ~/allfirstdiscovery
sudo docker compose -f docker-compose.prod.yml logs --tail 100 app
```

---

## Mantenimiento

**Desde ese momento todo es automático:**
- La ingesta corre cada día a las 06:15 UTC (03:15 en Chile en horario de verano, 02:15 en invierno).
- Los respaldos corren cada día a las 03:30 UTC.

**Comandos útiles** (dentro de `~/allfirstdiscovery`):
- Ver qué está pasando: `sudo docker compose -f docker-compose.prod.yml logs -f app`
- Gasto de hoy en OpenAlex: `sudo docker compose -f docker-compose.prod.yml exec app node src/cli.js usage`
- Cargar más días a mano: `sudo docker compose -f docker-compose.prod.yml exec app node src/cli.js ingest --days 7`
- Hacer un respaldo ahora: `bash deploy/backup.sh` (quedan en la carpeta `backups/`)
- Restaurar un respaldo: `bash deploy/restore.sh backups/afd-2026-11-27.sql.gz`
- Reiniciar todo: `sudo docker compose -f docker-compose.prod.yml restart`

**Para actualizar a una versión nueva del código:**
1. Sube el zip nuevo con `scp`, como en el paso 5.
2. En el servidor, descomprímelo encima: `unzip -o allfirstdiscovery.zip`.
3. Ejecuta `bash allfirstdiscovery/deploy/update.sh`. Respalda la base antes de aplicar los cambios, y no toca tu `.env` ni tus datos.

**Copia de los respaldos fuera del servidor:**
Los respaldos viven en el mismo servidor. Si Oracle lo recuperara o borraras la instancia, se perderían. Descárgalos de vez en cuando a tu computador:

```powershell
scp -i .\ssh-key-2026-11-27.key "ubuntu@TU-IP:~/allfirstdiscovery/backups/*" .\respaldos-afd\
```

## Riesgos que conviene conocer

- **Reclamo por inactividad.** Oracle puede recuperar servidores gratuitos que pasan 7 días con CPU, red y memoria por debajo del 20 %. La configuración de 6 GB y la memoria asignada a PostgreSQL están pensadas para quedar sobre ese umbral, pero no hay garantía. Por eso importan los respaldos fuera del servidor. Si Oracle lo reclama, se recrea en una hora con esta misma guía y `restore.sh`.
- **Cambios en el plan gratuito.** Oracle ya redujo una vez sus límites ARM (de 4 a 2 OCPU). Si vuelve a cambiarlos, la app sigue funcionando en 1 OCPU.
- **Capacidad.** A veces no hay máquinas ARM disponibles para crear la instancia. Una vez creada, no se pierde por eso.
