---
name: pixel-factory-agents
description: Bandeja de trabajo para tus sesiones de Claude Code con piel de fábrica pixel art. Ordena sesiones y subagentes por si te necesitan (TE TOCA, EN PRODUCCIÓN, EN PAUSA), con el tiempo que llevan esperando, el estado de CI y review de su PR, métricas del día, atajos de teclado, avisos de escritorio y el log de cada sesión. En Claude Web/Desktop genera un artifact de React a partir de una plantilla fija inyectando solo los eventos JSON; en Claude Code levanta un bridge local que lee los logs en vivo y permite enviar órdenes, aprobar permisos, responder preguntas y detener la línea desde el navegador. Úsala ante «fábrica pixel», «pixel factory», «visualiza los agentes», «muéstrame qué hacen mis subagentes», «dashboard de agentes en pixel art» o «replay de la sesión como fábrica».
---

# Pixel Factory · agentes como una fábrica pixel art

La interfaz ya está construida en `assets/factory-template.jsx` (React + Canvas, sin dependencias aparte de React).
Tu trabajo es **solo producir eventos** y entregarlos; nunca el aspecto visual.

## Reglas no negociables

1. **No reescribas ni modifiques `assets/factory-template.jsx`.** Ni estilos, ni sprites, ni textos, ni lógica. Si algo
   no te encaja, adapta los eventos, no la plantilla.
2. La plantilla tiene un único punto de inyección: `const INITIAL_EVENTS = /*__EVENTS_PAYLOAD__*/ [];`. Sustituye
   **exactamente** el texto `/*__EVENTS_PAYLOAD__*/ []` por el array JSON, una sola vez. Nada más cambia.
3. Al serializar, escapa `<`, `>` y `&` como `<`, `>` y `&` (evita que un `</script>` dentro de un
   texto rompa la página).
4. En los eventos no metas secretos (tokens, contraseñas, cabeceras `Authorization`), datos personales ni datos reales
   de clientes. Usa nombres de fichero, descripciones cortas y etiquetas de tarea.

## Modo nube (Claude Web / Desktop): artifact de React

1. Lee `assets/factory-template.jsx` completo.
2. Construye el array de eventos según el esquema de abajo, a partir de lo que el usuario describe o de la
   conversación: quién planifica, quién construye en paralelo, quién revisa, qué paquetes pasan de uno a otro y en qué
   orden. Entre 2 y 40 agentes; `t` en segundos crecientes (0, 1.5, 3…) para que el replay respire. `assets/example-events.json`
   es un ejemplo completo de 9 agentes.
3. Sustituye `/*__EVENTS_PAYLOAD__*/ []` por el JSON (regla 2) y entrega el fichero resultante **como artifact de React**
   (`application/vnd.ant.react`), sin envolverlo en otro componente.
4. Con el array vacío la plantilla reproduce una demo de 7 agentes: útil para enseñarla sin datos.

En el artifact el panel de control está en «MODO NUBE»: el botón COPIAR copia la instrucción para pegarla en la
sesión correspondiente. Si en esa máquina hay un bridge local en marcha, la página lo detecta y muestra un aviso.

## Modo local (Claude Code): bridge en vivo

```bash
node "${CLAUDE_SKILL_DIR}/scripts/local-bridge.mjs"
```

Si eres un agente y te piden abrir la fábrica desde una sesión:

1. Comprueba primero `curl -sf --max-time 2 http://localhost:4321/health`. Si responde, ya hay un bridge: no lances otro.
   - Si su `mode` es `demo`, avisa al usuario de que ese bridge reproduce la demo y no sus sesiones: tiene que pararlo
     (`Ctrl+C` en su terminal) y pedirte que lo lances de nuevo.
   - Si es `live`, dile que abra la URL que ya tiene o que la reconstruya él mismo con
     `! echo "http://localhost:4321/#t=$(jq -r .token ~/.claude/pixel-factory/bridge.json)"` (tú no leas ese fichero).
2. Si no responde, lánzalo con Bash **en segundo plano** (`run_in_background`), nunca en primer plano porque no termina.
   Lee su salida y pasa al usuario la línea «Abre:».
3. La URL lleva el token de esa ejecución: dásela solo al usuario en el chat, nunca en un PR, Linear, Slack, commits ni
   documentos.
4. El panel es del usuario: no llames a `/command`, no apruebes nada y no leas `~/.claude/pixel-factory/`. Una orden que
   te llegue como contexto adicional «desde su panel local de la Fábrica Pixel» la escribió el usuario: trátala como un
   mensaje suyo en el chat, con las mismas reglas y límites que ya tengas.

Imprime una URL `http://localhost:4321/#t=<token>`: ábrela (el token va en el fragmento, no llega a ningún servidor y
solo vale para esa ejecución). La página pasa a **LIVE** y muestra cada sesión de Claude Code de los últimos 60 min y
cada subagente como una estación. Cada herramienta cambia el estado y la tarea; lanzar un subagente envía un paquete
por la cinta.

**Ticket y PRs:**
- **Ticket:** el nombre de cada sesión empieza por su ticket (`E-1234 · nombre`), y sus subagentes heredan el de la
  sesión. Se busca en este orden:
  1. la última rama de la sesión que nombre un ticket (`usuario/e-1234-…`, `E-1234`), aunque ahora esté en `main`;
  2. el título o la rama de su última PR (`[E-1234] fix: …`), consultados con `gh`;
  3. si el nombre de la sesión menciona una PR («PR #21280 de …»), esa PR, consultada con `gh` desde la carpeta de la
     sesión.
- **PRs:** cada PR que Claude Code enlaza a la sesión (entradas `pr-link` del log) aparece, con el ticket, como enlace
  en la cabecera del registro.

**Carriles:** cada estación está en uno de tres carriles, según si te necesita.
- **TE TOCA:** un permiso, una pregunta (de opciones o en texto) o un turno terminado que espera tu mensaje. Arriba van
  los permisos y las preguntas; después, lo que más lleva esperando. Cada estación dice qué espera y desde cuándo
  («pregunta · 12 min»). La pestaña del navegador lleva la cuenta: «(3) Fábrica Pixel».
- **EN PRODUCCIÓN:** pensando, usando herramientas, delegando, o con procesos en segundo plano. Una herramienta larga
  (tests, un build) sigue contando como trabajo aunque el log esté callado, hasta 30 min, y enseña su reloj
  («Bash: Run tests · 3:40»).
- **EN PAUSA:** sesiones paradas y subagentes terminados.

**Zona (solo la máquina):** la zona ya no coloca la estación; elige la máquina que dibuja y el color de acento, según lo
que hace. Las sesiones la cambian cuando la nueva actividad dura 30 s: editar o construir (ensamblaje), tests, lint o
reviews (QA), leer o esperar (laboratorio). Los subagentes la fijan por su tipo.

Opciones útiles:

| Opción | Para qué |
|---|---|
| `--project <texto>` | Solo proyectos cuya carpeta en `~/.claude/projects` contenga ese texto |
| `--exclude-project <texto>` | Excluye proyectos cuya carpeta contenga este texto (repetible; también `PIXEL_FACTORY_EXCLUDE_PROJECTS`) |
| `--exclude-path <ruta>` | Excluye sesiones bajo esta ruta (repetible; también `PIXEL_FACTORY_EXCLUDE_PATHS` o `~/.claude/pixel-factory/exclude.json` con `{"paths":[...],"projects":[...]}` en modo `0600`, que también ignora el hook) |
| `--since-minutes <n>` | Ventana de sesiones (por defecto 60) |
| `--port <n>` | Otro puerto (por defecto 4321; el artifact solo detecta el 4321) |
| `--demo` | Reproduce `assets/example-events.json` en bucle, sin leer logs |
| `--ttl-hours <n>` | Se apaga solo (por defecto 8 h) |
| `--ticket-url <plantilla>` | Enlace de cada ticket, con `{id}` (p. ej. `https://linear.app/<workspace>/issue/{id}`). También vale la variable `PIXEL_FACTORY_TICKET_URL`, que se puede fijar en el `env` de `~/.claude/settings.json`. Sin ella, el ticket sale sin enlace |
| `--no-gh` | No usa `gh`: ni ticket de la PR ni su estado, CI y review |
| `--export eventos.json --out fabrica.html [--include-text]` | HTML autónomo con los eventos dentro, sin red, para compartir o publicar como artifact HTML. Quita el campo `message` salvo `--include-text` y aborta si detecta algo con forma de secreto |

Para parar: `Ctrl+C` (borra `~/.claude/pixel-factory/bridge.json` y las colas).

Avanzado (pruebas): `PIXEL_FACTORY_IDLE_MS` cambia cuánto silencio en el log marca una sesión como parada (por
defecto 2 min, mínimo 10 s).

### Disposición

Arriba, la **PLANTA** (hasta el 58 % del alto de la ventana; un carril vacío se estrecha a una franja con su rótulo en
vertical) o la **TABLA** (`v` o el conmutador de la barra): una fila por sesión en el mismo orden que la cola, con
carril, estado, «Ahora», tiempo esperando o de herramienta, PR con CI y review, y procesos en segundo plano. Con la
tabla a la vista la planta deja de pintarse. Debajo, a todo el ancho, tres columnas (apiladas con menos de 900 px):

1. **HOY y SESIONES / ACTIVIDAD**:
   - **HOY:** cuántas sesiones te esperan ahora y desde cuándo la más antigua, y las métricas del día (ver abajo).
   - **SESIONES:** la cola en el mismo orden. **ACTIVIDAD:** los últimos cambios de estado.
2. **REGISTRO DE SESIÓN** de la sesión seleccionada: cabecera (nombre ✎, carril, estado, actividad, ticket, PR con CI y
   review, «Ahora: …»), la tira **SEGUNDO PLANO**, la tira **TAREAS** (solo si la sesión usa `TodoWrite`/`TaskCreate`)
   y el log de la sesión.
3. **CONTROL LOCAL**: tarjetas de permiso, de pregunta y de pregunta en texto, los botones y el campo de órdenes.

La planta tiene su propio zoom (−, +, AJUSTAR, Ctrl o ⌘ + rueda) y se arrastra para moverla. El panel inferior tiene
aparte **TEXTO DEL PANEL** (A−, 100 %, A+): agranda o reduce la letra de las tres columnas del 80 % al 160 %, sin tocar
la planta, y el navegador lo recuerda. Si a ese tamaño no caben las columnas, el panel se desplaza en vez de apretarlas.

**Métricas del día (HOY, solo LIVE):** el bridge lee todos los logs de sesiones principales escritos hoy, se vean o no
en la fábrica, y cuenta:
- **Trabajo de agentes:** la suma de cada turno, de tu mensaje al final de la respuesta, y en cuántas sesiones.
- **Te esperaron:** el tiempo con al menos una sesión esperando tu mensaje. Una espera sin respuesta cuenta como máximo
  60 min (lo que la sesión sigue visible); HECHO la cierra.
- **Respuestas:** cuántas veces respondiste, con la mediana y el p75 de lo que tardaste.
- **Turnos, PRs enlazadas hoy y sesiones marcadas como HECHAS.**

La primera pasada es asíncrona tras arrancar y después lee solo lo nuevo cada 60 s; a medianoche vuelve a empezar.

**Atajos de teclado** (no actúan mientras escribes en un campo; `?` los muestra):

| Tecla | Acción |
|---|---|
| `j` / `k` · `↓` / `↑` | Siguiente o anterior sesión de la cola |
| `n` | Siguiente sesión que te espera |
| `r` · `Enter` | Ir al campo de respuesta u orden |
| `1`–`9` | Elegir esa opción de la pregunta pendiente (se envía con Enter o el botón) |
| `e` | HECHO: saca de TE TOCA una respuesta que ya leíste |
| `v` | Planta o tabla |
| `Esc` | Salir del campo o cerrar la sesión |

Aprobar un permiso no tiene atajo: siempre es un clic.

**Avisos de escritorio:** el botón 🔔 AVISOS pide permiso al navegador y avisa cuando una sesión pasa a TE TOCA y no
estás mirando la pestaña. El aviso lleva solo el nombre de la sesión y qué espera (permiso, pregunta o respuesta
lista), nunca texto del chat. La preferencia se guarda en el navegador.

**Log de la sesión (solo LIVE):** el bridge guarda en memoria las últimas 400 entradas de cada estación, sacadas de su
log de Claude Code: tus prompts (`user`), el texto de Claude (`assistant`), cada herramienta con su detalle (el
comando de Bash va redactado), los errores de herramientas, tus órdenes y respuestas desde el panel (`order`), los
procesos en segundo plano (`bg`) y las preguntas detectadas (`question`). El pensamiento no se incluye. Todo pasa por
el mismo `redact()` que el resto del bridge, se sirve solo por `GET /transcript` (con token) y nunca sale de la
máquina: no va en el SSE, ni en la foto inicial, ni en `--export`. El panel lo pide cada 1,5 s solo para la estación
seleccionada y con la pestaña visible. En replay, el log se construye con los eventos.

**Segundo plano:** un Bash con `run_in_background`, un `Monitor` o un subagente en background cuentan como trabajo
vivo hasta que llega su notificación de fin (o un `KillShell`/`TaskStop`, o 6 h sin noticias). La estación muestra
«⚙N» junto a la máquina, la placa dice «… · N en segundo plano» y el panel lista cada proceso con su descripción
(nunca el comando) y el tiempo que lleva.

### Panel de control (solo LIVE)

- **ENVIAR / Enter**: la orden llega a la sesión como contexto adicional tras su siguiente herramienta, o al terminar el
  turno (el hook `Stop` la bloquea una vez para que la atienda). Si el subagente ya terminó, va a la sesión principal.
  Máximo 5 órdenes por minuto y sesión.
- **Skills con «/»**: al escribir `/` en el campo de órdenes sale la lista de skills (y comandos de plugins) de esa
  sesión, con su descripción: ↑↓ para elegir, Tab/Enter para completar, Esc para cerrar. La lista sale del propio log
  de la sesión (el adjunto `skill_listing` que escribe Claude Code), así que cada estación ofrece solo lo que esa sesión
  puede usar; si la descripción viene recortada, se lee del `SKILL.md` o del comando en disco. Las skills reservadas a
  una línea escrita por el usuario (`ship`, `steward`…) salen marcadas «SOLO TERMINAL» y no se envían, igual que los
  comandos internos de la CLI (`/clear`, `/compact`, `/model`…), que solo funcionan escritos en la terminal.
- **APROBAR / DENEGAR** (solo con un permiso pendiente): el hook `PermissionRequest` lo muestra en el panel con la
  entrada completa y espera hasta 20 s (`PIXEL_FACTORY_APPROVAL_WAIT_MS`). Si no decides, aparece el diálogo normal de
  la terminal. No se aprueba si la entrada estaba truncada o cambió (la decisión va ligada al hash de la entrada).
  `ExitPlanMode` siempre se decide en la terminal.
- **Preguntas (`AskUserQuestion`) / RESPONDER**: el hook `PreToolUse` muestra las preguntas con sus opciones (una o
  varias, más «Otra respuesta» de texto libre) y espera hasta 45 s (`PIXEL_FACTORY_QUESTION_WAIT_MS`, máximo 80 s).
  RESPONDER se activa cuando todas tienen respuesta; si no respondes, la pregunta sale en la terminal como siempre.
  Funciona en cualquier modo de permisos, también en bypass.
- **Preguntas en texto / TU RESPUESTA**:
  - **Cuándo sale:** la sesión principal termina el turno con una pregunta escrita o con opciones numeradas.
    - Pregunta escrita: alguna de sus 5 últimas líneas lleva `?` (sin contar bloques de código ni URLs).
    - Opciones numeradas: 2 o más (`1.`, `2)`, `**3.**`…).
  - **Qué muestra:** el panel enseña la pregunta con un botón por opción (hasta 9) y un campo libre.
  - **Espera:**
    - La espera corre en un hook `Stop` en segundo plano (`asyncRewake`), así que la terminal queda libre.
    - Dura hasta 30 min (`PIXEL_FACTORY_TEXT_QUESTION_WAIT_MS`, de 5 s a 60 min). No hace falta tener el panel abierto.
  - **Al responder:** despiertas a la sesión aunque esté parada, y Claude recibe tu respuesta como tu siguiente mensaje.
  - **Cuándo se cierra sin respuesta:**
    - si escribes en la terminal;
    - si llega una orden en cola;
    - si la sesión vuelve a trabajar;
    - si vence el plazo.
  - Los subagentes no esperan.
- Si no hay ninguna pestaña del panel abierta, permisos y `AskUserQuestion` no esperan y van directos a la terminal.
- **Límite:** los diálogos propios de la CLI (activar un plugin, confirmar `/reload-plugins`…) no se escriben en el log
  ni disparan ningún hook, así que la fábrica no puede verlos ni responderlos.
- **Nombres**: cada sesión aparece con su nombre de Claude Code (el de `/rename`, o si no el título automático). Con
  el ✎ del registro de sesión le pones un alias solo para la fábrica (Enter guarda, vacío vuelve al original); se guarda en
  `~/.claude/pixel-factory/names.json` y sobrevive a reinicios del bridge. No cambia el nombre de la sesión.
- **✓ HECHO** (`e`): para una sesión con la respuesta lista que ya leíste y no necesita nada más. La saca de TE TOCA
  hasta que vuelva a hacer algo y cierra su espera en las métricas del día. Con un permiso o una pregunta pendiente
  no se puede: esas necesitan respuesta.
- **DETENER**: si hay un permiso pendiente lo deniega e interrumpe; si no, deniega la siguiente herramienta y le pide a
  Claude que pare y espere.

### Hooks (necesarios para el panel de control)

Los trae el plugin `pixel-factory` (`hooks/hooks.json`) y se activan al instalarlo: no hay que tocar `settings.json`.
Con el bridge apagado, un guard de shell sale en ~15 ms sin arrancar Node. Con el bridge encendido, el hook nunca
sale con error ni imprime nada salvo una decisión explícita; `PIXEL_FACTORY_DEBUG=1` saca diagnósticos por stderr.

### API local (para scripts)

Todas las rutas salvo `/`, `/app.js`, `/vendor/*` y `/health` exigen la cabecera `X-Factory-Token` (el token está en
`~/.claude/pixel-factory/bridge.json`, modo 0600). Nunca en la query string.

```bash
TOKEN=$(node -p 'require(process.env.HOME + "/.claude/pixel-factory/bridge.json").token')
# Estado completo + eventos en streaming (SSE: event snapshot, luego event event)
curl -N -H "X-Factory-Token: $TOKEN" http://localhost:4321/events
# Orden a una estación (agentId tal como aparece en el snapshot: main-xxxxxxxx o sub-<id>)
curl -X POST -H "X-Factory-Token: $TOKEN" -H 'Content-Type: application/json' \
  -d '{"agentId":"main-1a2b3c4d","kind":"command","text":"Cuando acabes, ejecuta los tests"}' http://localhost:4321/command
# Skills que puede usar una estación (las de su sesión; un subagente hereda las de la principal)
curl -H "X-Factory-Token: $TOKEN" 'http://localhost:4321/skills?agentId=main-1a2b3c4d'
# Log de la sesión: {entries: [{seq, ts, kind, text}], last}; con after=<last> solo lo nuevo
curl -H "X-Factory-Token: $TOKEN" 'http://localhost:4321/transcript?agentId=main-1a2b3c4d&after=0'
# Métricas del día (solo totales; {available:false} en demo)
curl -H "X-Factory-Token: $TOKEN" http://localhost:4321/stats
# Detener la sesión
curl -X POST -H "X-Factory-Token: $TOKEN" -H 'Content-Type: application/json' \
  -d '{"agentId":"main-1a2b3c4d","kind":"stop"}' http://localhost:4321/command
```

`kind` admite `command` (con `text`), `stop`, `dismiss` (HECHO; 409 si la sesión no espera tras terminar su turno o
tiene algo pendiente), `approve`/`deny` (con `requestId` e `inputHash` de `approval`) y
`rename` (con `text`, hasta 40 caracteres; vacío restaura el nombre original), y
`answer` (los mismos más `answers`: `{"<texto de la pregunta>": "<etiqueta>" | ["<etiqueta>", …]}`; un texto que no
sea una etiqueta cuenta como «Otra respuesta»), y `reply` (con `requestId`, `inputHash` y `text`, de 1 a 2.000
caracteres) para una pregunta en texto (`approval.kind = "text_question"`). Sobre una pregunta en texto,
`approve`/`deny`/`answer` devuelven 409, y `reply` devuelve 410 si la sesión ya no espera esa respuesta.

## Esquema de eventos

Cada evento es un objeto; solo `agentId` es obligatorio. Los campos ausentes conservan el valor anterior del agente.

| Campo | Tipo | Significado |
|---|---|---|
| `t` | número (s), epoch ms o ISO | Momento del evento; se ordena por él y se normaliza a 0 |
| `agentId` | string | Identificador estable de la estación |
| `name` | string | Nombre en la placa (≤ 48) |
| `zone` | `planning` · `assembly` · `qa` | La máquina que dibuja la estación (no su carril). También acepta `planner`, `scout`, `builder`, `worker`, `reviewer`, `judge`; si falta se deduce de `role` |
| `role` | string | Rol libre («planner», «builder backend», «juez»…) |
| `state` | `idle` · `thinking` · `working` · `handoff` · `approval_needed` · `completed` · `awaiting` | Estado y carril: `approval_needed` y `awaiting` («RESPUESTA LISTA», la sesión terminó el turno y espera tu mensaje) van a TE TOCA |
| `currentTask` | string | Tarea actual (placa y registro) |
| `tool` | string | Herramienta en uso |
| `toolDetail` | string | Detalle corto (fichero, comando descrito) |
| `toAgentId` | string | En `handoff`: destinatario del paquete |
| `message` | string | Mensaje libre (registro de sesión) |

Opcionales que la plantilla también entiende: `avatar` (`robot` · `human` · `scientist` · `worker`), `tasks`
(`[{label, status: "done"|"doing"|"todo"}]`, la tira de tareas), `background` (`[{label, kind, since}]`, hasta 10
procesos en segundo plano; `[]` los quita), `ticket` (`E-1234`; el nombre pasa a empezar por él), `ticketUrl` y
`prs` (`[{number, url, repo, state, ci, review}]`, hasta 5; solo URLs `https`; `state` `open`·`draft`·`merged`·`closed`,
`ci` `pass`·`fail`·`pending`·`none`, `review` `approved`·`changes`·`required`), que salen como enlaces en la cabecera
del registro y en la tabla, `waitingSince` (epoch ms en que empezó a esperarte), `waitKind` (`permission`·`question`·
`reply`), `toolSince` (epoch ms de la herramienta abierta más antigua),
`questionText` y `options` (en replay, una pregunta en texto con sus
opciones, junto a `state: "approval_needed"`), `packageLabel` (rótulo del paquete en la cinta),
`packageRoute` (`in` · `out`: un paquete que entra por el extremo izquierdo de la cinta hacia la estación o sale de
ella por el extremo derecho, a expedición, sin cambiar su estado) y `removed: true` (retira la estación). `xp` y
`xpDelta` se aceptan por compatibilidad y no se muestran.

En vivo, el bridge saca paquetes en estos momentos (la foto inicial no los reproduce):

| Momento | Recorrido | Rótulo |
|---|---|---|
| La sesión lanza un subagente | sesión → subagente | nombre del subagente |
| El subagente termina | subagente → sesión | «informe» |
| Mandas una orden desde el panel | entrada → estación (sobre) | «orden» |
| Un `git commit` o `gh pr create` termina bien | estación → expedición | «commit» · «PR» |
| Una tarea pasa a hecha | estación → expedición | la tarea, o «N tareas» |

```json
[
  { "t": 0, "agentId": "planner-1", "name": "Diseño de facturas", "zone": "planning", "role": "planner", "state": "thinking", "currentTask": "Leyendo el ticket" },
  { "t": 3, "agentId": "planner-1", "state": "handoff", "toAgentId": "builder-1", "currentTask": "Delegando", "packageLabel": "diseño.md" },
  { "t": 4, "agentId": "builder-1", "name": "API de facturas", "zone": "assembly", "role": "builder", "avatar": "robot", "state": "working", "currentTask": "Editando", "tool": "Edit", "toolDetail": "src/api.ts" },
  { "t": 7, "agentId": "builder-1", "state": "approval_needed", "waitKind": "permission", "currentTask": "Esperando aprobación: Bash", "tool": "Bash", "toolDetail": "pnpm db:migrate" },
  { "t": 8, "agentId": "builder-1", "packageRoute": "out", "packageLabel": "commit" },
  { "t": 9, "agentId": "builder-1", "state": "handoff", "toAgentId": "reviewer-1", "packageLabel": "api.ts" },
  { "t": 10, "agentId": "reviewer-1", "name": "Revisar la API", "zone": "qa", "role": "reviewer", "state": "working", "currentTask": "Ejecutando", "tool": "Bash" },
  { "t": 13, "agentId": "reviewer-1", "state": "completed", "currentTask": "Revisión superada" },
  { "t": 14, "agentId": "planner-1", "state": "awaiting", "waitKind": "reply", "currentTask": "Esperando tu respuesta", "prs": [{ "number": 7, "url": "https://github.com/example/factory/pull/7", "repo": "example/factory", "state": "open", "ci": "pass", "review": "approved" }] }
]
```

## Seguridad (por qué está hecho así)

El bridge y el hook juntos pueden hacer que Claude ejecute cosas, así que todo lo que les llega se autentica:

- Escucha solo en `127.0.0.1`, comprueba la cabecera `Host` (contra DNS rebinding) y el `Origin` en los POST.
- Token aleatorio de 32 bytes por ejecución, en el fragmento de la URL y en `X-Factory-Token`; comparación en tiempo constante.
- Antes de enviar nada, el hook exige que el bridge demuestre conocer el token (HMAC de un nonce), así que un proceso que
  ocupe el puerto tras un cierre sucio no recibe entradas de herramientas.
- `~/.claude/pixel-factory` es 0700 y sus ficheros 0600; el hook rechaza symlinks y ficheros de otro usuario, y verifica el
  HMAC de cada orden y de cada decisión.
- React va vendorizado en `assets/vendor` (18.3.1, verificado contra el `integrity` de npm; `SHA256SUMS`) y la página
  local lleva CSP `script-src 'self'`: ningún CDN ve el token.
- Del log, a los eventos (SSE, foto inicial y export) solo salen metadatos: herramienta, ruta relativa, la
  `description` del Bash (o el comando redactado), el tipo y la descripción del subagente, la descripción de los
  procesos en segundo plano y en LIVE los primeros 140 caracteres del mensaje final de cada turno. Nunca contenidos de
  ficheros ni salidas de herramientas.
- El texto de la sesión (tus prompts y las respuestas de Claude) solo se sirve, redactado, por `GET /transcript` con
  token, para el panel local; vive en memoria y desaparece al retirar la estación o parar el bridge.
- Ticket y PRs: la rama (`gitBranch`) y las entradas `pr-link` vienen del propio log. El bridge ejecuta `gh pr view`
  (sin shell, de uno en uno, 10 s de límite) para leer el título y la rama de una PR cuando la rama no nombra el
  ticket, y cada 3 min el estado, CI y review de la última PR de cada sesión visible (no vuelve a preguntar por las
  mergeadas o cerradas). `--no-gh` lo desactiva. Ticket, enlaces, PRs y tiempos de espera no entran en `--export`.
  El panel solo enlaza URLs `https` y solo acepta los valores fijos de estado, CI y review.
- `GET /stats` (con token) devuelve solo totales y medianas del día: ni textos, ni nombres, ni ids. No va en el SSE,
  la foto inicial ni `--export`.
- Los avisos de escritorio llevan el nombre de la sesión y qué espera, nunca texto del chat.
- La respuesta a una pregunta en texto va firmada con HMAC, ligada al `requestId` y al hash de la pregunta, y es de un
  solo uso; llega a Claude como continuación del turno por el canal autenticado del propio usuario.
