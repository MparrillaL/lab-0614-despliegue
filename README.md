# Despliegue seguro en capas con Docker Compose, proxy inverso HTTPS y servidor de aplicaciones

**Módulo:** 0614 Despliegue de Aplicaciones Web · **Laboratorio AEE**
**Dominio virtual:** `app.daw.local`

Infraestructura de producción para un microservicio de diagnóstico organizada en **dos capas independientes**:

- **Capa de entrada (`proxy`, Nginx 1.27 Alpine):** es el único punto expuesto al exterior. Termina TLS 1.2/1.3, fuerza HTTPS con un 301, añade cabeceras de seguridad y escribe los accesos en JSON.
- **Capa de aplicación (`app`, Node.js 20 Alpine + Express):** está aislada en una red interna, se ejecuta sin privilegios, tiene un healthcheck propio y confía en las cabeceras `X-Forwarded-*` del proxy.

---

## 1. Arquitectura y flujo de red

```
                         HOST ANFITRIÓN (solo publica 80 y 443)
 ┌──────────┐  HTTP :80   ┌──────────────────────────────┐
 │          │────────────▶│                              │── 301 ──▶ https://app.daw.local/...
 │ Cliente  │             │   daw0614_proxy (Nginx)      │
 │ (curl /  │  HTTPS :443 │   · TLS 1.2/1.3 + HTTP/2     │
 │ navegador)────────────▶│   · HSTS, nosniff, DENY      │
 └──────────┘             │   · log JSON                 │
                          └──────────────┬───────────────┘
            frontend_net (bridge)        │ HTTP :3000 + X-Forwarded-*
            172.19.0.0/16                │
          ═══════════════════════════════╪════════════════════════
            backend_net (bridge, internal: true)   172.18.0.0/16
                          ┌──────────────▼───────────────┐
                          │   daw0614_app (Node:3000)    │
                          │   · USER node (uid 1000)     │
                          │   · HEALTHCHECK /api/health  │
                          │   · sin puertos publicados   │
                          │   · sin salida a Internet    │
                          └──────────────────────────────┘
```

**Flujo resumido:** Cliente → HTTPS (443) → Proxy (Nginx) → red interna → Backend (Node:3000)

| Contenedor | Redes | IP en tiempo de ejecución | Puertos en el host |
|---|---|---|---|
| `daw0614_proxy` | `frontend_net` + `backend_net` | 172.19.0.2 / 172.18.0.3 | `80`, `443` |
| `daw0614_app` | solo `backend_net` | 172.18.0.2 | **ninguno** |

El proxy es el **único contenedor conectado a las dos redes** y hace de puente entre ellas. La red `backend_net` está marcada como `internal: true`, así que no tiene puerta de enlace hacia el exterior: desde el host no se llega a la app, y la app tampoco puede salir a Internet.

---

## 2. Estructura del proyecto

```
lab-0614-despliegue/
├── .gitignore
├── docker-compose.yml
├── README.md
├── app/
│   ├── Dockerfile
│   ├── package.json
│   └── server.js
├── nginx/
│   ├── certs/
│   │   ├── app.daw.local.crt      ← versionado (es público)
│   │   └── app.daw.local.key      ← NO versionado (.gitignore)
│   └── conf.d/
│       └── app.conf
├── logs/
│   └── nginx/
│       ├── .gitkeep               ← mantiene la carpeta en Git
│       └── app_access.json.log    ← NO versionado (.gitignore)
└── evidencias/                    ← salidas reales de las 6 pruebas (.txt + .png)
```

---

## 3. Puesta en marcha paso a paso

### 3.1 Requisitos

Docker Engine con Compose v2, OpenSSL, curl, Git y, de forma opcional, `jq` para formatear JSON. Los puertos 80 y 443 del host deben estar libres.

### 3.2 Clonar el repositorio

```bash
git clone <URL-del-repositorio> lab-0614-despliegue
cd lab-0614-despliegue
```

### 3.3 Generar el certificado TLS autofirmado

La clave privada **no está en el repositorio**, así que hay que generarla en cada máquina:

```bash
openssl req -x509 -nodes -days 365 -newkey rsa:2048 \
  -keyout nginx/certs/app.daw.local.key \
  -out nginx/certs/app.daw.local.crt \
  -subj "/CN=app.daw.local/O=DAW/OU=DAW0614" \
  -addext "subjectAltName=DNS:app.daw.local,DNS:localhost,IP:127.0.0.1"
```

| Opción | Significado |
|---|---|
| `-x509` | Genera directamente un certificado autofirmado en lugar de una solicitud de firma (CSR) para una autoridad de certificación |
| `-nodes` | La clave se guarda sin contraseña, para que Nginx pueda arrancar sin intervención humana |
| `-newkey rsa:2048` | Clave RSA de 2048 bits, equivalente a 112 bits de seguridad |
| `-days 365` | Validez de un año |
| `-addext subjectAltName=…` | Extensión **SAN**. Los navegadores modernos ignoran el CN y solo validan los nombres del SAN. |

Para verificar el certificado:

```bash
openssl x509 -in nginx/certs/app.daw.local.crt -noout -subject -ext subjectAltName -dates
```

```
subject=CN=app.daw.local, O=DAW, OU=DAW0614
X509v3 Subject Alternative Name:
    DNS:app.daw.local, DNS:localhost, IP Address:127.0.0.1
notBefore=Dec 10 10:39:49 2026 GMT
notAfter=Dec 10 10:39:49 2027 GMT
```

Para comprobar que Git **ignora** la clave privada:

```bash
git check-ignore -v nginx/certs/app.daw.local.key
# .gitignore:3:nginx/certs/*.key	nginx/certs/app.daw.local.key
```

### 3.4 Validar la configuración antes de desplegar

```bash
docker compose config --quiet && echo "compose OK"

docker run --rm --add-host app:127.0.0.1 \
  -v ./nginx/conf.d:/etc/nginx/conf.d:ro -v ./nginx/certs:/etc/nginx/certs:ro \
  nginx:1.27-alpine nginx -t
# nginx: configuration file /etc/nginx/nginx.conf test is successful
```

El `--add-host app:127.0.0.1` es necesario porque, fuera de Compose, el nombre `app` del `proxy_pass` no se puede resolver.

> Compose muestra el aviso ``the attribute `version` is obsolete``. No es un error: en Compose v2 la clave `version` se ignora. Se mantiene porque el enunciado la incluye.

### 3.5 Desplegar

```bash
docker compose up -d --build
```

Compose construye la imagen de la app, crea las dos redes, arranca `app` y **espera a que esté `healthy`** antes de arrancar `proxy`, por la condición `depends_on: condition: service_healthy`:

```
 ✔ Network lab-0614-despliegue_backend_net   Created
 ✔ Network lab-0614-despliegue_frontend_net  Created
 ✔ Container daw0614_app                     Healthy
 ✔ Container daw0614_proxy                   Started
```

Para acceder desde el navegador, añadir al `/etc/hosts`: `127.0.0.1 app.daw.local`. El navegador avisará de que el certificado no es de confianza, porque es autofirmado.

### 3.6 Operación diaria

| Acción | Comando |
|---|---|
| Ver estado | `docker compose ps` |
| Validar y recargar Nginx sin cortar conexiones | `docker exec daw0614_proxy nginx -t && docker exec daw0614_proxy nginx -s reload` |
| Ver logs en directo | `tail -f logs/nginx/app_access.json.log \| jq` |
| Parar el entorno | `docker compose down` |

---

## 4. Decisiones de configuración y seguridad

### 4.1 Servidor de aplicaciones (`app/`)

| Elemento | Justificación |
|---|---|
| `FROM node:20-alpine` | Imagen base mínima: menos paquetes significa menos superficie de ataque |
| `COPY package*.json` antes de `COPY . .` | Aprovecha la caché de capas: si solo cambia el código, no se reinstalan las dependencias |
| `npm install --omit=dev` | La imagen de producción no incluye dependencias de desarrollo |
| `USER node` | **Mínimo privilegio**: el proceso corre con uid 1000, no como root |
| `EXPOSE 3000` | Solo **documenta** el puerto, no lo publica. Publicar sería `ports:` en el compose, y aquí no se hace a propósito. |
| `HEALTHCHECK` | Docker consulta `/api/health` cada 10 s. Tras 3 fallos, el contenedor pasa a `unhealthy`. |
| `CMD ["node", "server.js"]` | Forma *exec*: `node` es el proceso principal del contenedor y recibe directamente las señales de parada |
| `app.set('trust proxy', 1)` | Express confía en **un** proxy delante y obtiene `req.protocol` y `req.ip` de `X-Forwarded-Proto` y `X-Forwarded-For` |

### 4.2 Proxy inverso (`nginx/conf.d/app.conf`)

| Directiva | Justificación |
|---|---|
| `server_tokens off` (contexto `http`) | Oculta la versión de Nginx en **todos** los `server`. Ver la sección 6. |
| `proxy_hide_header X-Powered-By` | Oculta que el backend usa Express. Ver la sección 6. |
| `return 301 https://$host$request_uri` | Redirección permanente que conserva el dominio y la ruta |
| `listen 443 ssl` + `http2 on` | TLS con HTTP/2, negociado por ALPN |
| `ssl_protocols TLSv1.2 TLSv1.3` | Rechaza SSLv3, TLS 1.0 y TLS 1.1, que son inseguros |
| `ssl_ciphers HIGH:!aNULL:!MD5` | Solo cifrados fuertes: excluye los que no autentican y los que usan MD5 |
| `Strict-Transport-Security` | **HSTS**: durante un año el navegador solo usa HTTPS con este dominio |
| `X-Content-Type-Options: nosniff` | Impide que el navegador "adivine" el tipo MIME |
| `X-Frame-Options: DENY` | Impide embeber la web en un `<iframe>`, lo que protege contra el *clickjacking* |
| `always` en `add_header` | Las cabeceras se envían **también en respuestas de error** (4xx y 5xx) |
| `proxy_set_header Host / X-Real-IP / X-Forwarded-For / X-Forwarded-Proto` | Propagan al backend el dominio, la IP del cliente y el protocolo original |

### 4.3 Orquestación (`docker-compose.yml`)

| Elemento | Justificación |
|---|---|
| `backend_net: internal: true` | Red sin puerta de enlace: sin acceso desde el host y sin salida a Internet |
| `app` sin `ports:` | El backend solo es accesible a través del proxy |
| Volúmenes `:ro` para la configuración y los certificados | Aunque se comprometiera Nginx, no podría modificar su configuración ni la clave |
| `./logs/nginx` sin `:ro` | Nginx necesita escribir los logs, que quedan persistidos en el host |
| `depends_on: condition: service_healthy` | Evita errores 502 en el arranque: el proxy no se inicia hasta que la app responde |
| `restart: unless-stopped` | Reinicio automático ante caídas o reinicios del host, salvo parada manual |

> ¿Cómo instala Express la app si `backend_net` no tiene Internet? `npm install` se ejecuta durante el **build** de la imagen, que usa la red de construcción de Docker. La red interna solo se aplica al contenedor **en ejecución**.

---

## 5. Protocolo de verificación: las 6 pruebas

Todas las salidas son **reales**, obtenidas en el host anfitrión el 10/12/2026. Cada captura de `evidencias/` va acompañada de su `.txt` con la salida en texto exacta.

### Resumen

| ID | Prueba | Comando | Resultado | Estado |
|---|---|---|---|---|
| 1 | Estado y salud | `docker compose up -d --build` + `docker compose ps` | `app` en `Up (healthy)` sin puertos en el host. `proxy` en `Up` publicando solo `0.0.0.0:80` y `0.0.0.0:443`. | ✅ |
| 2 | Redirección HTTP → HTTPS | `curl -I --resolve app.daw.local:80:127.0.0.1 http://app.daw.local/api/health` | `HTTP/1.1 301 Moved Permanently` y `Location: https://app.daw.local/api/health` | ✅ |
| 3 | TLS, certificado y cabeceras | `curl -kIv --resolve app.daw.local:443:127.0.0.1 https://app.daw.local/api/health` | TLSv1.3, `CN=app.daw.local`, `HTTP/2 200`, HSTS, nosniff, DENY y `server: nginx` sin versión | ✅ |
| 4 | Cooperación proxy → app | `curl -ks --resolve app.daw.local:443:127.0.0.1 https://app.daw.local/api/info` | `"protocolo_recibido": "https"` y `"x-forwarded-proto": "https"` | ✅ |
| 5 | Aislamiento y usuario sin privilegios | `curl -I http://127.0.0.1:3000/api/health` + `docker exec daw0614_app whoami` | Conexión rechazada (`curl: (7)`) y usuario `node` | ✅ |
| 6 | Logs JSON | `tail -n 5 logs/nginx/app_access.json.log` | Líneas JSON válidas con `request_time`, `upstream_addr` y `status` | ✅ |

### Prueba 1. Estado y salud de los contenedores

![Prueba 1](evidencias/01_estado_salud.png)

**Análisis:**
- `daw0614_app` está `Up (healthy)`: el `HEALTHCHECK` responde. La columna `PORTS` muestra solo `3000/tcp` **sin `0.0.0.0:`**, es decir, el puerto está declarado con `EXPOSE` pero **no publicado** en el host.
- `daw0614_proxy` publica únicamente el 80 y el 443, en IPv4 y en IPv6. Es el único punto de entrada.
- En el primer despliegue, el proxy arrancó unos segundos **después** que la app (`Up 35s` frente a `Up 41s`), porque esperó a que la app estuviera `healthy`.
- **Evidencia adicional:** tras un reinicio del host, ambos contenedores volvieron a arrancar solos gracias a `restart: unless-stopped`.

### Prueba 2. Redirección forzada HTTP → HTTPS

![Prueba 2](evidencias/02_redireccion_301.png)

```
HTTP/1.1 301 Moved Permanently
Server: nginx
Location: https://app.daw.local/api/health
```

**Análisis:** el bloque `server` del puerto 80 responde con un **301 permanente** y conserva el dominio (`$host`) y la ruta (`$request_uri`). La cabecera `Server: nginx` no revela la versión. HSTS no se envía por HTTP, y es lo correcto: según el RFC 6797, el navegador la ignoraría en una conexión no cifrada.

### Prueba 3. Handshake TLS, certificado y cabeceras de seguridad

![Prueba 3](evidencias/03_tls_cabeceras.png)

| Línea de la salida | Interpretación |
|---|---|
| `SSL connection using TLSv1.3 / TLS_AES_256_GCM_SHA384 / x25519` | TLS 1.3 con AES-256-GCM e intercambio de claves con curva elíptica X25519 (*forward secrecy*) |
| `ALPN: server accepted h2` → `HTTP/2 200` | `http2 on` funcionando |
| `subject: CN=app.daw.local` · `issuer: CN=app.daw.local` | Emisor igual al sujeto: certificado **autofirmado** |
| `RSA (2048/112 Bits/secBits)` | Clave RSA de 2048 bits |
| `SSL certificate verification failed, continuing anyway!` | Es lo esperado: lo provoca `-k`, porque ninguna autoridad de certificación ha firmado el certificado |
| `server: nginx` | `server_tokens off`: no se ve la versión |
| `strict-transport-security`, `x-content-type-options: nosniff`, `x-frame-options: DENY` | Las 3 cabeceras de seguridad están presentes |
| *(no aparece `x-powered-by`)* | `proxy_hide_header` oculta el framework del backend |

### Prueba 4. Cooperación proxy → app

![Prueba 4](evidencias/04_proxy_app.png)

```json
{
  "protocolo_recibido": "https",
  "ip_cliente_propagada": "172.19.0.1",
  "headers": {
    "host": "app.daw.local",
    "x-forwarded-for": "172.19.0.1",
    "x-forwarded-proto": "https"
  }
}
```

**Análisis:**
- Node recibe **HTTP** de Nginx por la red interna. Aun así, `protocolo_recibido` vale `https` gracias a la combinación de `trust proxy` y `X-Forwarded-Proto`. Sin `trust proxy`, Express respondería `http`.
- `host: app.daw.local` confirma que `proxy_set_header Host $host` conserva el dominio original.
- `hostname` es el ID del contenedor, lo que demuestra que responde Node desde dentro de Docker.
- **¿Por qué `172.19.0.1` y no `127.0.0.1`?** `172.19.0.1` es la **puerta de enlace de `frontend_net`**. La petición sale de `127.0.0.1` en el host y Docker la traduce por NAT al entrar por el puerto publicado. Nginx propaga esa IP correctamente en `X-Forwarded-For`. Con clientes reales de Internet aparecería su IP pública.

### Prueba 5. Aislamiento de red y usuario sin privilegios

![Prueba 5](evidencias/05_aislamiento_no_root.png)

```
$ curl -I http://127.0.0.1:3000/api/health
curl: (7) Failed to connect to 127.0.0.1 port 3000 after 0 ms: Could not connect to server

$ docker exec daw0614_app whoami
node

$ docker exec daw0614_app id
uid=1000(node) gid=1000(node) groups=1000(node)
```

**Análisis:**
- `curl: (7)` en 0 ms es un rechazo inmediato: **nada escucha en el puerto 3000 del host**. Node escucha en ese puerto, pero solo dentro de `backend_net`.
- El proceso se ejecuta como `node` (uid 1000), no como root (uid 0). Si un atacante explotara la aplicación, obtendría permisos limitados.
- **Evidencia adicional, aislamiento de salida:** `wget` desde la app hacia Internet falla con `bad address`, porque `internal: true` también corta el tráfico saliente. Una app comprometida no podría descargar malware ni enviar datos fuera.

### Prueba 6. Registros estructurados en JSON

![Prueba 6](evidencias/06_logs_json.png)

```json
{"time":"2026-12-10T10:58:10+00:00","remote_addr":"172.19.0.1","request_method":"GET","request_uri":"/api/info","status":200,"body_bytes_sent":270,"request_time":0.002,"http_referrer":"","http_user_agent":"curl/8.18.0","upstream_addr":"172.18.0.2:3000","upstream_response_time":"0.002","upstream_status":"200"}
```

**Análisis:**
- `jq` procesa las 5 líneas sin error, así que son JSON **estrictamente válido**. `escape=json` garantiza que ningún carácter, como unas comillas en el User-Agent, rompa el formato.
- `remote_addr` pertenece a **frontend_net** (172.19.x) y `upstream_addr` a **backend_net** (172.18.x). El log refleja visualmente las dos capas de red.
- `request_time` frente a `upstream_response_time` permite localizar dónde está la latencia: en el proxy o en el backend.
- `status` frente a `upstream_status` permite distinguir errores de Nginx y del backend. Por ejemplo, un `502` con `upstream_status: "-"` indica que el backend está caído.
- Los valores `upstream_*` van entre comillas porque pueden valer `-` cuando no se contacta con el backend, y sin comillas ese valor rompería el JSON.

**Ficheros de log en `logs/nginx/`:**

| Fichero | Contenido | Formato |
|---|---|---|
| `app_access.json.log` | Accesos al `server` del 443 | **JSON**, listo para Loki o ELK |
| `access.log` | Accesos al `server` del 80 (redirecciones 301), que no tiene `access_log` propio y usa el global del `nginx.conf` | Texto `combined` |
| `error.log` | Errores de nivel `warn` o superior | Texto |

```
172.19.0.1 - - [10/Dec/2026:10:58:10 +0000] "HEAD /api/health HTTP/1.1" 301 0 "-" "curl/8.18.0" "-"
```

---

## 6. Hallazgos durante las pruebas y correcciones aplicadas

Las pruebas revelaron dos **fugas de información** que la configuración base del enunciado no cubría. Están corregidas en el commit `c5e5498`.

| # | Hallazgo | Causa | Corrección |
|---|---|---|---|
| 1 | El puerto 80 respondía `Server: nginx/1.27.5` | `server_tokens off` solo estaba dentro del `server` del 443 | Se movió `server_tokens off` al contexto `http`, al principio de `app.conf`, para que se aplique a todos los `server` |
| 2 | Las respuestas HTTPS incluían `x-powered-by: Express` | Express añade esa cabecera por defecto | Se añadió `proxy_hide_header X-Powered-By` en el contexto `http`, con *defensa en el perímetro* para cualquier backend |

Los cambios se aplicaron en caliente con `nginx -t && nginx -s reload`, sin cortar el servicio. Justo después de la recarga, alguna respuesta aún mostraba la cabecera antigua: los *workers* anteriores terminan de atender sus peticiones antes de cerrarse (*graceful reload*).

---

## 7. Higiene y seguridad del repositorio Git

`.gitignore`:

```
node_modules/
npm-debug.log
nginx/certs/*.key
logs/nginx/*.log
.DS_Store
```

- El `.gitignore` se incluyó en el **primer commit**, antes de generar la clave privada.
- La clave **no ha estado nunca** en el historial:
  ```bash
  git log --all --oneline -- nginx/certs/app.daw.local.key   # (sin salida)
  ```
- El `.crt` sí se versiona: es **público**, porque el servidor lo envía a cualquier cliente durante el handshake TLS.
- `logs/nginx/.gitkeep` mantiene la carpeta en el repositorio, ya que Git no versiona carpetas vacías.

Historial de desarrollo incremental:

```
_[pega aquí la salida de: git log --oneline]_
```

---

## 8. Recomendaciones para producción real

### 8.1 Certificados de una autoridad de certificación pública (Let's Encrypt + certbot)

El certificado autofirmado solo sirve para laboratorio. En producción, con un dominio real y DNS público:

```bash
certbot certonly --webroot -w /var/www/certbot -d app.midominio.com
```

- Montar `/etc/letsencrypt/live/app.midominio.com/fullchain.pem` y `privkey.pem` en el contenedor de Nginx.
- Renovación automática, ya que caducan a los 90 días, con un contenedor `certbot` y un `cron` o *timer* que ejecute `certbot renew` seguido de `nginx -s reload`.
- Servir `/.well-known/acme-challenge/` en el `server` del 80 **antes** del `return 301`.
- Valorar alternativas que gestionan los certificados automáticamente, como Traefik o Caddy.

### 8.2 Gestión de secretos (Docker Secrets / HashiCorp Vault)

La clave privada no debería estar como fichero en el host ni en un volumen:

```yaml
services:
  proxy:
    secrets:
      - source: tls_key
        target: /etc/nginx/certs/app.daw.local.key
secrets:
  tls_key:
    file: ./nginx/certs/app.daw.local.key   # en Swarm: external: true
```

- **Docker Secrets**: el secreto se monta en memoria (tmpfs) y solo es visible para los servicios autorizados.
- **HashiCorp Vault**: almacén centralizado con control de acceso, auditoría, rotación automática y emisión dinámica de certificados mediante su motor PKI.
- Si una clave llega a subirse por error a Git, **revocarla y regenerarla**, y limpiar el historial con `git filter-repo`.

### 8.3 Centralización de logs (Grafana Loki / ELK)

El log ya está en JSON, así que la ingesta no necesita expresiones regulares:

- **Loki**: usar **Promtail** o **Grafana Alloy** con `__path__: /var/log/nginx/app_access.json.log` y un `pipeline_stages: - json:` que extraiga `status`, `request_time` y `upstream_status` como etiquetas o campos. Así se pueden crear paneles en Grafana (latencia p95, tasa de 5xx) y alertas.
- **ELK**: usar **Filebeat** con `json.keys_under_root: true` hacia Elasticsearch, y visualizar en Kibana.
- Llevar también al formato JSON el `access_log` del `server` del puerto 80, para que todo el tráfico quede en un único log estructurado.
- Configurar la rotación de logs (`logrotate`, o enviarlos a stdout y usar el driver de logging de Docker) para no llenar el disco.

### 8.4 Otras mejoras de endurecimiento

- Añadir un `.dockerignore` (`node_modules`, `.git`, `*.log`) para reducir el contexto de build.
- `npm ci` con `package-lock.json` versionado, para que los builds sean reproducibles.
- `read_only: true`, `cap_drop: [ALL]` y `security_opt: [no-new-privileges:true]` en el servicio `app`.
- Límites de recursos (`mem_limit`, `cpus`) y `limit_req` en Nginx contra abusos.
- `Content-Security-Policy` y `Referrer-Policy` como cabeceras adicionales.
- `app.disable('x-powered-by')` también en Express, como *defensa en profundidad*.
- Escanear las imágenes en busca de vulnerabilidades con `docker scout cves` o Trivy.

---

## 9. Lista de comprobación previa a la entrega

- [x] Ningún commit contiene `nginx/certs/app.daw.local.key`.
- [x] El servicio `app` no expone ningún puerto al host en `docker-compose.yml`.
- [x] La red `backend_net` tiene `internal: true`.
- [x] Nginx redirige todo el tráfico HTTP (80) a HTTPS (443) con un 301.
- [x] Las cabeceras `Strict-Transport-Security`, `X-Content-Type-Options` y `X-Frame-Options` están configuradas en Nginx.
- [x] `https://app.daw.local/api/info` devuelve la IP propagada y el protocolo HTTPS en el JSON.
- [x] `logs/nginx/app_access.json.log` contiene registros JSON válidos.
- [x] Este README documenta las 6 pruebas y el historial tiene al menos 4 commits de avance.
